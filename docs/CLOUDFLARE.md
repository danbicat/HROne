# Cloudflare 공개 주소 자동 연결 — spec

Owner request (2026-12-03): "클플 토큰 내가 넣으면 자동으로 주소 못정함? hrone도 같이 수정해줘" — when the owner puts a Cloudflare API token into HROne, setting an app's 공개 주소 should automatically publish it through the server's cloudflared tunnel (no manual Public Hostname step in the Cloudflare dashboard).

Existing pieces: `AppConfig.publicUrl` (server/lib/types.ts:41, normalized in server/services/apps.ts:204), the 공개 주소 editor on 개요 (web/src/pages/AppDetail.tsx:192 `PublicUrlEditor`, saves with `PATCH /api/apps/:slug {config:{publicUrl}}`), the 공개 주소 field in 앱 추가 고급 설정 (web/src/pages/AppNew.tsx:535), the GitHub token section in 설정 (web/src/pages/Settings.tsx:150, server/lib/settings.ts `githubToken()`/`setGithubToken()`, `PUT /api/settings {githubToken}` in server/http/routes/system.ts:195). The panel runs as root.

The tunnel on the servers is remotely managed: `cloudflared tunnel run --token-file /etc/cloudflared/token` (other installs may use `--token <TOKEN>` in the unit's ExecStart). A tunnel token is base64 of JSON `{"a": accountTag, "t": tunnelId, "s": secret}`.

## Behaviour
1. 설정 gets a `Cloudflare` section (next to GitHub). The owner pastes an API token (encrypted like the GitHub token). Required token permissions, shown as help text:
   `계정 › Cloudflare Tunnel › 편집`, `영역 › DNS › 편집`, `영역 › 영역 › 읽기` (영역 리소스: 사용할 도메인 또는 모든 영역).
2. With a token set, saving an app's 공개 주소 (개요 editor, 설정 → 기본, or 앱 추가) publishes it:
   - ingress rule `{hostname, service: "http://127.0.0.1:<app port>"}` in the tunnel's remote config, inserted before the catch-all rule;
   - DNS `CNAME <hostname> → <tunnelId>.cfargotunnel.com`, proxied, comment `HROne <slug>`.
   Clearing or changing the address removes the old hostname (ingress rule, and the DNS record only if it is a CNAME to this tunnel). Changing the app's port re-points the rule. Terminating the app removes its hostname (best effort; failure is logged as a warning, never blocks terminate).
3. Without a token, everything works exactly as today (publicUrl is only a label).
4. The 개요 접속 card shows the Cloudflare state for the app's address: `연결됨` (rule points to the app port and DNS CNAME is this tunnel), `포트 다름` (rule points elsewhere), `터널에 없음`, `DNS 없음`, `DNS 충돌 (A 1.2.3.4)`, with a `연결` button that runs the sync when the state is not 연결됨. Existing apps that were linked by hand (e.g. forms.hirest.kr → :4000) must show 연결됨 without any change.
5. 설정 → Cloudflare shows: token state, tunnel id (short) and where it was read from, token check result, and the tunnel's current hostnames with the app each one points to (matched by port), unmatched rules shown as `앱 없음`.

## Server
New `server/services/cloudflare.ts`:
```ts
export interface TunnelRef { accountId: string; tunnelId: string; source: string }   // source: '/etc/cloudflared/token' | 'systemd ExecStart'
export function parseTunnelToken(token: string): { accountId: string; tunnelId: string } | null
export async function findTunnel(): Promise<TunnelRef | null>
//   1) systemctl cat cloudflared → ExecStart: --token-file <path> (read file) or --token <value>
//   2) fallback: /etc/cloudflared/token
export interface IngressRule { hostname?: string; service: string; path?: string; originRequest?: unknown }
export function upsertIngress(ingress: IngressRule[] | undefined, hostname: string, service: string): IngressRule[]
//   removes rules with the same hostname (case-insensitive), inserts the new rule before the first rule without hostname
//   (the catch-all); if there is no catch-all, appends the rule and then {service:'http_status:404'}
export function removeIngress(ingress: IngressRule[] | undefined, hostname: string): IngressRule[]
export function zoneCandidates(hostname: string): string[]   // 'a.b.danbi.cat' → ['a.b.danbi.cat','b.danbi.cat','danbi.cat']
export function hostnameOf(publicUrl: string): string | null // https://todo.danbi.cat/x → 'todo.danbi.cat'; '' → null
export async function status(): Promise<CloudflareStatus>
export async function appStatus(app): Promise<AppCfStatus>
export async function publish(app, hostname: string): Promise<void>
export async function unpublish(hostname: string, opts?: { onlyIfService?: string }): Promise<void>
```
- HTTP: `fetch('https://api.cloudflare.com/client/v4' + path, {headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}, signal: AbortSignal.timeout(15000)})`; non-success → throw `HttpError(502, 'Cloudflare: ' + errors.map(e => e.message).join(', '))`. Base URL overridable by env `HRONE_CF_API` (tests).
- Token check: `GET /user/tokens/verify`; if that fails with an auth error, `GET /accounts/{accountId}/tokens/verify` (account-owned tokens).
- Tunnel config: `GET /accounts/{a}/cfd_tunnel/{t}/configurations` → `result.config`; `PUT` the same path with body `{config: {...config, ingress}}` keeping every other key (`originRequest`, `warp-routing`, ...) and every other rule untouched. If `result.config` is null/absent the tunnel is locally managed → `HttpError(409, '이 터널은 config.yml 로 관리됩니다. Cloudflare 대시보드 관리 터널만 자동 연결할 수 있습니다')`.
- Zone: for each `zoneCandidates(host)` → `GET /zones?name=<candidate>`; first hit wins; none → `HttpError(400, '<host> 의 도메인이 이 Cloudflare 계정(토큰 권한)에 없습니다')`.
- DNS: `GET /zones/{z}/dns_records?name=<host>`. If a CNAME to `<t>.cfargotunnel.com` exists → nothing. If any other record exists → `HttpError(409, '<host> 에 이미 다른 DNS 레코드가 있습니다 (<type> <content>)')`, checked BEFORE the ingress PUT so nothing is half-done. Else `POST /zones/{z}/dns_records {type:'CNAME', name:host, content:'<t>.cfargotunnel.com', proxied:true, comment:'HROne <slug>'}`.
- publish order: token+tunnel present → app has a port (else `HttpError(400, '포트가 없는 앱은 공개 주소를 연결할 수 없습니다')`) → zone → DNS conflict check → ingress PUT → DNS create. Audit `cloudflare.publish` {slug, hostname, port}.
- unpublish: ingress remove + PUT (skip PUT if nothing changed); DNS delete only if CNAME to this tunnel. Audit `cloudflare.unpublish`.
- Settings: `settings.cloudflareToken()` / `setCloudflareToken()` in server/lib/settings.ts, mirror githubToken (encrypted, key `cloudflare_token`).

Routes:
- `GET /api/settings` adds `cloudflareTokenSet: boolean`. `PUT /api/settings` accepts `cloudflareToken: string` ('' clears), mirror githubToken.
- `GET /api/cloudflare/status` → `{ tokenSet, tunnel: {id, accountId, source} | null, tokenOk: boolean | null, error: string | null, hostnames: {hostname, service, app: slug | null}[] }` (never throws for Cloudflare errors: returns them in `error`).
- `GET /api/apps/:slug/cloudflare` → `{ enabled: boolean, hostname: string | null, expectedService: string | null, ingress: 'ok' | 'other' | 'missing' | null, ingressService: string | null, dns: 'ok' | 'missing' | 'conflict' | null, dnsRecord: string | null, error: string | null }` (enabled=false when no token or no tunnel).
- `POST /api/apps/:slug/cloudflare/sync` → publish current publicUrl → returns the same shape as GET.
- `PATCH /api/apps/:slug`: when token set and `config.publicUrl` or `config.port` changes, run publish(new) BEFORE saving (on failure throw — nothing saved), then save, then unpublish(old host) if the host changed (failure → add `warnings: string[]` to the response, not an error). Response adds `cloudflare: 'published' | 'removed' | null`.
- `POST /api/apps`: after create (port is known), if token set and publicUrl present → publish; on failure the app stays created and the response gets `cloudflareError: string`.
- terminate: after terminateApp, unpublish the host (best effort, warning in log).

## Web
- Settings.tsx: `Cloudflare` Section mirroring the GitHub one: Badge `토큰 설정됨`/`토큰 없음`, password input placeholder `Cloudflare API 토큰`, `저장` button, help text with the three permissions and link text `dash.cloudflare.com → 내 프로필 → API 토큰`. Below, from `/api/cloudflare/status`: line `터널 1a2b3c4d… (/etc/cloudflared/token)` or `cloudflared 터널을 찾지 못했습니다`; token check `확인됨` (green) or the error (red); hostname table (hostname · service · app link or `앱 없음`). Empty: `연결된 주소가 없습니다`. Loading/err states styled like the rest of the page.
- AppDetail.tsx `PublicUrlEditor` + 접속 card: under the address a small status line from `/api/apps/:slug/cloudflare` (only when enabled): green dot `Cloudflare 연결됨`, amber dot `포트 다름 (http://127.0.0.1:4001)` / `터널에 없음` / `DNS 없음`, red dot `DNS 충돌 (A 1.2.3.4)`, plus a small `연결` button (not for 연결됨/충돌) that POSTs sync and refreshes. Toast after save: `공개 주소를 저장하고 Cloudflare 에 연결했습니다` when `cloudflare === 'published'`; errors show the server message.
- AppNew.tsx: hint under the 공개 주소 field when `cloudflareTokenSet`: `Cloudflare 토큰이 있어 이 주소를 자동으로 연결합니다`; after create, if `cloudflareError` show a warning toast with it.
- web/dev/mock-api.ts: add the new endpoints so `npm run dev:mock` renders every state.
- Use only existing components/classes (Section, Field, Badge, input, btn, toast …). Match spacing/typography tokens of the GitHub section.

## Tests (server/test/cloudflare.test.ts, node --test)
parseTunnelToken (valid, garbage), upsertIngress (insert before catch-all, replace same host, keep other rules and originRequest, no catch-all), removeIngress, zoneCandidates, hostnameOf; publish/unpublish against a local stub HTTP server via HRONE_CF_API (DNS conflict → no PUT made; existing tunnel CNAME → no POST; locally managed → 409).

## 여러 주소 (2026-12-18)

### Decision
- `AppConfig.publicUrls: string[]`, ordered; first = 대표 주소. `publicUrl` is kept as a mirror of `publicUrls[0] ?? ''` for older panels and lists.
- Lazy migration: reconciled on read in `toApp()`, written on the next save. No schema bump, no SQL rewrite.
- Cloudflare work is driven by the diff of old vs new host sets. Added hosts (all hosts if the port changed) are published one by one BEFORE save. On failure, revert exactly what this request changed. Then save. Removed hosts are unpublished after save; failures are warnings.
- Revert never deletes a hand-made rule the request adopted: `publishWith` reports what it actually changed.

### Data model / validation
- `server/lib/publicurls.ts` (pure). `normPublicUrl`: trim, max 300 chars, strip trailing `/`, prepend `https://` if no scheme.
- `storedPublicUrls` (read path, never throws): no list → `[publicUrl]`; else normalize, drop empty, dedupe by host. If `publicUrl` differs from list[0] (older panel edit), it replaces list[0].
- `resolvePublicUrls` (write path): `publicUrls` wins if it changed; else a changed `publicUrl` replaces the primary; else unchanged. Validate only when changed: bad format → 400, same host twice (case-insensitive) → 400, more than 10 → 400.
- No cross-app uniqueness check; `checkTakeover` already covers it.

### CONTRACT
- GET `/api/apps`, GET `/api/apps/:slug`: summary adds `publicUrls`; `publicUrl` = primary or ''.
- PATCH `/api/apps/:slug`: `config.publicUrls` (legacy `config.publicUrl` replaces the primary only). 200 adds `cloudflare: 'published'|'removed'|null`, `published[]`, `removed[]`, `warnings[]`. Validation or Cloudflare error → nothing saved, Cloudflare reverted.
- POST `/api/apps`: accepts `publicUrls`; each host is published independently. Failures go to `cloudflareError`, joined with ' / ', each prefixed by its host.
- GET `/api/apps/:slug/cloudflare`: existing primary fields unchanged, plus `url` and `hosts[]` (same shape + `url`, list order). Primary fields == `hosts[0]`. Empty → `hosts: []`, `url: ''`. Errors per host, never thrown.
- POST `/api/apps/:slug/cloudflare/sync`: body `{hostname?}`. Without it, every host in order; stops at first failure; no revert.
- Terminate unpublishes every host best-effort.
