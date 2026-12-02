import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebStream } from 'node:stream/web';
import { audit, type Actor } from '../../lib/audit.ts';
import { encryptJSON } from '../../lib/crypto.ts';
import { now, q } from '../../lib/db.ts';
import { bus } from '../../lib/events.ts';
import { run } from '../../lib/exec.ts';
import { errMsg } from '../../lib/log.ts';
import { appDir, PATHS } from '../../lib/paths.ts';
import { settings } from '../../lib/settings.ts';
import type { DbConfig, DbType, MariaLimits, RedisLimits } from '../../lib/types.ts';
import { fmtBytes, HttpError, SLUG_RE } from '../../lib/util.ts';
import { defaultConfig, ensureAppIdentity, getApp, keyPath, listeningPorts, normalizeConfig, normalizeResources, setEnv, terminateApp, usedPorts } from '../apps.ts';
import {
  allocateDbPort,
  DEFAULT_BACKUP,
  dbSecrets,
  getDb,
  initializeNow,
  MARIA_DEFAULTS,
  maria,
  REDIS_DEFAULTS,
  redis,
  terminateDatabase,
} from '../databases/index.ts';
import { requestDeploy } from '../deploy.ts';
import { startJob } from '../jobs.ts';
import { chownR, type Identity } from '../users.ts';
import { bundleKey, decryptFile, parseCode } from './crypto.ts';
import { planImport } from './plan.ts';
import { insertTransfer, updateTransfer } from './store.ts';
import { TRANSFER_FORMAT, type ImportPlan, type LocalState, type ManifestApp, type ManifestDb, type Renames, type TransferManifest, type TransferSummary } from './types.ts';

type Logger = (line: string) => void;

const INSPECT_TIMEOUT_MS = 15_000;
const COMPLETE_TIMEOUT_MS = 15_000;
const APP_PORT_FROM = 3000;
const APP_PORT_TO = 3999;

/** 한 번에 하나의 가져오기만 돈다 */
let importing = false;

// ---------- 주소 · 원격 호출 ----------

/** 코드의 주소, 또는 입력한 주소로 받는 곳을 정한다 */
function resolveSource(code: string, address: unknown) {
  const parsed = parseCode(code);
  const typed = typeof address === 'string' ? address.trim().replace(/\/+$/, '') : '';
  if (!typed) return parsed;
  if (!/^https?:\/\/\S+$/.test(typed)) throw new HttpError(400, '주소는 http:// 또는 https:// 로 시작해야 합니다');
  return { baseUrl: typed, secret: parsed.secret };
}

function connectError(e: unknown) {
  return new HttpError(502, `보내는 서버에 연결하지 못했습니다: ${errMsg(e)}`);
}

/** A 가 보낸 오류 응답을 이 서버의 오류로 바꾼다 (§5 #6) */
async function pullFailure(res: Response): Promise<HttpError> {
  if (res.status === 401) return new HttpError(400, '이전 코드가 틀렸거나 만료되었습니다');
  if (res.status === 404) return new HttpError(502, '보내는 서버의 HROne 이 이 기능을 지원하지 않습니다. 업데이트하세요');
  if (res.status === 403) return new HttpError(502, `보내는 서버가 이 서버의 접속을 막았습니다: ${await res.text()}`);
  return new HttpError(502, `보내는 서버가 오류를 냈습니다 (HTTP ${res.status})`);
}

/** A 의 pull API 를 Bearer 로 부른다. timeoutMs 가 없으면 시간 제한 없음 (번들 내려받기) */
async function pullGet(baseUrl: string, secret: string, p: string, timeoutMs?: number): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${p}`, {
      headers: { authorization: `Bearer ${secret}` },
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (e) {
    throw connectError(e);
  }
  if (!res.ok) throw await pullFailure(res);
  return res;
}

/** A 에게 받기 결과를 알린다 */
async function pullComplete(baseUrl: string, secret: string, body: { ok: boolean; message?: string }) {
  const res = await fetch(`${baseUrl}/api/transfer-pull/complete`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(COMPLETE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

function isSummary(v: unknown): v is TransferSummary {
  const s = v as Partial<TransferSummary> | null;
  return !!s && typeof s === 'object' && typeof s.format === 'number' && Array.isArray(s.dbs) && Array.isArray(s.apps);
}

// ---------- 이 서버의 상태 ----------

/** 이 서버의 앱·DB·포트·디스크·GitHub 토큰 상태 (계획 계산용) */
export async function localState(): Promise<LocalState> {
  fs.mkdirSync(PATHS.tmp, { recursive: true });
  const apps = new Set(q.all<{ slug: string }>('SELECT slug FROM apps').map((r) => r.slug));
  const dbs = new Map(q.all<{ slug: string; type: DbType }>('SELECT slug, type FROM databases').map((r) => [r.slug, r.type] as [string, DbType]));
  const ports = new Set<number>([...usedPorts().keys(), ...(await listeningPorts())]);
  const st = fs.statfsSync(PATHS.tmp);
  return {
    apps,
    dbs,
    usedPorts: ports,
    hasGlobalToken: settings.githubToken() !== '',
    freeBytes: Number(st.bavail) * Number(st.bsize),
  };
}

// ---------- 미리보기 (§5 #6) ----------

export interface InspectInput {
  code: string;
  address?: unknown;
  renames?: Renames;
}

export async function inspect(input: InspectInput): Promise<{ summary: TransferSummary; plan: ImportPlan; baseUrl: string }> {
  const src = resolveSource(input.code, input.address);
  const res = await pullGet(src.baseUrl, src.secret, '/api/transfer-pull/summary', INSPECT_TIMEOUT_MS);
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    throw connectError(e);
  }
  if (!isSummary(body)) throw new HttpError(502, '보내는 서버의 응답 형식이 맞지 않습니다');
  const plan = planImport(body, await localState(), input.renames ?? {});
  return { summary: body, plan, baseUrl: src.baseUrl };
}

// ---------- 검증 · 설정 (순수 함수) ----------

const sortedKey = (xs: string[]) => [...xs].sort().join('|');

/** 받은 manifest.json 이 요약과 맞고, 파일 경로가 정해진 자리인지 본다. 맞지 않으면 throw */
export function validateManifest(manifest: unknown, summary: TransferSummary): void {
  const m = manifest as Partial<TransferManifest> | null;
  if (!m || typeof m !== 'object') throw new Error('번들의 manifest.json 을 읽을 수 없습니다');
  if (m.format !== TRANSFER_FORMAT) throw new Error('번들 형식이 맞지 않습니다. 양쪽을 최신으로 업데이트하세요');
  if (!Array.isArray(m.dbs) || !Array.isArray(m.apps)) throw new Error('번들 목록(manifest)이 맞지 않습니다');
  if (sortedKey(m.dbs.map((d) => d.slug)) !== sortedKey(summary.dbs.map((d) => d.slug))) {
    throw new Error('번들의 DB 목록이 요약과 다릅니다');
  }
  if (sortedKey(m.apps.map((a) => a.slug)) !== sortedKey(summary.apps.map((a) => a.slug))) {
    throw new Error('번들의 앱 목록이 요약과 다릅니다');
  }
  for (const d of m.dbs) {
    if (!SLUG_RE.test(d.slug)) throw new Error(`번들의 DB ID 가 잘못됐습니다: ${d.slug}`);
    const want = d.type === 'mariadb' ? `dbs/${d.slug}.sql.gz` : d.type === 'redis' ? `dbs/${d.slug}.rdb.gz` : null;
    if (!want || d.dump !== want || d.dump.includes('..')) throw new Error(`DB ${d.slug}: 덤프 파일 경로가 맞지 않습니다`);
  }
  for (const a of m.apps) {
    if (!SLUG_RE.test(a.slug)) throw new Error(`번들의 앱 ID 가 잘못됐습니다: ${a.slug}`);
    if (a.archive !== `apps/${a.slug}.tar.gz`) throw new Error(`앱 ${a.slug}: 압축 파일 경로가 맞지 않습니다`);
  }
}

/** 보내는 쪽 DB 설정 → 이 서버의 설정. 한도는 원본을 쓰고 빠진 키만 기본값으로 채운다 */
export function importDbConfig(src: DbConfig, type: DbType, port: number, bind: string): DbConfig {
  const defaults = type === 'mariadb' ? MARIA_DEFAULTS : REDIS_DEFAULTS;
  return {
    ...src,
    port,
    bind,
    autostart: src.autostart ?? true,
    resources: normalizeResources(src.resources),
    limits: { ...defaults, ...src.limits } as MariaLimits | RedisLimits,
    backup: { ...DEFAULT_BACKUP, ...src.backup },
  };
}

// ---------- 내려받기 · 풀기 ----------

async function download(baseUrl: string, secret: string, file: string, lg: Logger) {
  const res = await pullGet(baseUrl, secret, '/api/transfer-pull/bundle');
  const total = Number(res.headers.get('content-length'));
  if (!res.body || !Number.isFinite(total) || total <= 0) throw new Error('보내는 서버가 번들 크기를 알려주지 않았습니다');
  let got = 0;
  let lastPct = 0;
  let lastAt = Date.now();
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      got += chunk.length;
      const pct = Math.floor((got * 100) / total);
      const t = Date.now();
      // 10 % 올랐거나, 15 초 지나고 조금이라도 올랐을 때만 기록
      if (pct >= lastPct + 10 || (t - lastAt >= 15_000 && pct > lastPct)) {
        lastPct = pct;
        lastAt = t;
        lg(`받는 중 ${pct}% (${fmtBytes(got)} / ${fmtBytes(total)})`);
      }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as unknown as WebStream), counter, fs.createWriteStream(file, { mode: 0o600 }));
  const size = fs.statSync(file).size;
  if (size !== total) throw new Error(`받은 번들 크기가 맞지 않습니다 (받음 ${size}, 보냄 ${total})`);
}

async function freeAppPort(taken: ReadonlySet<number>) {
  const used = usedPorts();
  const listening = await listeningPorts();
  for (let p = APP_PORT_FROM; p <= APP_PORT_TO; p++) if (!used.has(p) && !listening.has(p) && !taken.has(p)) return p;
  throw new HttpError(409, '사용 가능한 포트가 없습니다');
}

function writeDeployKey(slug: string, key: { private: string; public: string }, id: Identity) {
  const kp = keyPath(slug);
  fs.writeFileSync(kp, key.private, { mode: 0o600 });
  fs.chmodSync(kp, 0o600);
  fs.writeFileSync(kp + '.pub', key.public, { mode: 0o644 });
  fs.chmodSync(kp + '.pub', 0o644);
  fs.chownSync(kp, id.uid, id.gid);
  fs.chownSync(kp + '.pub', id.uid, id.gid);
}

function readManifest(dir: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new Error('번들의 manifest.json 을 읽을 수 없습니다');
  }
}

// ---------- 가져오기 작업 (§7) ----------

interface ImportJob {
  id: number;
  baseUrl: string;
  secret: string;
  summary: TransferSummary;
  renames: Renames;
  start: boolean;
  actor: Actor;
}

interface Done {
  apps: { from: string; to: string; port: number | null }[];
  dbs: { from: string; to: string; port: number }[];
}

async function runImport(job: ImportJob, lg: Logger): Promise<{ transferId: number }> {
  const { id, baseUrl, secret, summary, renames, start, actor } = job;
  const tmp = fs.mkdtempSync(path.join(PATHS.tmp, 'imp-'));
  const created = { apps: [] as string[], dbs: [] as string[] };
  const done: Done = { apps: [], dbs: [] };
  const warnings: string[] = [];
  const deployIds: number[] = [];
  try {
    const x = path.join(tmp, 'x');
    fs.mkdirSync(x);

    const hrx = path.join(tmp, 'bundle.hrx');
    await download(baseUrl, secret, hrx, lg);

    const tar = path.join(tmp, 'bundle.tar');
    lg('번들을 풀고 확인하는 중...');
    await decryptFile(hrx, bundleKey(secret), tar);
    fs.rmSync(hrx, { force: true });
    await run('tar', ['-xf', tar, '-C', x, '--no-same-owner']);
    fs.rmSync(tar, { force: true });

    const manifest = readManifest(x) as TransferManifest;
    validateManifest(manifest, summary);

    // 지금 상태 기준으로 다시 계획 (기다리는 사이 바뀌었을 수 있다)
    const plan = planImport(summary, await localState(), renames);
    if (plan.errors.length) throw new Error(plan.errors.join(' / '));
    warnings.push(...plan.warnings);

    // 이번 작업이 정한 포트는 다른 항목이 새로 잡지 못하게 막아 둔다
    const taken = new Set<number>(plan.items.map((i) => i.port).filter((p): p is number => p !== null));

    // 1) DB 전부
    for (const item of plan.items.filter((i) => i.kind === 'db')) {
      const m = manifest.dbs.find((d: ManifestDb) => d.slug === item.from)!;
      const port = item.port ?? (await allocateDbPort(m.type, taken));
      taken.add(port);
      const config = importDbConfig(m.config, m.type, port, item.bind ?? 'local');
      const t = now();
      q.run(
        `INSERT INTO databases (slug, name, type, config, secrets_enc, desired_state, initialized, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'running', 0, ?, ?)`,
        item.to,
        (m.name || item.to).slice(0, 80),
        m.type,
        JSON.stringify(config),
        encryptJSON(m.secrets),
        t,
        t,
      );
      created.dbs.push(item.to);
      done.dbs.push({ from: item.from, to: item.to, port });
      lg(`DB ${item.to} 만드는 중 (포트 ${port})`);
      await initializeNow(item.to, lg);
      const file = path.join(x, m.dump);
      const db = getDb(item.to);
      if (m.type === 'mariadb') await maria.restore(db, file, lg);
      else await redis.restore(db, dbSecrets(item.to), file, lg);
      lg(`DB ${item.to} 데이터 복원 완료`);
    }

    // 2) 앱 전부 (행, 설정, 파일, 키)
    for (const item of plan.items.filter((i) => i.kind === 'app')) {
      const m = manifest.apps.find((a: ManifestApp) => a.slug === item.from)!;
      const cfg = normalizeConfig(m.config, defaultConfig());
      const port = item.port ?? (await freeAppPort(taken));
      taken.add(port);
      cfg.port = port;
      cfg.autostart = start ? cfg.autostart : false;
      const t = now();
      q.run(
        `INSERT INTO apps (slug, name, config, env_enc, secrets_enc, desired_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        item.to,
        (m.name || item.to).slice(0, 80),
        JSON.stringify(cfg),
        encryptJSON([]),
        encryptJSON(m.secrets),
        start ? 'running' : 'stopped',
        t,
        t,
      );
      created.apps.push(item.to);
      done.apps.push({ from: item.from, to: item.to, port });
      lg(`앱 ${item.to} 만드는 중 (포트 ${port})`);
      setEnv(item.to, m.env);
      const id2 = await ensureAppIdentity(getApp(item.to));
      const dir = appDir(item.to);
      fs.mkdirSync(dir, { recursive: true });
      await run('tar', ['-xzf', path.join(x, m.archive), '-C', dir, '--no-same-owner']);
      await chownR(dir, id2);
      if (m.deployKey) writeDeployKey(item.to, m.deployKey, id2);
      lg(`앱 ${item.to} 파일 복원 완료`);
    }

    // 3) 연결 (앱·DB 가 다 있은 뒤)
    for (const l of plan.links) {
      if (l.via === 'missing') continue;
      q.run('INSERT OR REPLACE INTO app_links (app_id, database_id, prefix) VALUES (?, ?, ?)', getApp(l.app).id, getDb(l.db).id, l.prefix);
    }

    // 4) 첫 배포는 모든 항목이 생긴 뒤에 건다 (실패해도 앱을 지우지 않도록)
    for (const m of manifest.apps) {
      if (!m.deployedSha) continue;
      const to = plan.items.find((i) => i.kind === 'app' && i.from === m.slug)!.to;
      try {
        deployIds.push(await requestDeploy(to, { trigger: 'initial', sha: m.deployedSha, actor }));
        lg(`앱 ${to} 첫 배포를 요청했습니다`);
      } catch (e) {
        warnings.push(`앱 ${to}: 배포를 시작하지 못했습니다 (${errMsg(e)}). 앱 화면에서 배포하세요`);
      }
    }

    bus.publish('apps', {});
    bus.publish('databases', {});
    try {
      await pullComplete(baseUrl, secret, { ok: true });
    } catch (e) {
      warnings.push(`보내는 서버에 완료를 알리지 못했습니다: ${errMsg(e)}`);
    }
    const result = { apps: done.apps, dbs: done.dbs, warnings, deployIds };
    updateTransfer(id, { status: 'done', result: JSON.stringify(result), finished_at: now() });
    audit(actor, 'transfer.import', baseUrl, { id, apps: done.apps, dbs: done.dbs });
    for (const d of done.dbs) lg(`완료: DB ${d.to} (포트 ${d.port})`);
    for (const a of done.apps) lg(`완료: 앱 ${a.to} (포트 ${a.port ?? '없음'})`);
    for (const w of warnings) lg(`주의: ${w}`);
    lg('가져오기가 끝났습니다');
    return { transferId: id };
  } catch (e) {
    const msg = errMsg(e);
    lg('되돌리는 중...');
    // 앱을 먼저 (배포가 걸린 앱은 아직 없다), 그다음 DB
    for (const slug of [...created.apps].reverse()) {
      try {
        await terminateApp(slug, { backup: false }, actor, async () => null);
        lg(`앱 ${slug} 지움`);
      } catch (x) {
        lg(`앱 ${slug} 지우지 못함: ${errMsg(x)}`);
      }
    }
    for (const slug of [...created.dbs].reverse()) {
      try {
        await terminateDatabase(slug, actor, null);
        lg(`DB ${slug} 지움`);
      } catch (x) {
        lg(`DB ${slug} 지우지 못함: ${errMsg(x)}`);
      }
    }
    updateTransfer(id, { status: 'failed', error: msg, finished_at: now() });
    try {
      await pullComplete(baseUrl, secret, { ok: false, message: msg });
    } catch {
      // 보내는 서버에 못 알려도 가져오기 실패는 그대로 둔다
    }
    throw e;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    importing = false;
  }
}

// ---------- 시작 (§5 #7) ----------

export interface StartImportInput extends InspectInput {
  start: boolean;
}

export async function startImport(input: StartImportInput, actor: Actor): Promise<{ id: number; jobId: number }> {
  if (importing) throw new HttpError(409, '이미 가져오기가 진행 중입니다');
  importing = true;
  let started = false;
  try {
    const renames = input.renames ?? {};
    const { summary, plan, baseUrl } = await inspect({ code: input.code, address: input.address, renames });
    if (plan.errors.length) throw new HttpError(409, plan.errors.join(' / '));
    const { secret } = resolveSource(input.code, input.address);
    const id = insertTransfer({
      direction: 'in',
      status: 'running',
      mode: summary.mode,
      peer: baseUrl,
      summary: JSON.stringify(summary),
      created_by: actor.username,
    });
    const job = startJob('transfer-import', '#' + id, '가져오기', (lg) =>
      runImport({ id, baseUrl, secret, summary, renames, start: input.start, actor }, lg),
    );
    started = true;
    return { id, jobId: job.id };
  } finally {
    if (!started) importing = false;
  }
}
