import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';

// 각 테스트 파일은 따로 실행되므로 여기서 임시 데이터 폴더를 지정해도 다른 테스트에 영향이 없다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hrone-tx-'));
process.env.HRONE_DATA = tmp;
const { openDb, now } = await import('../lib/db.ts');
openDb();
const Fastify = (await import('fastify')).default;
const { registerTransferOut } = await import('../http/routes/transfer-out.ts');
const { authHash, bundleKey, encryptToFile, newSecret } = await import('../services/transfer/crypto.ts');
const { buildSummary, previewRules } = await import('../services/transfer/export.ts');
const { insertTransfer, getTransfer } = await import('../services/transfer/store.ts');
const { TRANSFER_FORMAT } = await import('../services/transfer/types.ts');
const { DATA } = await import('../lib/paths.ts');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const BAD = { error: '이전 코드가 틀렸거나 만료되었습니다' };

// ---------- 미리보기 규칙 ----------

test('미리보기: 연결 DB 추천, 함께 안 옮기는 앱 경고, 전역 토큰 경고', () => {
  const r = previewRules({
    apps: [
      { slug: 'bot', dbs: ['bot-db', 'shared'], tokenMissing: false },
      { slug: 'web', dbs: ['shared'], tokenMissing: true },
    ],
    dbs: ['bot-db'],
    dbUsers: { 'bot-db': ['bot'], shared: ['bot', 'web', 'other'] },
  });
  assert.deepEqual(r.suggestDbs, ['shared']);
  assert.deepEqual(r.warnings, ['앱 web 는 이 서버의 전역 GitHub 토큰을 씁니다. 받는 서버에도 토큰이 있어야 합니다']);

  const r2 = previewRules({
    apps: [{ slug: 'bot', dbs: ['shared'], tokenMissing: true }],
    dbs: ['shared'],
    dbUsers: { shared: ['bot', 'other'] },
  });
  assert.deepEqual(r2.suggestDbs, []);
  assert.deepEqual(r2.warnings, [
    'DB shared 는 함께 옮기지 않는 앱 other 도 쓰고 있어, 옮기기 모드에서도 원본 DB 는 켜 둡니다',
    '앱 bot 는 이 서버의 전역 GitHub 토큰을 씁니다. 받는 서버에도 토큰이 있어야 합니다',
  ]);
});

test('미리보기: 고른 것이 없으면 아무것도 추천하지 않는다', () => {
  assert.deepEqual(previewRules({ apps: [], dbs: [], dbUsers: {} }), { suggestDbs: [], warnings: [] });
});

// ---------- 요약에 비밀이 없는지 ----------

test('요약은 env, 비밀번호, 토큰, 배포 키를 담지 않는다', () => {
  const SENT = ['ENV-SENTINEL-1', 'DB-PASS-SENTINEL', 'GIT-TOKEN-SENTINEL', 'DEPLOY-KEY-SENTINEL', 'WEBHOOK-SENTINEL'];
  const manifest = {
    format: 1 as const,
    createdAt: 1000,
    source: { hostname: 'h', version: '1.0.0' },
    mode: 'move' as const,
    dbs: [
      {
        slug: 'bot-db',
        name: 'bot db',
        type: 'mariadb' as const,
        config: { port: 3307, bind: 'local' } as never,
        secrets: { adminPassword: SENT[1]!, appPassword: SENT[1]! },
        dump: 'dbs/bot-db.sql.gz',
        size: 42,
      },
    ],
    apps: [
      {
        slug: 'bot',
        name: 'bot',
        config: {
          runtime: 'node',
          repoUrl: 'https://github.com/x/y.git',
          branch: 'main',
          auth: 'token',
          port: 3000,
          publicUrl: '',
        } as never,
        env: [{ key: 'SECRET_ENV', value: SENT[0]! }],
        secrets: { webhookSecret: SENT[4]!, discordWebhook: '', gitToken: '' },
        deployedSha: 'abc',
        desiredState: 'running' as const,
        links: [{ db: 'bot-db', prefix: '' }],
        deployKey: { private: SENT[3]!, public: 'ssh-ed25519 AAA' },
        archive: 'apps/bot.tar.gz',
        size: 7,
      },
    ],
  };
  const summary = buildSummary(manifest, 99, { 'bot-db': 'mariadb' });
  const text = JSON.stringify(summary);
  for (const s of SENT) assert.ok(!text.includes(s), `요약에 ${s} 가 들어 있음`);
  assert.ok(!text.includes('deployKey') && !text.includes('"env"') && !text.includes('secrets'));
  assert.equal(summary.format, TRANSFER_FORMAT);
  assert.equal(summary.bundleSize, 99);
  assert.equal(summary.apps[0]!.usesGlobalToken, true);
  assert.deepEqual(summary.apps[0]!.links, [{ db: 'bot-db', prefix: '', dbType: 'mariadb' }]);
  assert.equal(summary.dbs[0]!.port, 3307);
});

// ---------- pull API (라우트 수준) ----------

const server = Fastify({ logger: false });
server.decorateRequest('clientIp', '');
server.addHook('onRequest', async (req) => {
  req.clientIp = '100.64.0.9';
});
registerTransferOut(server);
await server.ready();
after(() => server.close());

const PLAIN = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
const summaryStored = { format: 1, createdAt: 1, source: { hostname: 'h', version: '1' }, mode: 'copy', bundleSize: PLAIN.length, dbs: [], apps: [] };

/** 보내기 기록 한 줄 + 실제 .hrx 파일을 만든다 */
async function seedOut(opts: { expiresAt?: number; status?: 'ready' | 'sent' }) {
  const secret = newSecret();
  const file = path.join(DATA, 'transfers', `${Math.random().toString(36).slice(2)}.hrx`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const size = await encryptToFile(Readable.from([PLAIN]), file, bundleKey(secret));
  const id = insertTransfer({
    direction: 'out',
    status: opts.status ?? 'ready',
    mode: 'copy',
    auth_hash: authHash(secret),
    file,
    size,
    summary: JSON.stringify(summaryStored),
    expires_at: opts.expiresAt ?? now() + 3600_000,
  });
  return { id, secret, file, size };
}

const bearer = (s: string) => ({ authorization: `Bearer ${s}` });

test('pull 요약: 맞는 Bearer 면 저장된 요약, 틀리면 401', async () => {
  const a = await seedOut({});
  const ok = await server.inject({ method: 'GET', url: '/api/transfer-pull/summary', headers: bearer(a.secret) });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), summaryStored);

  const wrong = await server.inject({ method: 'GET', url: '/api/transfer-pull/summary', headers: bearer(newSecret()) });
  assert.equal(wrong.statusCode, 401);
  assert.deepEqual(wrong.json(), BAD);

  const none = await server.inject({ method: 'GET', url: '/api/transfer-pull/summary' });
  assert.equal(none.statusCode, 401);
  assert.deepEqual(none.json(), BAD);

  const notBearer = await server.inject({ method: 'GET', url: '/api/transfer-pull/summary', headers: { authorization: a.secret } });
  assert.equal(notBearer.statusCode, 401);
});

test('pull 요약: 만료된 기록은 401', async () => {
  const expired = await seedOut({ expiresAt: now() - 1000 });
  const res = await server.inject({ method: 'GET', url: '/api/transfer-pull/summary', headers: bearer(expired.secret) });
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.json(), BAD);
});

test('pull 번들: 바이트가 파일과 같고 끝나면 sent', async () => {
  const a = await seedOut({});
  const res = await server.inject({ method: 'GET', url: '/api/transfer-pull/bundle', headers: bearer(a.secret) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/octet-stream');
  assert.equal(Number(res.headers['content-length']), a.size);
  assert.ok(res.rawPayload.equals(fs.readFileSync(a.file)));
  // finish 이벤트 뒤에 상태가 바뀐다
  for (let i = 0; i < 50 && getTransfer(a.id).status !== 'sent'; i++) await new Promise((r) => setTimeout(r, 10));
  const row = getTransfer(a.id);
  assert.equal(row.status, 'sent');
  assert.equal(row.peer, '100.64.0.9');

  const bad = await server.inject({ method: 'GET', url: '/api/transfer-pull/bundle', headers: bearer(newSecret()) });
  assert.equal(bad.statusCode, 401);
  assert.deepEqual(bad.json(), BAD);
});

test('pull 완료: ok 면 completed, 파일 삭제', async () => {
  const a = await seedOut({ status: 'sent' });
  const res = await server.inject({
    method: 'POST',
    url: '/api/transfer-pull/complete',
    headers: bearer(a.secret),
    payload: { ok: true },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  const row = getTransfer(a.id);
  assert.equal(row.status, 'completed');
  assert.ok(row.finished_at);
  assert.equal(fs.existsSync(a.file), false);
});

test('pull 완료: ok=false 면 에러 문장만 남기고 상태는 그대로', async () => {
  const a = await seedOut({});
  const res = await server.inject({
    method: 'POST',
    url: '/api/transfer-pull/complete',
    headers: bearer(a.secret),
    payload: { ok: false, message: 'x' },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  const row = getTransfer(a.id);
  assert.equal(row.status, 'ready');
  assert.equal(row.error, '받는 서버 오류: x');
  assert.ok(fs.existsSync(a.file));
});
