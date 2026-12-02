import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit, type Actor } from '../../lib/audit.ts';
import { encrypt } from '../../lib/crypto.ts';
import { now, q } from '../../lib/db.ts';
import { bus } from '../../lib/events.ts';
import { run, tryRun } from '../../lib/exec.ts';
import { errMsg } from '../../lib/log.ts';
import { appDir, PATHS, ROOT } from '../../lib/paths.ts';
import type { DbType, DesiredState } from '../../lib/types.ts';
import { fmtBytes, HttpError } from '../../lib/util.ts';
import { getAppById, getApp, getEnv, getSecrets, keyPath, lifecycle, setAutostart } from '../apps.ts';
import { dbLifecycle, dbLock, dbSecrets, getDb, getDbById, maria, redis, unitOf, updateDatabase } from '../databases/index.ts';
import { linksForApp, linksForDb } from '../databases/links.ts';
import { isAppBusy } from '../deploy.ts';
import { startJob } from '../jobs.ts';
import { authHash, bundleKey, encryptToFile, makeCode, newSecret } from './crypto.ts';
import { insertTransfer, getTransfer, transfersDir, updateTransfer } from './store.ts';
import {
  TRANSFER_FORMAT,
  TRANSFER_TTL_MS,
  type ManifestApp,
  type ManifestDb,
  type SummaryApp,
  type SummaryDb,
  type TransferManifest,
  type TransferMode,
  type TransferSummary,
} from './types.ts';

// ---------- 미리보기 (순수 함수) ----------

export interface PreviewApp {
  slug: string;
  /** 연결된 DB slug */
  dbs: string[];
  /** auth 가 token 인데 앱 토큰이 비어 있음 (전역 토큰을 쓴다) */
  tokenMissing: boolean;
}
export interface PreviewInput {
  apps: PreviewApp[];
  /** 고른 DB slug */
  dbs: string[];
  /** DB slug → 그 DB 를 쓰는 모든 앱 slug */
  dbUsers: Record<string, string[]>;
}

/** 옮길 목록에서 추천 DB 와 경고 문장을 만든다 */
export function previewRules(input: PreviewInput): { suggestDbs: string[]; warnings: string[] } {
  const selApps = new Set(input.apps.map((a) => a.slug));
  const selDbs = new Set(input.dbs);
  const suggestDbs: string[] = [];
  for (const a of input.apps) {
    for (const d of a.dbs) if (!selDbs.has(d) && !suggestDbs.includes(d)) suggestDbs.push(d);
  }
  const warnings: string[] = [];
  for (const d of input.dbs) {
    for (const app of input.dbUsers[d] ?? []) {
      if (!selApps.has(app)) {
        warnings.push(`DB ${d} 는 함께 옮기지 않는 앱 ${app} 도 쓰고 있어, 옮기기 모드에서도 원본 DB 는 켜 둡니다`);
      }
    }
  }
  for (const a of input.apps) {
    if (a.tokenMissing) warnings.push(`앱 ${a.slug} 는 이 서버의 전역 GitHub 토큰을 씁니다. 받는 서버에도 토큰이 있어야 합니다`);
  }
  return { suggestDbs, warnings };
}

// ---------- 요약 (순수 함수, 비밀 없음) ----------

/** 매니페스트에서 비밀이 없는 요약을 만든다. typeOf = 연결된 DB slug → 종류 */
export function buildSummary(m: TransferManifest, bundleSize: number, typeOf: Record<string, DbType>): TransferSummary {
  const dbs: SummaryDb[] = m.dbs.map((d) => ({
    slug: d.slug,
    name: d.name,
    type: d.type,
    port: d.config.port,
    bind: d.config.bind,
    size: d.size,
  }));
  const apps: SummaryApp[] = m.apps.map((a) => ({
    slug: a.slug,
    name: a.name,
    runtime: a.config.runtime,
    repoUrl: a.config.repoUrl,
    branch: a.config.branch,
    port: a.config.port,
    publicUrl: a.config.publicUrl,
    auth: a.config.auth,
    usesGlobalToken: a.config.auth === 'token' && a.secrets.gitToken === '',
    links: a.links.flatMap((l) => (typeOf[l.db] ? [{ db: l.db, prefix: l.prefix, dbType: typeOf[l.db]! }] : [])),
    size: a.size,
  }));
  return {
    format: TRANSFER_FORMAT,
    createdAt: m.createdAt,
    source: { ...m.source },
    mode: m.mode,
    bundleSize,
    dbs,
    apps,
  };
}

// ---------- 미리보기 (DB 조회) ----------

function linkedDbSlugs(appId: number): string[] {
  return linksForApp(appId).flatMap((l) => {
    const d = getDbById(l.database_id);
    return d ? [d.slug] : [];
  });
}

export function exportPreview(appSlugs: string[], dbSlugs: string[]) {
  const apps = appSlugs.map((s) => getApp(s));
  const dbs = [...new Set(dbSlugs)].map((s) => getDb(s));
  const dbUsers: Record<string, string[]> = {};
  for (const d of dbs) {
    dbUsers[d.slug] = linksForDb(d.id).flatMap((l) => {
      const a = getAppById(l.app_id);
      return a ? [a.slug] : [];
    });
  }
  return previewRules({
    apps: apps.map((a) => ({
      slug: a.slug,
      dbs: linkedDbSlugs(a.id),
      tokenMissing: a.config.auth === 'token' && !getSecrets(a.slug).gitToken,
    })),
    dbs: dbs.map((d) => d.slug),
    dbUsers,
  });
}

// ---------- 보내기 시작 ----------

export interface ExportOpts {
  apps: string[];
  dbs: string[];
  mode: string;
  /** 받는 서버가 쓸 주소 (코드에 들어간다) */
  baseUrl: string;
}

interface SourceState {
  apps?: Record<string, { desired: DesiredState; autostart: boolean }>;
  dbs?: Record<string, { desired: DesiredState; autostart: boolean }>;
}

let panelVersionCache: string | null = null;
function panelVersion(): string {
  if (!panelVersionCache) {
    panelVersionCache = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
  }
  return panelVersionCache;
}

export async function startExport(opts: ExportOpts, actor: Actor): Promise<{ id: number; jobId: number }> {
  const apps = [...new Set(opts.apps)];
  const dbs = [...new Set(opts.dbs)];
  if (!apps.length && !dbs.length) throw new HttpError(400, '옮길 앱이나 DB 를 하나 이상 고르세요');
  if (opts.mode !== 'move' && opts.mode !== 'copy') throw new HttpError(400, 'mode 는 move 또는 copy');
  const appRows = apps.map((s) => getApp(s));
  const dbRows = dbs.map((s) => getDb(s));
  for (const d of dbRows) {
    if (!d.initialized) throw new HttpError(409, `DB ${d.slug} 가 아직 준비되지 않았습니다`);
  }
  for (const d of dbRows) {
    const active = (await tryRun('systemctl', ['is-active', unitOf(d.slug)])).stdout.trim() === 'active';
    if (!active) throw new HttpError(409, `DB ${d.slug} 가 꺼져 있어 데이터를 꺼낼 수 없습니다. 먼저 시작하세요`);
  }
  for (const a of appRows) {
    if (isAppBusy(a.id)) throw new HttpError(409, `앱 ${a.slug} 배포가 진행 중입니다. 끝난 뒤 다시 시도하세요`);
  }
  // 아래 두 줄은 await 없이 이어 간다: 확인과 기록 만들기 사이에 다른 요청이 끼지 않게
  if (q.get(`SELECT id FROM transfers WHERE direction = 'out' AND status = 'building' LIMIT 1`)) {
    throw new HttpError(409, '이미 보내기를 준비하고 있습니다');
  }
  const mode = opts.mode as TransferMode;
  const id = insertTransfer({ direction: 'out', status: 'building', mode, created_by: actor.username });
  const job = startJob('transfer-export', '#' + id, '보내기 준비', (say) =>
    runExport(id, { apps, dbs, mode, baseUrl: opts.baseUrl }, actor, say),
  );
  return { id, jobId: job.id };
}

/** 번들 만들기 = tar 로 묶고 바로 암호화한다. tar 가 실패하면 에러 */
async function buildBundle(staging: string, file: string, key: Buffer): Promise<number> {
  const child = spawn('tar', ['-cf', '-', '-C', staging, 'manifest.json', 'dbs', 'apps'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => {
    if (stderr.length < 4000) stderr += c.toString('utf8');
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`번들 묶기 실패 (tar ${code}): ${stderr.trim().slice(0, 500)}`));
    });
  });
  const [size] = await Promise.all([encryptToFile(child.stdout, file, key), exited]);
  return size;
}

/** 원본 복구: DB 를 먼저, 그다음 앱 (앱이 DB 를 써야 하므로). 실패한 항목은 failed 에 모은다 */
async function restoreSource(state: SourceState, actor: Actor): Promise<{ started: string[]; failed: string[] }> {
  const started: string[] = [];
  const failed: string[] = [];
  for (const [slug, s] of Object.entries(state.dbs ?? {})) {
    if (!q.get(`SELECT 1 AS x FROM databases WHERE slug = ?`, slug)) continue;
    try {
      if (s.autostart) await updateDatabase(slug, { autostart: true }, actor);
      if (s.desired === 'running') {
        await dbLifecycle(slug, 'start', actor);
        started.push(slug);
      }
    } catch (e) {
      failed.push(`${slug}: ${errMsg(e)}`);
    }
  }
  for (const [slug, s] of Object.entries(state.apps ?? {})) {
    if (!q.get(`SELECT 1 AS x FROM apps WHERE slug = ?`, slug)) continue;
    try {
      if (s.autostart) await setAutostart(slug, true, actor);
      if (s.desired === 'running') {
        await lifecycle(slug, 'start', actor);
        started.push(slug);
      }
    } catch (e) {
      failed.push(`${slug}: ${errMsg(e)}`);
    }
  }
  return { started, failed };
}

function parseState(row: { source_state: string }): SourceState {
  try {
    return JSON.parse(row.source_state) as SourceState;
  } catch {
    return {};
  }
}

async function runExport(
  id: number,
  o: { apps: string[]; dbs: string[]; mode: TransferMode; baseUrl: string },
  actor: Actor,
  say: (line: string) => void,
): Promise<{ transferId: number }> {
  const secret = newSecret();
  const move = o.mode === 'move';
  fs.mkdirSync(PATHS.tmp, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(PATHS.tmp, 'xfer-'));
  const file = path.join(transfersDir(), `${id}.hrx`);
  try {
    // 멈추기 전에 원래 상태를 저장한다 (원본 다시 시작에 쓴다)
    const appSnap = o.apps.map((s) => getApp(s));
    const dbSnap = o.dbs.map((s) => getDb(s));
    if (move) {
      const state: SourceState = {
        apps: Object.fromEntries(appSnap.map((a) => [a.slug, { desired: a.desired_state, autostart: a.config.autostart }])),
        dbs: Object.fromEntries(dbSnap.map((d) => [d.slug, { desired: d.desired_state, autostart: d.config.autostart }])),
      };
      updateTransfer(id, { source_state: JSON.stringify(state) });
    }

    // 1. 옮기기: 앱을 멈추고 자동 시작을 끈다
    if (move) {
      for (const a of appSnap) {
        if (a.desired_state === 'running') {
          say(`앱 ${a.slug} 정지`);
          await lifecycle(a.slug, 'stop', actor);
        }
        if (a.config.autostart) await setAutostart(a.slug, false, actor);
      }
    }

    // 2. 준비 폴더
    fs.mkdirSync(path.join(staging, 'dbs'), { recursive: true });
    fs.mkdirSync(path.join(staging, 'apps'), { recursive: true });

    // 3. DB 덤프
    const manifestDbs: ManifestDb[] = [];
    for (const d0 of dbSnap) {
      await dbLock.run(d0.slug, async () => {
        const d = getDb(d0.slug);
        const dump = d.type === 'mariadb' ? `dbs/${d.slug}.sql.gz` : `dbs/${d.slug}.rdb.gz`;
        const out = path.join(staging, dump);
        say(`DB ${d.slug} 덤프 중...`);
        if (d.type === 'mariadb') await maria.backup(d, out);
        else await redis.backup(d, dbSecrets(d.slug), out);
        const size = fs.statSync(out).size;
        say(`DB ${d.slug} 덤프 완료 (${fmtBytes(size)})`);
        manifestDbs.push({ slug: d.slug, name: d.name, type: d.type, config: d.config, secrets: dbSecrets(d.slug), dump, size });
      });
    }

    // 4. 앱 폴더 묶기 (+ 배포 키)
    const manifestApps: ManifestApp[] = [];
    for (const a of appSnap) {
      const archive = `apps/${a.slug}.tar.gz`;
      const out = path.join(staging, archive);
      say(`앱 ${a.slug} 폴더 묶는 중...`);
      const dir = appDir(a.slug);
      if (fs.existsSync(dir)) {
        // 복사 모드에선 앱이 돌고 있어 묶는 사이 파일이 바뀔 수 있다. tar 는 그때 1 로 끝나므로 1 까지는 성공으로 본다
        const r = await run(
          'tar',
          ['-czf', out, '--warning=no-file-changed', '--ignore-failed-read', '--exclude=node_modules', '--exclude=.venv', '--exclude=__pycache__', '-C', dir, '.'],
          { allowFail: true, timeoutMs: 3 * 3600_000 },
        );
        if (r.code > 1) throw new Error(`앱 ${a.slug} 폴더를 묶지 못했습니다 (tar ${r.code}): ${r.stderr.trim().slice(0, 500)}`);
        if (r.code === 1) say(`앱 ${a.slug}: 묶는 사이 바뀐 파일이 있습니다. 데이터가 꼭 맞아야 하면 옮기기 모드를 쓰세요`);
      } else {
        await run('tar', ['-czf', out, '-T', '/dev/null']);
      }
      const kp = keyPath(a.slug);
      const deployKey =
        fs.existsSync(kp) && fs.existsSync(kp + '.pub')
          ? { private: fs.readFileSync(kp, 'utf8'), public: fs.readFileSync(kp + '.pub', 'utf8') }
          : null;
      manifestApps.push({
        slug: a.slug,
        name: a.name,
        config: a.config,
        env: getEnv(a.slug),
        secrets: getSecrets(a.slug),
        deployedSha: a.deployed_sha,
        desiredState: a.desired_state,
        links: linksForApp(a.id).flatMap((l) => {
          const d = getDbById(l.database_id);
          return d ? [{ db: d.slug, prefix: l.prefix }] : [];
        }),
        deployKey,
        archive,
        size: fs.statSync(out).size,
      });
    }

    // 5. 매니페스트
    const manifest: TransferManifest = {
      format: TRANSFER_FORMAT,
      createdAt: now(),
      source: { hostname: os.hostname(), version: panelVersion() },
      mode: o.mode,
      dbs: manifestDbs,
      apps: manifestApps,
    };
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });

    // 6. 묶어서 암호화
    say('암호화 중...');
    const size = await buildBundle(staging, file, bundleKey(secret));

    // 7. 옮기기: 모든 연결 앱이 함께 옮겨지는 DB 만 끈다
    if (move) {
      const selected = new Set(appSnap.map((a) => a.id));
      for (const d of dbSnap) {
        const usedByOther = linksForDb(d.id).some((l) => !selected.has(l.app_id));
        if (usedByOther) {
          say(`DB ${d.slug}: 함께 옮기지 않는 앱이 쓰고 있어 켜 둡니다`);
          continue;
        }
        say(`DB ${d.slug} 정지`);
        await dbLifecycle(d.slug, 'stop', actor);
        await updateDatabase(d.slug, { autostart: false }, actor);
      }
    }

    // 8. 준비 완료: 요약 저장, 코드는 암호화해서 저장
    const typeOf: Record<string, DbType> = {};
    for (const a of appSnap) {
      for (const l of linksForApp(a.id)) {
        const d = getDbById(l.database_id);
        if (d) typeOf[d.slug] = d.type;
      }
    }
    const summary = buildSummary(manifest, size, typeOf);
    updateTransfer(id, {
      status: 'ready',
      file,
      size,
      summary: JSON.stringify(summary),
      auth_hash: authHash(secret),
      code_enc: encrypt(makeCode(o.baseUrl, secret)),
      expires_at: now() + TRANSFER_TTL_MS,
    });
    audit(actor, 'transfer.export', String(id), { mode: o.mode, apps: o.apps, dbs: o.dbs, size });
    say(`준비 완료 (${fmtBytes(size)}). 이전 코드는 24시간 동안 쓸 수 있습니다`);
    return { transferId: id };
  } catch (e) {
    const msg = errMsg(e);
    fs.rmSync(file, { force: true });
    if (move) {
      try {
        const st = parseState(q.get<{ source_state: string }>('SELECT source_state FROM transfers WHERE id = ?', id) ?? { source_state: '{}' });
        const { started, failed } = await restoreSource(st, actor);
        say(`원본 다시 시작: ${started.join(', ') || '없음'}${failed.length ? ` (실패: ${failed.join(' / ')})` : ''}`);
        // 자동으로 되돌렸으니 같은 기록을 또 되돌리지 않게 비운다
        if (!failed.length) updateTransfer(id, { source_state: '{}' });
      } catch (re) {
        say(`원본 다시 시작 실패: ${errMsg(re)}`);
      }
    }
    updateTransfer(id, { status: 'failed', error: msg, finished_at: now() });
    throw e;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// ---------- 원본 다시 시작 / 삭제 ----------

export async function restartSource(id: number, actor: Actor): Promise<string[]> {
  const row = getTransfer(id);
  if (row.direction !== 'out' || row.mode !== 'move') throw new HttpError(400, '옮기기 모드로 보낸 기록이 아닙니다');
  if (row.status === 'building') throw new HttpError(409, '보내기 준비가 끝난 뒤 다시 시도하세요');
  const { started, failed } = await restoreSource(parseState(row), actor);
  if (failed.length) throw new HttpError(500, `일부를 다시 시작하지 못했습니다: ${failed.join(' / ')}`);
  updateTransfer(id, { source_state: '{}' });
  audit(actor, 'transfer.restart-source', String(id), { started });
  return started;
}

export function deleteTransfer(id: number, actor: Actor) {
  const row = getTransfer(id);
  if (row.status === 'building' || row.status === 'running') throw new HttpError(409, '진행 중에는 지울 수 없습니다');
  if (row.direction === 'out' && row.file) fs.rmSync(row.file, { force: true });
  q.run('DELETE FROM transfers WHERE id = ?', id);
  audit(actor, 'transfer.delete', String(id));
  bus.publish('transfers', { id, deleted: true });
}
