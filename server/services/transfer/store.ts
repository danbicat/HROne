import fs from 'node:fs';
import type { SQLInputValue } from 'node:sqlite';
import { decrypt } from '../../lib/crypto.ts';
import { now, q } from '../../lib/db.ts';
import { bus } from '../../lib/events.ts';
import { errMsg, log } from '../../lib/log.ts';
import { PATHS } from '../../lib/paths.ts';
import { HttpError } from '../../lib/util.ts';
import type { InStatus, OutStatus, TransferDirection, TransferMode, TransferRow, TransferSummary, TransferView } from './types.ts';

const COLUMNS = new Set([
  'direction',
  'status',
  'mode',
  'auth_hash',
  'code_enc',
  'file',
  'size',
  'summary',
  'source_state',
  'peer',
  'result',
  'error',
  'created_by',
  'created_at',
  'expires_at',
  'finished_at',
]);
const UPDATABLE = new Set([...COLUMNS].filter((c) => c !== 'created_at'));

/** 새 기록을 넣는다 (created_at 은 지금). 새 id 를 돌려준다 */
export function insertTransfer(fields: Partial<TransferRow> & { direction: TransferDirection; status: OutStatus | InStatus; mode: TransferMode }): number {
  const data: Record<string, unknown> = { ...fields, created_at: now() };
  const entries = Object.entries(data).filter(([k, v]) => COLUMNS.has(k) && v !== undefined);
  const r = q.run(
    `INSERT INTO transfers (${entries.map(([k]) => k).join(', ')}) VALUES (${entries.map(() => '?').join(', ')})`,
    ...entries.map(([, v]) => v as SQLInputValue),
  );
  return Number(r.lastInsertRowid);
}

export function getTransfer(id: number): TransferRow {
  const row = q.get<TransferRow>('SELECT * FROM transfers WHERE id = ?', id);
  if (!row) throw new HttpError(404, '이전 기록을 찾을 수 없습니다');
  return row;
}

/** 열 이름을 제한한 부분 갱신. 바뀌면 'transfers' 이벤트를 보낸다 */
export function updateTransfer(id: number, patch: Partial<TransferRow>): void {
  const entries = Object.entries(patch).filter(([k, v]) => UPDATABLE.has(k) && v !== undefined);
  if (entries.length) {
    q.run(
      `UPDATE transfers SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
      ...entries.map(([, v]) => v as SQLInputValue),
      id,
    );
  }
  bus.publish('transfers', { id });
}

/** 받는 쪽 Bearer 해시로 살아 있는 보내기 기록을 찾는다 */
export function findOutByAuth(hash: string): TransferRow | undefined {
  return q.get<TransferRow>(
    `SELECT * FROM transfers WHERE auth_hash = ? AND direction = 'out' AND status IN ('ready', 'sent') AND expires_at > ?`,
    hash,
    now(),
  );
}

function parseJson<T>(s: string, fallback: T): T {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function toView(row: TransferRow): TransferView {
  const summary = parseJson<TransferSummary | Record<string, never>>(row.summary, {});
  const state = parseJson<{ apps?: object; dbs?: object }>(row.source_state, {});
  const hasState = Object.keys(state.apps ?? {}).length + Object.keys(state.dbs ?? {}).length > 0;
  const isOut = row.direction === 'out';
  return {
    id: row.id,
    direction: row.direction,
    status: row.status,
    mode: row.mode,
    size: row.size,
    summary: Object.keys(summary).length ? (summary as TransferSummary) : null,
    peer: row.peer,
    result: parseJson<object>(row.result, {}),
    error: row.error,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    finishedAt: row.finished_at,
    code: isOut && (row.status === 'ready' || row.status === 'sent') && row.code_enc ? decrypt(row.code_enc) : null,
    canRestartSource: isOut && row.mode === 'move' && hasState && row.status !== 'building',
  };
}

export function listTransfers(): TransferView[] {
  return q.all<TransferRow>('SELECT * FROM transfers ORDER BY id DESC LIMIT 100').map(toView);
}

/** 부팅 때: 진행 중이던 작업은 끝낼 수 없으니 실패로 바꾼다 */
export function recoverOnBoot() {
  q.run(
    `UPDATE transfers SET status = 'failed', error = ?, finished_at = ? WHERE status IN ('building', 'running')`,
    '패널이 재시작되어 중단됐습니다',
    now(),
  );
}

/** 만료된 보내기 번들을 지우고 expired 로 바꾼다 (10분마다) */
export function expireTick() {
  const rows = q.all<TransferRow>(
    `SELECT * FROM transfers WHERE direction = 'out' AND status IN ('ready', 'sent') AND expires_at < ?`,
    now(),
  );
  for (const r of rows) {
    try {
      if (r.file) fs.rmSync(r.file, { force: true });
      updateTransfer(r.id, { status: 'expired' });
    } catch (e) {
      log.warn(`transfer ${r.id} expire: ${errMsg(e)}`);
    }
  }
}

export function transfersDir(): string {
  fs.mkdirSync(PATHS.transfers, { recursive: true, mode: 0o700 });
  return PATHS.transfers;
}
