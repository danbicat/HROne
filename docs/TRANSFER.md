# Transfer: move apps and databases between HROne instances

Sender **A** packs selected apps + MariaDB/Redis instances (data, env, secrets, config, links)
into one encrypted bundle and shows a one-time **transfer code**. Receiver **B** pastes the code,
previews what will be created, and pulls the bundle directly from A over the network (Tailscale).
No file is moved by hand. Bundle and code expire after 24 hours.

Modes chosen on A:
- `move` (옮기기, default): A stops the selected apps (and turns their autostart off) **before**
  dumping, so the data is consistent and the service never runs twice. After the bundle is built,
  A also stops selected DBs whose every linked app is in the selection. A can undo this with
  "원본 다시 시작".
- `copy` (복사): A changes nothing.

Not transferred: deploy/backup history, panel users and settings, the panel's global GitHub token,
`appdata/<slug>/venv` and `home`, `node_modules`, `.venv`, `__pycache__` (rebuilt by the deploy).

---

## 1. Code, key and bundle format (`server/services/transfer/crypto.ts`)

- `secret` = `randomToken(32)` (base64url, 43 chars). Never stored in plain text on A.
- Code string: `HRX1.` + base64url(utf8(`${baseUrl}|${secret}`)), e.g. `HRX1.aHR0cDovLzEwMC4...`.
  `baseUrl` has no trailing slash. On A it is `settings.panel().baseUrl` when non-empty, else
  `${req.protocol}://${req.headers.host}` of the request that created the export.
- `parseCode(text)` trims whitespace, requires the `HRX1.` prefix, splits at the **last** `|`;
  baseUrl must start with `http://` or `https://`; secret must match `/^[A-Za-z0-9_-]{43}$/`.
  Otherwise `HttpError(400, '이전 코드 형식이 아닙니다')`.
- `authHash(secret)` = sha256 hex of `'hrone-transfer-auth:' + secret` (stored on A, used to find the row).
- `bundleKey(secret)` = sha256 **digest Buffer** (32 bytes) of `'hrone-transfer-key:' + secret`.
- A stores `encrypt(code)` (lib/crypto.ts, panel secret key) in `code_enc` so the UI can show the code again.

Bundle file (`.hrx`):

| bytes | content |
|---|---|
| 0..7 | ASCII `HRONEX01` |
| 8..19 | IV, 12 random bytes |
| 20..size-17 | AES-256-GCM ciphertext of an **uncompressed POSIX tar** |
| last 16 | GCM auth tag |

- `encryptToFile(src: Readable, file: string, key: Buffer): Promise<number>` writes header + IV,
  pipes `src` through the cipher, appends the tag, chmod 0600, returns the file size.
- `decryptFile(file: string, key: Buffer, outFile: string): Promise<void>` checks the magic, reads
  IV and tag, `setAuthTag` before streaming, pipes the ciphertext range to `outFile` (0600). Bad
  magic, short file or tag failure → delete `outFile` and throw
  `Error('이전 코드가 맞지 않거나 파일이 손상되었습니다')`.

Plain tar content (paths relative to the tar root, no leading `./`):

```
manifest.json
dbs/<slug>.sql.gz      MariaDB: maria.backup() output (dump + users/grants)
dbs/<slug>.rdb.gz      Redis:   redis.backup() output
apps/<slug>.tar.gz     tar -czf of the app folder CONTENTS (-C appDir(slug) .), incl. .git,
                       excluding node_modules, .venv, __pycache__ (any depth)
```

## 2. Types (`server/services/transfer/types.ts`)

```ts
export const TRANSFER_FORMAT = 1;
export const TRANSFER_TTL_MS = 24 * 3600_000;
export type TransferMode = 'move' | 'copy';
export type TransferDirection = 'out' | 'in';
export type OutStatus = 'building' | 'ready' | 'sent' | 'completed' | 'failed' | 'expired';
export type InStatus = 'running' | 'done' | 'failed';

export interface ManifestDb {
  slug: string; name: string; type: DbType;
  config: DbConfig; secrets: DbSecrets;
  dump: string;              // 'dbs/<slug>.sql.gz' | 'dbs/<slug>.rdb.gz'
  size: number;              // dump bytes
}
export interface ManifestApp {
  slug: string; name: string;
  config: AppConfig; env: EnvVar[]; secrets: AppSecrets;
  deployedSha: string | null; desiredState: DesiredState;
  links: { db: string; prefix: string }[];          // db = source DB slug
  deployKey: { private: string; public: string } | null;
  archive: string;           // 'apps/<slug>.tar.gz'
  size: number;              // archive bytes
}
export interface TransferManifest {
  format: 1; createdAt: number;
  source: { hostname: string; version: string };    // os.hostname(), package.json version
  mode: TransferMode;
  dbs: ManifestDb[]; apps: ManifestApp[];
}

// Non-secret view. Stored on A (transfers.summary) and served to B before download.
export interface SummaryDb { slug: string; name: string; type: DbType; port: number; bind: string; size: number }
export interface SummaryApp {
  slug: string; name: string; runtime: Runtime; repoUrl: string; branch: string;
  port: number | null; publicUrl: string; auth: AppConfig['auth'];
  usesGlobalToken: boolean;  // auth === 'token' && secrets.gitToken === ''
  links: { db: string; prefix: string; dbType: DbType }[];
  size: number;
}
export interface TransferSummary {
  format: 1; createdAt: number;
  source: { hostname: string; version: string };
  mode: TransferMode; bundleSize: number;
  dbs: SummaryDb[]; apps: SummaryApp[];
}

export interface PlanItem {
  kind: 'app' | 'db';
  from: string;              // source slug
  to: string;                // slug on B (rename or same)
  name: string;
  dbType?: DbType;
  conflict: boolean;         // B already has `from` for this kind
  port: number | null;       // source port when kept; null when it must be re-allocated
  portChanged: boolean;
  bind?: string;             // db only: final bind
  bindChanged?: boolean;
}
export interface PlanLink { app: string; db: string; prefix: string; via: 'bundle' | 'local' | 'missing' }  // app/db = slugs on B
export interface ImportPlan { items: PlanItem[]; links: PlanLink[]; warnings: string[]; errors: string[] }
export interface LocalState {
  apps: Set<string>; dbs: Map<string, DbType>; usedPorts: Set<number>;
  hasGlobalToken: boolean; freeBytes: number;
}
export type Renames = Record<string, string>;      // key 'app:<slug>' | 'db:<slug>' → new slug
```

## 3. `planImport(summary, local, renames): ImportPlan` (pure, `server/services/transfer/plan.ts`)

Order of `items`: all DBs (summary order), then all apps.
- `to` = `renames[kind + ':' + from]`, trimmed + lower-cased, or `from` when empty/missing.
- errors (exact text):
  - `summary.format !== 1` → `'보내는 서버와 HROne 버전이 맞지 않습니다. 양쪽을 최신으로 업데이트하세요'` (then return).
  - `to` fails `SLUG_RE` → `` `${to}: ID 는 영문 소문자로 시작하고 영문 소문자·숫자·- 로 2~24자여야 합니다` ``
  - B already has `to` (apps set / dbs map, per kind) → app: `` `앱 ID ${to} 가 이미 있습니다. 다른 ID 를 정하세요` `` ; db: `` `DB ID ${to} 가 이미 있습니다. 다른 ID 를 정하세요` ``
  - two items of the same kind with the same `to` → `` `ID ${to} 가 두 번 쓰였습니다` ``
  - `local.freeBytes < summary.bundleSize * 3` → `` `디스크 공간이 부족합니다 (필요 약 ${fmtBytes(need)}, 남은 공간 ${fmtBytes(free)})` ``
- `conflict` = B has `from` for that kind.
- ports (DBs first, then apps, one shared set seeded from `local.usedPorts`): a non-null source
  port that is free → keep (`port` = it, add it to the set); taken → `port: null, portChanged: true`.
  Apps with `port: null` at the source stay `null, portChanged: false`.
- DB bind: `'local'` / `'all'` kept. Any other value → `bind: 'local', bindChanged: true`, warning
  `` `DB ${to}: 보내는 서버 IP(${bind})에만 열려 있던 설정을 이 서버에서는 local 로 바꿉니다` ``
- links, per app link: db in `summary.dbs` → `via: 'bundle'`, `db` = that DB's `to`.
  Else `local.dbs.get(link.db) === link.dbType` → `via: 'local'`, `db` = `link.db`, warning
  `` `앱 ${appTo}: 함께 오지 않은 DB ${link.db} 대신 이 서버의 같은 이름 DB 에 연결합니다` ``.
  Else `via: 'missing'`, warning `` `앱 ${appTo}: 연결된 DB ${link.db} 가 함께 오지 않아 연결을 뺍니다` ``.
- `usesGlobalToken && !local.hasGlobalToken` → warning
  `` `앱 ${to}: 보내는 서버의 전역 GitHub 토큰을 쓰던 앱입니다. 이 서버 설정에 GitHub 토큰을 넣어야 배포됩니다` ``
- `publicUrl` non-empty → warning `` `앱 ${to}: 공개 주소 ${publicUrl} 의 cloudflared 연결을 이 서버의 포트로 바꿔야 합니다` ``

## 4. Table (migration #2 in `server/lib/db.ts`, append to `MIGRATIONS`)

```sql
CREATE TABLE transfers (
  id INTEGER PRIMARY KEY,
  direction TEXT NOT NULL,
  status TEXT NOT NULL,
  mode TEXT NOT NULL,
  auth_hash TEXT,
  code_enc TEXT,
  file TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '{}',
  source_state TEXT NOT NULL DEFAULT '{}',
  peer TEXT,
  result TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX transfers_auth ON transfers(auth_hash);
```

- `source_state` (out + move): `{ apps: { [slug]: { desired: DesiredState, autostart: boolean } }, dbs: { same } }` captured before anything is stopped.
- `peer`: out → IP of the receiver that downloaded; in → A's baseUrl.
- `result` (in, on done): `{ apps: {from,to,port}[], dbs: {from,to,port}[], warnings: string[], deployIds: number[] }`.
- `PATHS.transfers` = `path.join(DATA, 'transfers')`, created 0700 when first used.
- Boot recovery (call from main.ts startup): `building` → `failed` (`'패널이 재시작되어 중단됐습니다'`), `running` → `failed` (same text).
- Expiry tick (every 10 min, `setInterval(...).unref()` in main.ts): out rows in `ready`/`sent` with
  `expires_at < now` → delete file, status `expired`.

## 5. CONTRACT

All `/api/transfers*` routes use the normal session + `x-hrone: 1` CSRF rules. Errors are
`{ error: string }` with the given status (throw `HttpError`).

`TransferView` (what the list returns per row):
```ts
{ id, direction: 'out'|'in', status, mode, size, summary: TransferSummary | null,
  peer: string|null, result: object|null, error: string|null, createdBy: string|null,
  createdAt: number, expiresAt: number|null, finishedAt: number|null,
  code: string|null,            // out and status ready|sent only, else null
  canRestartSource: boolean }   // out && mode==='move' && source_state has any item && status !== 'building'
```

| # | Method + path | Request | 200 response | Errors |
|---|---|---|---|---|
| 1 | GET `/api/transfers` | – | `{ items: TransferView[] }` id desc, max 100 | – |
| 2 | GET `/api/transfers/export-preview?apps=a,b&dbs=c` | comma lists (may be empty) | `{ suggestDbs: string[], warnings: string[] }` | 404 unknown slug |
| 3 | POST `/api/transfers/export` | `{ apps: string[], dbs: string[], mode: 'move'\|'copy', password, totp? }` | `{ id: number, jobId: number }` | 400 `'옮길 앱이나 DB 를 하나 이상 고르세요'`; 400 `'mode 는 move 또는 copy'`; 403 reauth; 404 unknown slug; 409 `` `DB ${slug} 가 아직 준비되지 않았습니다` `` (not initialized); 409 `` `DB ${slug} 가 꺼져 있어 데이터를 꺼낼 수 없습니다. 먼저 시작하세요` `` (unit not active); 409 `` `앱 ${slug} 배포가 진행 중입니다. 끝난 뒤 다시 시도하세요` ``; 409 `'이미 보내기를 준비하고 있습니다'` (another out row is building) |
| 4 | DELETE `/api/transfers/:id` | – | `{ ok: true }` | 404 `'이전 기록을 찾을 수 없습니다'`; 409 `'진행 중에는 지울 수 없습니다'` (building/running) |
| 5 | POST `/api/transfers/:id/restart-source` | `{}` | `{ ok: true, started: string[] }` (slugs) | 404; 400 `'옮기기 모드로 보낸 기록이 아닙니다'` |
| 6 | POST `/api/transfers/inspect` | `{ code, address?, renames?: Renames }` | `{ summary: TransferSummary, plan: ImportPlan, baseUrl: string }` | 400 code format; 400 `'이전 코드가 틀렸거나 만료되었습니다'` (A answered 401); 502 `` `보내는 서버에 연결하지 못했습니다: ${msg}` `` (network/timeout 15 s); 502 `'보내는 서버의 HROne 이 이 기능을 지원하지 않습니다. 업데이트하세요'` (A answered 404); 502 `` `보내는 서버가 이 서버의 접속을 막았습니다: ${text}` `` (A answered 403) |
| 7 | POST `/api/transfers/import` | `{ code, address?, renames?: Renames, start: boolean, password, totp? }` | `{ id: number, jobId: number }` | 403 reauth; errors of #6; 409 `plan.errors.join(' / ')` when plan has errors; 409 `'이미 가져오기가 진행 중입니다'` |

`address` (optional) overrides the baseUrl from the code (trim, strip trailing `/`, must start with http(s)://, else 400 `'주소는 http:// 또는 https:// 로 시작해야 합니다'`).

`export-preview` rules: `suggestDbs` = slugs of DBs linked to any selected app and not in `dbs`.
`warnings`: for each selected DB that is also linked to an app NOT selected →
`` `DB ${db} 는 함께 옮기지 않는 앱 ${app} 도 쓰고 있어, 옮기기 모드에서도 원본 DB 는 켜 둡니다` ``;
for each selected app with `config.auth === 'token'` and empty app token →
`` `앱 ${slug} 는 이 서버의 전역 GitHub 토큰을 씁니다. 받는 서버에도 토큰이 있어야 합니다` ``.

### Pull API (A side, called by B's server)

`/api/transfer-pull/*` skips login/CSRF but **not** the IP allowlist (add the bypass in
`server/main.ts` onRequest right after `if (!url.startsWith('/api/')) return;`).
Auth: header `Authorization: Bearer <secret>`. Row = direction `out`, `auth_hash = authHash(secret)`,
status `ready`|`sent`, `expires_at > now`. Anything else → 401 `{ error: '이전 코드가 틀렸거나 만료되었습니다' }`.

| # | Method + path | 200 response |
|---|---|---|
| 8 | GET `/api/transfer-pull/summary` | `TransferSummary` (stored row summary) |
| 9 | GET `/api/transfer-pull/bundle` | `application/octet-stream`, `content-length`, the `.hrx` file. When the stream ends: status `sent`, `peer` = client IP, audit `transfer.sent` |
| 10 | POST `/api/transfer-pull/complete` | body `{ ok: boolean, message?: string }` → `{ ok: true }`. ok → status `completed`, `finished_at`, delete file, audit `transfer.completed`. !ok → keep status, `error` = `` `받는 서버 오류: ${message}` `` |

Jobs: export = `startJob('transfer-export', '#'+id, '보내기 준비', ...)`, import =
`startJob('transfer-import', '#'+id, '가져오기', ...)`. Both return `{ transferId: id }` as job result.

## 6. Export job (A) — `server/services/transfer/export.ts`

1. `move`: save `source_state`; for each selected app: `apps.lifecycle(slug,'stop',actor)` if
   `desired_state === 'running'`, `apps.setAutostart(slug,false,actor)` if autostart was on. Log each.
2. `staging = fs.mkdtempSync(path.join(PATHS.tmp, 'xfer-'))`, mkdir `dbs`, `apps`.
3. DBs: inside `dbLock.run(slug, ...)`: `maria.backup(db, file)` or `redis.backup(db, dbSecrets(slug), file)`.
4. Apps: `tar -czf apps/<slug>.tar.gz --exclude=node_modules --exclude=.venv --exclude=__pycache__ -C <appDir> .`
   (missing appDir → `tar -czf <file> -T /dev/null`). Deploy key: read `keyPath(slug)` + `.pub` if both exist.
5. Write `manifest.json` (0600). Build summary (no secrets).
6. `spawn('tar', ['-cf', '-', '-C', staging, 'manifest.json', 'dbs', 'apps'])` stdout → `encryptToFile` → `PATHS.transfers/<id>.hrx`; reject if tar exits non-zero.
7. `move`: for each selected DB whose linked apps are all selected: `dbLifecycle(slug,'stop',actor)` and `updateDatabase(slug,{autostart:false},actor)`.
8. Row → `ready`, `file`, `size`, `summary`, `expires_at = now + TTL`. audit `transfer.export`.
- Failure: delete bundle, row `failed` + `error`; `move` → run the restart-source logic and log it.
- Always remove `staging`.

restart-source: for each saved app with `autostart: true` → `setAutostart(slug,true)`; `desired: 'running'` → `lifecycle(slug,'start')`. DBs: autostart true → `updateDatabase(slug,{autostart:true})`; desired running → `dbLifecycle(slug,'start')`. Skip slugs that no longer exist. Return started slugs. audit `transfer.restart-source`.

## 7. Import job (B) — `server/services/transfer/import.ts`

One import at a time (module-level flag/mutex). Row `in`/`running`, `peer` = baseUrl, `summary`, `mode`.
1. `tmp = fs.mkdtempSync(path.join(PATHS.tmp, 'imp-'))`.
2. Download `GET {baseUrl}/api/transfer-pull/bundle` (Bearer) to `tmp/bundle.hrx`; log `받는 중 45% (1.2 GB / 2.7 GB)` at most every 10 % or 15 s; size must equal content-length.
3. `decryptFile` → `tmp/bundle.tar`; delete `.hrx`; `tar -xf bundle.tar -C tmp/x --no-same-owner`; delete `.tar`.
4. Read `manifest.json`; `format === 1`; every `dump` must equal `dbs/<slug>.sql.gz` (mariadb) / `dbs/<slug>.rdb.gz` (redis), every `archive` `apps/<slug>.tar.gz`; slug sets must equal the summary's.
5. Re-run `planImport` with live local state + the request's renames; errors → fail.
6. DBs (sequential): insert row (config = source config merged over defaults for its type, `port` = plan port ?? `allocateDbPort(type)`, `bind` = plan bind; secrets = manifest secrets; desired `running`; initialized 0) → `initializeNow(slug, log)` → restore dump (`maria.restore` / `redis.restore`). Track created.
7. Apps: insert row (config = `normalizeConfig(manifest.config, defaultConfig())`, `port` = plan port ?? `allocatePort()`, `autostart` false when `!start`; env via `setEnv`; secrets = manifest secrets via `encryptJSON`; `desired_state` = start ? running : stopped). `ensureAppIdentity` → mkdir appDir → `tar -xzf <archive> -C <appDir> --no-same-owner` → `chownR(appDir, id)`. Deploy key → `keyPath(to)` 0600 / `.pub` 0644, chown. Links per plan (`via !== 'missing'`) → `INSERT OR REPLACE INTO app_links`. If `deployedSha`: `deploy.requestDeploy(to, { trigger: 'initial', sha: deployedSha, actor })` in try/catch (failure → warning `` `앱 ${to}: 배포를 시작하지 못했습니다 (${msg}). 앱 화면에서 배포하세요` ``). Track created.
8. `bus.publish('apps')` / `('databases')`. POST `complete {ok:true}` to A (failure → warning only).
9. Row `done`, `result`, `finished_at`. audit `transfer.import`.
- Failure: remove created apps (`terminateApp(slug,{backup:false},actor,async()=>null)`) then DBs (`terminateDatabase(slug,actor,null)`), log each; row `failed` + error; POST `complete {ok:false, message}` (ignore errors). Always remove `tmp`.

## 8. UI

`/system?tab=transfer` ("옮기기" tab on the 서버 page). See the UI SPEC in the UI brief.
