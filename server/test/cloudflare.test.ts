import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import {
  appStatusWith,
  hostnameOf,
  localPort,
  parseTunnelToken,
  publishWith,
  removeIngress,
  sameService,
  unpublishWith,
  upsertIngress,
  zoneCandidates,
  type IngressRule,
} from '../services/cloudflare.ts';

const TUNNEL = { accountId: 'acc1', tunnelId: 'tun1', source: 'test' };
const CTX = { token: 'tok', tunnel: TUNNEL };
const TARGET = 'tun1.cfargotunnel.com';

test('터널 토큰 파싱', () => {
  const good = Buffer.from(JSON.stringify({ a: 'acc1', t: 'tun1', s: 'secret' })).toString('base64');
  assert.deepEqual(parseTunnelToken(good), { accountId: 'acc1', tunnelId: 'tun1' });
  assert.equal(parseTunnelToken('garbage!!'), null);
  assert.equal(parseTunnelToken(Buffer.from('{"a":"x"}').toString('base64')), null);
  assert.equal(parseTunnelToken(''), null);
});

test('ingress 추가: catch-all 앞에 넣고 같은 호스트는 교체, 나머지 유지', () => {
  const ingress: IngressRule[] = [
    { hostname: 'a.danbi.cat', service: 'http://127.0.0.1:4000', originRequest: { noTLSVerify: true } },
    { hostname: 'b.danbi.cat', service: 'http://127.0.0.1:4001' },
    { service: 'http_status:404' },
  ];
  const next = upsertIngress(ingress, 'A.danbi.cat', 'http://127.0.0.1:4002');
  assert.deepEqual(next, [
    { hostname: 'b.danbi.cat', service: 'http://127.0.0.1:4001' },
    { hostname: 'A.danbi.cat', service: 'http://127.0.0.1:4002' },
    { service: 'http_status:404' },
  ]);
  assert.deepEqual(upsertIngress(undefined, 'x.danbi.cat', 'http://127.0.0.1:1'), [
    { hostname: 'x.danbi.cat', service: 'http://127.0.0.1:1' },
    { service: 'http_status:404' },
  ]);
  const noCatchAll = upsertIngress([{ hostname: 'b.danbi.cat', service: 'http://127.0.0.1:4001' }], 'c.danbi.cat', 'http://127.0.0.1:5');
  assert.deepEqual(noCatchAll.at(-1), { service: 'http_status:404' });
  assert.equal(noCatchAll.length, 3);
});

test('ingress 제거', () => {
  const ingress: IngressRule[] = [{ hostname: 'a.danbi.cat', service: 'http://127.0.0.1:4000' }, { service: 'http_status:404' }];
  assert.deepEqual(removeIngress(ingress, 'A.DANBI.CAT'), [{ service: 'http_status:404' }]);
  assert.deepEqual(removeIngress(undefined, 'a.danbi.cat'), []);
});

test('영역 후보와 호스트 이름', () => {
  assert.deepEqual(zoneCandidates('a.b.danbi.cat'), ['a.b.danbi.cat', 'b.danbi.cat', 'danbi.cat']);
  assert.deepEqual(zoneCandidates('danbi.cat'), ['danbi.cat']);
  assert.equal(hostnameOf('https://todo.danbi.cat/x'), 'todo.danbi.cat');
  assert.equal(hostnameOf('Todo.Danbi.cat'), 'todo.danbi.cat');
  assert.equal(hostnameOf(''), null);
  assert.equal(hostnameOf('   '), null);
});

// ----- 가짜 Cloudflare API -----

interface Stub {
  config: { ingress?: IngressRule[]; 'warp-routing'?: unknown } | null;
  records: { id: string; type: string; name: string; content: string; proxied?: boolean; comment?: string }[];
  calls: { method: string; path: string; body: unknown }[];
}

const stub: Stub = { config: null, records: [], calls: [] };
let server: http.Server;

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    stub.calls.push({ method: req.method ?? '', path: path + url.search, body });
    const send = (status: number, result: unknown, success = true) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(success ? { success: true, errors: [], result } : { success: false, errors: [{ message: 'nope' }], result: null }));
    };
    if (path === '/client/v4/user/tokens/verify') return send(200, { status: 'active' });
    if (path === '/client/v4/zones') return send(200, url.searchParams.get('name') === 'danbi.cat' ? [{ id: 'z1', name: 'danbi.cat' }] : []);
    if (path === `/client/v4/accounts/acc1/cfd_tunnel/tun1/configurations`) {
      if (req.method === 'GET') return send(200, { config: stub.config });
      if (req.method === 'PUT') {
        stub.config = (body as { config: Stub['config'] }).config;
        return send(200, { config: stub.config });
      }
    }
    if (path === '/client/v4/zones/z1/dns_records') {
      if (req.method === 'GET') return send(200, stub.records.filter((r) => r.name === url.searchParams.get('name')));
      if (req.method === 'POST') {
        const rec = { id: `r${stub.records.length + 1}`, ...(body as object) } as Stub['records'][number];
        stub.records.push(rec);
        return send(200, rec);
      }
    }
    if (req.method === 'DELETE' && path.startsWith('/client/v4/zones/z1/dns_records/')) {
      const id = path.split('/').pop();
      stub.records = stub.records.filter((r) => r.id !== id);
      return send(200, { id });
    }
    send(404, null, false);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  process.env.HRONE_CF_API = `http://127.0.0.1:${port}/client/v4`;
});

after(() => {
  server.close();
  delete process.env.HRONE_CF_API;
});

function reset(config: Stub['config'], records: Stub['records'] = []) {
  stub.config = config;
  stub.records = records;
  stub.calls = [];
}

const puts = () => stub.calls.filter((c) => c.method === 'PUT');
const posts = () => stub.calls.filter((c) => c.method === 'POST');
const deletes = () => stub.calls.filter((c) => c.method === 'DELETE');

test('발행: ingress 규칙 추가 후 CNAME 생성 (proxied, 주석)', async () => {
  reset({ ingress: [{ service: 'http_status:404' }], 'warp-routing': { enabled: false } });
  await publishWith(CTX, { slug: 'todo', port: 4010 }, 'todo.danbi.cat');
  assert.equal(puts().length, 1);
  assert.deepEqual((puts()[0]!.body as { config: Stub['config'] }).config, {
    ingress: [{ hostname: 'todo.danbi.cat', service: 'http://127.0.0.1:4010' }, { service: 'http_status:404' }],
    'warp-routing': { enabled: false },
  });
  assert.equal(posts().length, 1);
  assert.deepEqual(posts()[0]!.body, { type: 'CNAME', name: 'todo.danbi.cat', content: TARGET, proxied: true, comment: 'HROne todo' });
});

test('발행: 이 터널을 가리키는 CNAME 이 이미 있으면 DNS 는 건드리지 않는다', async () => {
  reset({ ingress: [{ service: 'http_status:404' }] }, [{ id: 'r1', type: 'CNAME', name: 'forms.danbi.cat', content: TARGET }]);
  await publishWith(CTX, { slug: 'forms', port: 4000 }, 'forms.danbi.cat');
  assert.equal(puts().length, 1);
  assert.equal(posts().length, 0);
});

test('발행: 다른 DNS 레코드가 있으면 409, ingress 는 건드리지 않는다', async () => {
  reset({ ingress: [{ service: 'http_status:404' }] }, [{ id: 'r1', type: 'A', name: 'x.danbi.cat', content: '1.2.3.4' }]);
  await assert.rejects(publishWith(CTX, { slug: 'x', port: 4000 }, 'x.danbi.cat'), (e: Error & { status?: number }) => {
    assert.equal(e.status, 409);
    assert.equal(e.message, 'x.danbi.cat 에 이미 다른 DNS 레코드가 있습니다 (A 1.2.3.4)');
    return true;
  });
  assert.equal(puts().length, 0);
  assert.equal(posts().length, 0);
});

test('발행: 터널이 config.yml 로 관리되면 409', async () => {
  reset(null);
  await assert.rejects(publishWith(CTX, { slug: 'x', port: 4000 }, 'x.danbi.cat'), (e: Error & { status?: number }) => {
    assert.equal(e.status, 409);
    return true;
  });
  assert.equal(puts().length, 0);
});

test('발행: 영역이 없으면 400, 포트가 없으면 400', async () => {
  reset({ ingress: [] });
  await assert.rejects(publishWith(CTX, { slug: 'x', port: 4000 }, 'x.other.kr'), (e: Error & { status?: number }) => {
    assert.equal(e.status, 400);
    assert.equal(e.message, 'x.other.kr 의 도메인이 이 Cloudflare 계정(토큰 권한)에 없습니다');
    return true;
  });
  await assert.rejects(publishWith(CTX, { slug: 'x', port: null }, 'x.danbi.cat'), (e: Error & { status?: number }) => {
    assert.equal(e.message, '포트가 없는 앱은 공개 주소를 연결할 수 없습니다');
    return true;
  });
});

test('해제: 규칙 제거와 이 터널 CNAME 삭제, 다른 레코드는 남긴다', async () => {
  reset(
    { ingress: [{ hostname: 'todo.danbi.cat', service: 'http://127.0.0.1:4010' }, { service: 'http_status:404' }] },
    [
      { id: 'r1', type: 'CNAME', name: 'todo.danbi.cat', content: TARGET },
      { id: 'r2', type: 'TXT', name: 'todo.danbi.cat', content: 'verify' },
    ],
  );
  await unpublishWith(CTX, 'todo.danbi.cat');
  assert.deepEqual(stub.config, { ingress: [{ service: 'http_status:404' }] });
  assert.deepEqual(deletes().map((c) => c.path), ['/client/v4/zones/z1/dns_records/r1']);
  assert.deepEqual(stub.records.map((r) => r.id), ['r2']);
});

test('해제: 규칙이 다른 포트를 가리키면 onlyIfService 로 건너뛴다', async () => {
  reset({ ingress: [{ hostname: 'todo.danbi.cat', service: 'http://127.0.0.1:9999' }, { service: 'http_status:404' }] }, [
    { id: 'r1', type: 'CNAME', name: 'todo.danbi.cat', content: TARGET },
  ]);
  await unpublishWith(CTX, 'todo.danbi.cat', { onlyIfService: 'http://127.0.0.1:4010' });
  assert.equal(puts().length, 0);
  assert.equal(deletes().length, 0);
});

test('해제: 규칙이 없으면 PUT 을 하지 않는다', async () => {
  reset({ ingress: [{ service: 'http_status:404' }] });
  await unpublishWith(CTX, 'gone.danbi.cat');
  assert.equal(puts().length, 0);
});

test('서비스 비교: localhost 와 127.0.0.1, 끝 슬래시는 같다', () => {
  assert.ok(sameService('http://localhost:4000', 'http://127.0.0.1:4000/'));
  assert.ok(sameService('HTTP://LOCALHOST:4000', 'http://127.0.0.1:4000'));
  assert.ok(!sameService('http://127.0.0.1:4000', 'http://127.0.0.1:4001'));
  assert.equal(localPort('http://localhost:4000/'), 4000);
  assert.equal(localPort('ssh://127.0.0.1:22'), null);
  assert.equal(localPort('http://10.0.0.5:4000'), null);
});

test('경로 규칙은 교체·제거하지 않고 위치도 그대로 둔다', () => {
  const ingress: IngressRule[] = [
    { hostname: 'x.danbi.cat', path: '/api/hooks/*', service: 'http://127.0.0.1:9' },
    { hostname: 'x.danbi.cat', service: 'http://127.0.0.1:4000' },
    { service: 'http_status:404' },
  ];
  assert.deepEqual(upsertIngress(ingress, 'x.danbi.cat', 'http://127.0.0.1:4001'), [
    { hostname: 'x.danbi.cat', path: '/api/hooks/*', service: 'http://127.0.0.1:9' },
    { hostname: 'x.danbi.cat', service: 'http://127.0.0.1:4001' },
    { service: 'http_status:404' },
  ]);
  assert.deepEqual(removeIngress(ingress, 'x.danbi.cat'), [ingress[0], ingress[2]]);
});

test('덮어쓰기 금지: 다른 앱 포트, 패널 포트, ssh 서비스면 409 이고 PUT/POST 가 없다', async () => {
  const used = () => new Map([[4000, '앱 forms'], [7700, 'HROne 패널']]);
  for (const svc of ['http://127.0.0.1:4000', 'http://127.0.0.1:7700', 'ssh://127.0.0.1:22']) {
    reset({ ingress: [{ hostname: 'todo.danbi.cat', service: svc }, { service: 'http_status:404' }] });
    await assert.rejects(publishWith(CTX, { slug: 'todo', port: 4010 }, 'todo.danbi.cat', { usedPorts: used }), (e: Error & { status?: number }) => {
      assert.equal(e.status, 409);
      if (svc === 'http://127.0.0.1:4000') assert.equal(e.message, `todo.danbi.cat 은 이미 ${svc} 에 연결돼 있습니다 (앱 forms)`);
      return true;
    });
    assert.equal(puts().length, 0, svc);
    assert.equal(posts().length, 0, svc);
  }
});

test('덮어쓰기 허용: 이 앱의 예전 포트이거나 아무도 쓰지 않는 로컬 포트', async () => {
  const used = () => new Map([[7700, 'HROne 패널']]);
  reset({ ingress: [{ hostname: 'todo.danbi.cat', service: 'http://127.0.0.1:4000' }, { service: 'http_status:404' }] });
  await publishWith(CTX, { slug: 'todo', port: 4010 }, 'todo.danbi.cat', { previousPort: 4000, usedPorts: used });
  assert.equal(puts().length, 1);
  assert.deepEqual((puts()[0]!.body as { config: Stub['config'] }).config?.ingress?.[0], { hostname: 'todo.danbi.cat', service: 'http://127.0.0.1:4010' });

  reset({ ingress: [{ hostname: 'todo.danbi.cat', service: 'http://127.0.0.1:4555' }, { service: 'http_status:404' }] }, [
    { id: 'r1', type: 'CNAME', name: 'todo.danbi.cat', content: TARGET },
  ]);
  await publishWith(CTX, { slug: 'todo', port: 4010 }, 'todo.danbi.cat', { usedPorts: used });
  assert.equal(puts().length, 1);
});

test('같은 뜻의 규칙이 이미 있으면 PUT 하지 않는다 (localhost 표기 포함)', async () => {
  reset({ ingress: [{ hostname: 'todo.danbi.cat', service: 'http://localhost:4010/' }, { service: 'http_status:404' }] }, [
    { id: 'r1', type: 'CNAME', name: 'todo.danbi.cat', content: TARGET },
  ]);
  await publishWith(CTX, { slug: 'todo', port: 4010 }, 'todo.danbi.cat', { usedPorts: () => new Map() });
  assert.equal(puts().length, 0);
  assert.equal(posts().length, 0);
});

test('appStatusWith: 연결됨 / localhost 도 연결됨 / 포트 다름 / 터널에 없음 / DNS 충돌', async () => {
  const app = { slug: 'todo', port: 4010, publicUrl: 'https://todo.danbi.cat' };
  const cname = { id: 'r1', type: 'CNAME', name: 'todo.danbi.cat', content: TARGET };
  const rules = (service: string) => ({ ingress: [{ hostname: 'todo.danbi.cat', service }, { service: 'http_status:404' }] });

  reset(rules('http://127.0.0.1:4010'), [cname]);
  let st = await appStatusWith(CTX, app);
  assert.equal(st.enabled, true);
  assert.equal(st.ingress, 'ok');
  assert.equal(st.dns, 'ok');
  assert.equal(st.dnsRecord, `CNAME ${TARGET}`);
  assert.equal(st.error, null);

  reset(rules('http://localhost:4010'), [cname]);
  st = await appStatusWith(CTX, app);
  assert.equal(st.ingress, 'ok');

  reset(rules('http://127.0.0.1:4011'), [cname]);
  st = await appStatusWith(CTX, app);
  assert.equal(st.ingress, 'other');
  assert.equal(st.ingressService, 'http://127.0.0.1:4011');

  reset({ ingress: [{ service: 'http_status:404' }] }, [cname]);
  st = await appStatusWith(CTX, app);
  assert.equal(st.ingress, 'missing');
  assert.equal(st.ingressService, null);

  reset(rules('http://127.0.0.1:4010'), [{ id: 'r2', type: 'A', name: 'todo.danbi.cat', content: '1.2.3.4' }]);
  st = await appStatusWith(CTX, app);
  assert.equal(st.ingress, 'ok');
  assert.equal(st.dns, 'conflict');
  assert.equal(st.dnsRecord, 'A 1.2.3.4');

  st = await appStatusWith(null, app);
  assert.equal(st.enabled, false);
  assert.equal(st.hostname, 'todo.danbi.cat');
  assert.equal(st.ingress, null);
});
