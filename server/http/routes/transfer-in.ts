import type { FastifyInstance } from 'fastify';
import { HttpError } from '../../lib/util.ts';
import { inspect, startImport } from '../../services/transfer/import.ts';
import type { Renames } from '../../services/transfer/types.ts';
import { actor, reauth } from '../auth.ts';

type Body = Record<string, any>;

/** renames: { 'app:<slug>' | 'db:<slug>': 새 slug } 만 받는다 */
function parseRenames(v: unknown): Renames {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'renames 형식이 잘못됐습니다');
  const out: Renames = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== 'string') throw new HttpError(400, 'renames 형식이 잘못됐습니다');
    out[k] = val;
  }
  return out;
}

export function registerTransferIn(server: FastifyInstance) {
  // 미리보기: 보내는 서버의 요약을 받아 계획만 계산한다
  server.post('/api/transfers/inspect', async (req) => {
    const b = (req.body ?? {}) as Body;
    return inspect({
      code: typeof b.code === 'string' ? b.code : '',
      address: b.address,
      renames: parseRenames(b.renames),
    });
  });

  // 가져오기 시작: 비밀번호(+OTP) 확인 후 작업을 돌린다
  server.post('/api/transfers/import', async (req) => {
    const b = (req.body ?? {}) as Body;
    reauth(req, b.password, b.totp);
    if (typeof b.start !== 'boolean') throw new HttpError(400, 'start 는 true 또는 false 여야 합니다');
    return startImport(
      {
        code: typeof b.code === 'string' ? b.code : '',
        address: b.address,
        renames: parseRenames(b.renames),
        start: b.start,
      },
      actor(req),
    );
  });
}
