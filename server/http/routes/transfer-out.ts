import fs from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../../lib/audit.ts';
import { now } from '../../lib/db.ts';
import { errMsg, log } from '../../lib/log.ts';
import { settings } from '../../lib/settings.ts';
import { authHash } from '../../services/transfer/crypto.ts';
import { deleteTransfer, exportPreview, restartSource, startExport } from '../../services/transfer/export.ts';
import { findOutByAuth, listTransfers, updateTransfer } from '../../services/transfer/store.ts';
import type { TransferRow } from '../../services/transfer/types.ts';
import { actor, reauth } from '../auth.ts';

const PULL_BAD = '이전 코드가 틀렸거나 만료되었습니다';

interface Body {
  apps?: unknown;
  dbs?: unknown;
  mode?: unknown;
  password?: unknown;
  totp?: unknown;
  [k: string]: unknown;
}

/** 쉼표로 이어진 slug 목록 → 배열 (빈 값은 버린다) */
function splitList(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : [];
}

/** 받는 쪽이 쓸 주소: 설정의 주소가 있으면 그것, 없으면 이 요청이 들어온 주소 */
function baseUrlOf(req: FastifyRequest): string {
  const configured = settings.panel().baseUrl.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `${req.protocol}://${req.headers.host}`;
}

/** 다른 HROne 이 준 Bearer 로 살아 있는 보내기 기록을 찾는다. 없으면 undefined */
function pullRow(req: FastifyRequest): TransferRow | undefined {
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
  const secret = m?.[1];
  if (!secret) return undefined;
  return findOutByAuth(authHash(secret));
}

function pullActor(req: FastifyRequest) {
  return { username: 'transfer', ip: req.clientIp };
}

export function registerTransferOut(server: FastifyInstance) {
  // ----- 보내기 기록 (로그인 필요) -----

  server.get('/api/transfers', async () => ({ items: listTransfers() }));

  server.get('/api/transfers/export-preview', async (req) => {
    const qs = req.query as { apps?: unknown; dbs?: unknown };
    return exportPreview(splitList(qs.apps), splitList(qs.dbs));
  });

  server.post('/api/transfers/export', async (req) => {
    const b = (req.body ?? {}) as Body;
    reauth(req, b.password, b.totp);
    const baseUrl = baseUrlOf(req);
    return startExport({ apps: strList(b.apps), dbs: strList(b.dbs), mode: typeof b.mode === 'string' ? b.mode : '', baseUrl }, actor(req));
  });

  server.delete('/api/transfers/:id', async (req) => {
    const { id } = req.params as { id: string };
    deleteTransfer(Number(id), actor(req));
    return { ok: true };
  });

  server.post('/api/transfers/:id/restart-source', async (req) => {
    const { id } = req.params as { id: string };
    const started = await restartSource(Number(id), actor(req));
    return { ok: true, started };
  });

  // ----- 받는 서버용 pull API (세션 없음, Bearer 로만 확인) -----

  server.get('/api/transfer-pull/summary', async (req, reply) => {
    const row = pullRow(req);
    if (!row) return reply.code(401).send({ error: PULL_BAD });
    return JSON.parse(row.summary) as object;
  });

  server.get('/api/transfer-pull/bundle', async (req, reply) => {
    const row = pullRow(req);
    if (!row?.file) return reply.code(401).send({ error: PULL_BAD });
    const file = row.file;
    const size = fs.statSync(file).size;
    reply.header('content-type', 'application/octet-stream');
    reply.header('content-length', size);
    // 끝까지 보냈을 때만 sent 로 바꾼다 (중간에 끊기면 다시 받을 수 있어야 한다)
    reply.raw.once('finish', () => {
      updateTransfer(row.id, { status: 'sent', peer: req.clientIp });
      audit(pullActor(req), 'transfer.sent', String(row.id));
    });
    const stream = fs.createReadStream(file);
    stream.on('error', (e) => {
      log.warn(`transfer ${row.id} 읽기 실패: ${errMsg(e)}`);
      reply.raw.destroy();
    });
    return reply.send(stream);
  });

  server.post('/api/transfer-pull/complete', async (req, reply) => {
    const row = pullRow(req);
    if (!row) return reply.code(401).send({ error: PULL_BAD });
    const b = (req.body ?? {}) as { ok?: unknown; message?: unknown };
    if (b.ok === true) {
      if (row.file) fs.rmSync(row.file, { force: true });
      updateTransfer(row.id, { status: 'completed', finished_at: now(), file: null, error: null });
      audit(pullActor(req), 'transfer.completed', String(row.id));
    } else {
      const msg = b.message === undefined ? '알 수 없는 오류' : String(b.message);
      updateTransfer(row.id, { error: `받는 서버 오류: ${msg}` });
    }
    return { ok: true };
  });
}
