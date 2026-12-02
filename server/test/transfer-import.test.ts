import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// 각 테스트 파일은 따로 실행되므로 임시 데이터 폴더를 먼저 지정한다
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hrone-imp-'));
process.env.HRONE_DATA = tmp;
const Fastify = (await import('fastify')).default;
const { openDb } = await import('../lib/db.ts');
openDb();
const { HttpError } = await import('../lib/util.ts');
const imp = await import('../services/transfer/import.ts');
const { makeCode, newSecret } = await import('../services/transfer/crypto.ts');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const dbConfig = (over: Record<string, unknown> = {}) =>
  ({
    port: 3306,
    bind: 'local',
    autostart: true,
    resources: { cpu: null, memoryMB: null, swapMB: null, tasks: null, cpuWeight: null },
    limits: { maxConnections: 10 },
    backup: { enabled: false, mode: 'daily', time: '04:00', intervalHours: 6, keep: 7 },
    defaultDb: 'shop',
    appUser: 'shop',
    adminUser: 'admin',
    ...over,
  }) as never;

function summaryOf(): Parameters<typeof imp.validateManifest>[1] {
  return {
    format: 1,
    createdAt: 1,
    source: { hostname: 'a', version: '1' },
    mode: 'copy',
    bundleSize: 0,
    dbs: [{ slug: 'shop-db', name: 'shop', type: 'mariadb', port: 3306, bind: 'local', size: 1 }],
    apps: [
      {
        slug: 'shop',
        name: 'shop',
        runtime: 'node',
        repoUrl: '',
        branch: 'main',
        port: 3000,
        publicUrl: '',
        auth: 'none',
        usesGlobalToken: false,
        links: [],
        size: 1,
      },
    ],
  } as never;
}

function manifestOf(over: Record<string, unknown> = {}) {
  return {
    format: 1,
    createdAt: 1,
    source: { hostname: 'a', version: '1' },
    mode: 'copy',
    dbs: [
      {
        slug: 'shop-db',
        name: 'shop',
        type: 'mariadb',
        config: dbConfig(),
        secrets: { adminPassword: 'x', appPassword: 'y' },
        dump: 'dbs/shop-db.sql.gz',
        size: 1,
      },
    ],
    apps: [
      {
        slug: 'shop',
        name: 'shop',
        config: {},
        env: [],
        secrets: {},
        deployedSha: null,
        desiredState: 'running',
        links: [],
        deployKey: null,
        archive: 'apps/shop.tar.gz',
        size: 1,
      },
    ],
    ...over,
  };
}

// ---------- validateManifest ----------

test('validateManifest: 맞는 manifest 는 통과', () => {
  assert.doesNotThrow(() => imp.validateManifest(manifestOf(), summaryOf()));
});

test('validateManifest: 형식 번호가 다르면 실패', () => {
  assert.throws(() => imp.validateManifest(manifestOf({ format: 2 }), summaryOf()), /형식/);
});

test('validateManifest: 덤프 경로에 .. 이 있으면 실패', () => {
  const m = manifestOf();
  m.dbs[0].dump = 'dbs/../shop-db.sql.gz';
  assert.throws(() => imp.validateManifest(m, summaryOf()), /덤프 파일 경로/);
});

test('validateManifest: 종류에 맞지 않는 확장자는 실패', () => {
  const m = manifestOf();
  m.dbs[0].type = 'redis';
  assert.throws(() => imp.validateManifest(m, summaryOf()), /덤프 파일 경로/);
  const r = manifestOf();
  r.dbs[0].dump = 'dbs/shop-db.rdb.gz';
  assert.throws(() => imp.validateManifest(r, summaryOf()), /덤프 파일 경로/);
});

test('validateManifest: 압축 파일 경로가 다르면 실패', () => {
  const m = manifestOf();
  m.apps[0].archive = 'apps/other.tar.gz';
  assert.throws(() => imp.validateManifest(m, summaryOf()), /압축 파일 경로/);
});

test('validateManifest: 슬러그 집합이 요약과 다르면 실패', () => {
  const m = manifestOf();
  m.apps[0].slug = 'other';
  m.apps[0].archive = 'apps/other.tar.gz';
  assert.throws(() => imp.validateManifest(m, summaryOf()), /앱 목록/);
  const d = manifestOf({ dbs: [] });
  assert.throws(() => imp.validateManifest(d, summaryOf()), /DB 목록/);
});

// ---------- importDbConfig ----------

test('importDbConfig: 원본 한도는 유지하고 빠진 키만 기본값으로 채운다', () => {
  const c = imp.importDbConfig(dbConfig(), 'mariadb', 3310, 'all');
  assert.equal(c.port, 3310);
  assert.equal(c.bind, 'all');
  assert.equal((c.limits as { maxConnections: number }).maxConnections, 10);
  assert.equal((c.limits as { innodbBufferPoolMB: number }).innodbBufferPoolMB, 256);
  assert.equal(c.defaultDb, 'shop');
  assert.equal(c.backup.keep, 7);
});

test('importDbConfig: redis 기본 한도 채우기', () => {
  const c = imp.importDbConfig(dbConfig({ limits: { maxMemoryMB: 128 } }), 'redis', 6380, 'local');
  assert.equal((c.limits as { maxMemoryMB: number }).maxMemoryMB, 128);
  assert.equal((c.limits as { maxMemoryPolicy: string }).maxMemoryPolicy, 'noeviction');
});

// ---------- inspect (#6) 와 A 의 응답 매핑 ----------

let replyStatus = 200;
let replyText = '';
const secret = newSecret();
const app = Fastify();
app.get('/api/transfer-pull/summary', async (req, reply) => {
  if (req.headers.authorization !== `Bearer ${secret}`) return reply.code(401).send({ error: 'x' });
  if (replyStatus !== 200) return reply.code(replyStatus).type('text/plain').send(replyText);
  return summaryOf();
});
await app.listen({ host: '127.0.0.1', port: 0 });
after(() => app.close());
const port = (app.server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

test('inspect: 200 이면 요약과 계획, 주소 뒤 / 는 뗀다', async () => {
  replyStatus = 200;
  const r = await imp.inspect({ code: makeCode(base, secret), address: `${base}/`, renames: {} });
  assert.equal(r.baseUrl, base);
  assert.equal(r.summary.apps[0].slug, 'shop');
  assert.deepEqual(r.plan.errors, []);
  assert.equal(r.plan.items.length, 2);
});

test('inspect: A 가 401 이면 400 코드 오류', async () => {
  const wrong = makeCode(base, newSecret());
  await assert.rejects(imp.inspect({ code: wrong }), (e) => e instanceof HttpError && e.status === 400 && e.message === '이전 코드가 틀렸거나 만료되었습니다');
});

test('inspect: A 가 404 이면 502 업데이트 안내', async () => {
  replyStatus = 404;
  replyText = 'not found';
  await assert.rejects(imp.inspect({ code: makeCode(base, secret) }), (e) => e instanceof HttpError && e.status === 502 && e.message === '보내는 서버의 HROne 이 이 기능을 지원하지 않습니다. 업데이트하세요');
  replyStatus = 200;
});

test('inspect: A 가 403 이면 502 와 A 의 본문', async () => {
  replyStatus = 403;
  replyText = '접속 IP 가 허용되지 않음';
  await assert.rejects(imp.inspect({ code: makeCode(base, secret) }), (e) => e instanceof HttpError && e.status === 502 && e.message === '보내는 서버가 이 서버의 접속을 막았습니다: 접속 IP 가 허용되지 않음');
  replyStatus = 200;
});

test('inspect: 연결이 안 되면 502 연결 오류', async () => {
  // 빈 포트를 잡았다가 닫아, 거기로 연결하면 실패하도록 만든다
  const closed = await new Promise<number>((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
  await assert.rejects(imp.inspect({ code: makeCode(`http://127.0.0.1:${closed}`, secret) }), (e) => e instanceof HttpError && e.status === 502 && e.message.startsWith('보내는 서버에 연결하지 못했습니다: '));
});

test('inspect: 주소가 http(s) 가 아니면 400', async () => {
  await assert.rejects(imp.inspect({ code: makeCode(base, secret), address: 'ftp://x.example' }), (e) => e instanceof HttpError && e.status === 400 && e.message === '주소는 http:// 또는 https:// 로 시작해야 합니다');
});
