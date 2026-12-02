import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { decryptFile, encryptToFile, makeCode, newSecret, parseCode, bundleKey } from '../services/transfer/crypto.ts';
import { planImport } from '../services/transfer/plan.ts';
import type { LocalState, SummaryApp, SummaryDb, TransferSummary } from '../services/transfer/types.ts';

const BAD_FILE = '이전 코드가 맞지 않거나 파일이 손상되었습니다';

// ---------- 코드 ----------

test('이전 코드 만들기 → 풀기 왕복 (포트 포함 주소)', () => {
  const secret = newSecret();
  assert.equal(secret.length, 43);
  const code = makeCode('http://100.1.2.3:3000', secret);
  assert.ok(code.startsWith('HRX1.'));
  assert.deepEqual(parseCode(`  ${code}\n`), { baseUrl: 'http://100.1.2.3:3000', secret });
});

test('이전 코드 형식이 틀리면 400', () => {
  const secret = newSecret();
  const expect = { status: 400, message: '이전 코드 형식이 아닙니다' };
  assert.throws(() => parseCode(`abc.${Buffer.from(`http://a|${secret}`).toString('base64url')}`), expect, 'prefix');
  assert.throws(() => parseCode('HRX1.!!!!'), expect, 'bad base64');
  assert.throws(() => parseCode('HRX1.aGVsbG8'), expect, 'no separator');
  assert.throws(() => parseCode(makeCode('ftp://100.1.2.3:21', secret)), expect, 'non-http');
  assert.throws(() => parseCode(makeCode('http://100.1.2.3:3000', 'short')), expect, 'short secret');
});

// ---------- 암호화 번들 ----------

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hrone-transfer-test-'));
}

test('번들 암호화 → 복호화 왕복 (3 MB)', async () => {
  const dir = tmpDir();
  try {
    const data = crypto.randomBytes(3 * 1024 * 1024);
    const key = bundleKey(newSecret());
    const file = path.join(dir, 'b.hrx');
    const size = await encryptToFile(Readable.from(data), file, key);
    assert.equal(size, fs.statSync(file).size);
    assert.equal(size, 20 + data.length + 16);
    assert.equal(fs.readFileSync(file).subarray(0, 8).toString('ascii'), 'HRONEX01');
    const out = path.join(dir, 'b.tar');
    await decryptFile(file, key, out);
    assert.ok(fs.readFileSync(out).equals(data));
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('틀린 키면 실패하고 출력 파일을 남기지 않는다', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'b.hrx');
    const key = bundleKey(newSecret());
    await encryptToFile(Readable.from(Buffer.from('hello tar world '.repeat(100))), file, key);
    const out = path.join(dir, 'out.tar');
    await assert.rejects(decryptFile(file, bundleKey(newSecret()), out), { message: BAD_FILE });
    assert.equal(fs.existsSync(out), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('암호문 1바이트가 바뀌면 실패하고 출력 파일을 남기지 않는다', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'b.hrx');
    const key = bundleKey(newSecret());
    await encryptToFile(Readable.from(crypto.randomBytes(5000)), file, key);
    const buf = fs.readFileSync(file);
    buf[100] = buf[100]! ^ 0x01;
    fs.writeFileSync(file, buf);
    const out = path.join(dir, 'out.tar');
    await assert.rejects(decryptFile(file, key, out), { message: BAD_FILE });
    assert.equal(fs.existsSync(out), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 가져오기 계획 ----------

const local = (over: Partial<LocalState> = {}): LocalState => ({
  apps: new Set(),
  dbs: new Map(),
  usedPorts: new Set(),
  hasGlobalToken: true,
  freeBytes: 10 ** 12,
  ...over,
});

const summary = (over: Partial<TransferSummary> = {}): TransferSummary => ({
  format: 1,
  createdAt: 0,
  source: { hostname: 'a', version: '1' },
  mode: 'copy',
  bundleSize: 1000,
  dbs: [],
  apps: [],
  ...over,
});

const db = (slug: string, port = 3306, bind = 'local'): SummaryDb => ({ slug, name: slug, type: 'mariadb', port, bind, size: 1 });

const app = (slug: string, over: Partial<SummaryApp> = {}): SummaryApp => ({
  slug,
  name: slug,
  runtime: 'node',
  repoUrl: 'https://github.com/a/b.git',
  branch: 'main',
  port: 3000,
  publicUrl: '',
  auth: 'none',
  usesGlobalToken: false,
  links: [],
  size: 1,
  ...over,
});

test('충돌 없음: 포트 유지, DB 항목이 먼저', () => {
  const plan = planImport(summary({ dbs: [db('maria', 3307)], apps: [app('web', { port: 3000 })] }), local(), {});
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(
    plan.items.map((i) => [i.kind, i.to, i.port, i.portChanged, i.conflict]),
    [
      ['db', 'maria', 3307, false, false],
      ['app', 'web', 3000, false, false],
    ],
  );
});

test('같은 slug 가 있으면 오류, 이름을 바꾸면 해결', () => {
  const l = local({ apps: new Set(['web']) });
  const s = summary({ apps: [app('web')] });
  const bad = planImport(s, l, {});
  assert.deepEqual(bad.errors, ['앱 ID web 가 이미 있습니다. 다른 ID 를 정하세요']);
  assert.equal(bad.items[0]!.conflict, true);
  const ok = planImport(s, l, { 'app:web': 'web2' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.items[0]!.to, 'web2');
  assert.equal(ok.items[0]!.from, 'web');
});

test('DB 같은 slug 충돌 문구', () => {
  const plan = planImport(summary({ dbs: [db('maria')] }), local({ dbs: new Map([['maria', 'mariadb']]) }), {});
  assert.deepEqual(plan.errors, ['DB ID maria 가 이미 있습니다. 다른 ID 를 정하세요']);
});

test('잘못된 이름 바꾸기는 slug 오류', () => {
  const plan = planImport(summary({ apps: [app('web')] }), local(), { 'app:web': 'Bad_Name' });
  assert.deepEqual(plan.errors, ['bad_name: ID 는 영문 소문자로 시작하고 영문 소문자·숫자·- 로 2~24자여야 합니다']);
});

test('같은 이름으로 바꾸면 두 번 쓰였다는 오류', () => {
  const plan = planImport(summary({ apps: [app('web'), app('api')] }), local(), { 'app:web': 'newone', 'app:api': 'newone' });
  assert.deepEqual(plan.errors, ['ID newone 가 두 번 쓰였습니다']);
});

test('쓰고 있는 포트는 새로 잡는다', () => {
  const plan = planImport(summary({ apps: [app('web', { port: 3000 })] }), local({ usedPorts: new Set([3000]) }), {});
  assert.equal(plan.items[0]!.port, null);
  assert.equal(plan.items[0]!.portChanged, true);
});

test('같은 빈 포트를 두 항목이 쓰면 두 번째만 바뀐다', () => {
  const plan = planImport(summary({ apps: [app('web', { port: 4000 }), app('api', { port: 4000 })] }), local(), {});
  assert.deepEqual(
    plan.items.map((i) => [i.port, i.portChanged]),
    [
      [4000, false],
      [null, true],
    ],
  );
});

test('포트가 없는 앱은 null 그대로, 바뀜 아님', () => {
  const plan = planImport(summary({ apps: [app('web', { port: null })] }), local(), {});
  assert.equal(plan.items[0]!.port, null);
  assert.equal(plan.items[0]!.portChanged, false);
});

test('IP 로 열린 DB 는 local 로 바꾸고 경고', () => {
  const plan = planImport(summary({ dbs: [db('maria', 3306, '100.1.2.3')] }), local(), {});
  assert.equal(plan.items[0]!.bind, 'local');
  assert.equal(plan.items[0]!.bindChanged, true);
  assert.deepEqual(plan.warnings, ['DB maria: 보내는 서버 IP(100.1.2.3)에만 열려 있던 설정을 이 서버에서는 local 로 바꿉니다']);
});

test('all 과 local 은 그대로 둔다', () => {
  const plan = planImport(summary({ dbs: [db('a', 3306, 'all'), db('b', 3307, 'local')] }), local(), {});
  assert.deepEqual(plan.items.map((i) => [i.bind, i.bindChanged]), [
    ['all', false],
    ['local', false],
  ]);
  assert.deepEqual(plan.warnings, []);
});

test('연결: 묶인 DB 는 bundle, 이 서버의 같은 이름 DB 는 local, 없으면 missing', () => {
  const s = summary({
    dbs: [db('maria')],
    apps: [
      app('web', {
        links: [
          { db: 'maria', prefix: 'DB_', dbType: 'mariadb' },
          { db: 'pg', prefix: 'PG_', dbType: 'mariadb' },
          { db: 'other', prefix: 'O_', dbType: 'mariadb' },
        ],
      }),
    ],
  });
  const plan = planImport(s, local({ dbs: new Map([['pg', 'mariadb']]) }), { 'db:maria': 'maria2' });
  assert.deepEqual(plan.links, [
    { app: 'web', db: 'maria2', prefix: 'DB_', via: 'bundle' },
    { app: 'web', db: 'pg', prefix: 'PG_', via: 'local' },
    { app: 'web', db: 'other', prefix: 'O_', via: 'missing' },
  ]);
  assert.deepEqual(plan.warnings, [
    '앱 web: 함께 오지 않은 DB pg 대신 이 서버의 같은 이름 DB 에 연결합니다',
    '앱 web: 연결된 DB other 가 함께 오지 않아 연결을 뺍니다',
  ]);
});

test('전역 GitHub 토큰 경고는 이 서버에 토큰이 없을 때만', () => {
  const s = summary({ apps: [app('web', { usesGlobalToken: true })] });
  const warn = '앱 web: 보내는 서버의 전역 GitHub 토큰을 쓰던 앱입니다. 이 서버 설정에 GitHub 토큰을 넣어야 배포됩니다';
  assert.deepEqual(planImport(s, local({ hasGlobalToken: false }), {}).warnings, [warn]);
  assert.deepEqual(planImport(s, local({ hasGlobalToken: true }), {}).warnings, []);
});

test('공개 주소가 있으면 cloudflared 경고', () => {
  const plan = planImport(summary({ apps: [app('web', { publicUrl: 'https://web.example.kr' })] }), local(), {});
  assert.deepEqual(plan.warnings, ['앱 web: 공개 주소 https://web.example.kr 의 cloudflared 연결을 이 서버의 포트로 바꿔야 합니다']);
});

test('디스크가 번들의 3배보다 적으면 오류', () => {
  const plan = planImport(summary({ bundleSize: 1000, apps: [app('web')] }), local({ freeBytes: 2999 }), {});
  assert.equal(plan.errors.length, 1);
  assert.match(plan.errors[0]!, /^디스크 공간이 부족합니다 \(필요 약 .+, 남은 공간 .+\)$/);
});

test('형식 2 는 버전 오류 하나만', () => {
  const plan = planImport(summary({ format: 2 as unknown as 1, apps: [app('web')] }), local(), {});
  assert.deepEqual(plan.errors, ['보내는 서버와 HROne 버전이 맞지 않습니다. 양쪽을 최신으로 업데이트하세요']);
  assert.deepEqual(plan.items, []);
});
