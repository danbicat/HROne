import fs from 'node:fs';
import { audit, type Actor } from '../lib/audit.ts';
import { tryRun } from '../lib/exec.ts';
import { errMsg, log } from '../lib/log.ts';
import { settings } from '../lib/settings.ts';
import { HttpError } from '../lib/util.ts';
import { listApps } from './apps.ts';

// Cloudflare 토큰으로 cloudflared 터널의 공개 호스트 이름(ingress)과 DNS CNAME 을 관리한다.
// 토큰은 설정에 암호화해 저장하고, 웹 클라이언트에는 절대 내보내지 않는다.

const API_DEFAULT = 'https://api.cloudflare.com/client/v4';
const TOKEN_FILE_DEFAULT = '/etc/cloudflared/token';
const CATCH_ALL = 'http_status:404';

export interface TunnelRef {
  accountId: string;
  tunnelId: string;
  source: string;
}

export interface IngressRule {
  hostname?: string;
  service: string;
  path?: string;
  originRequest?: unknown;
}

export interface TunnelConfig {
  ingress?: IngressRule[];
  [key: string]: unknown;
}

export interface CloudflareStatus {
  tokenSet: boolean;
  tunnel: { id: string; accountId: string; source: string } | null;
  tokenOk: boolean | null;
  error: string | null;
  hostnames: { hostname: string; service: string; app: string | null }[];
}

export interface AppCfStatus {
  enabled: boolean;
  hostname: string | null;
  expectedService: string | null;
  ingress: 'ok' | 'other' | 'missing' | null;
  ingressService: string | null;
  dns: 'ok' | 'missing' | 'conflict' | null;
  dnsRecord: string | null;
  error: string | null;
}

/** 발행/해제에 필요한 앱 정보 (포트는 바꾸기 전 값이 아니라 저장할 값을 넣는다) */
export interface AppRef {
  slug: string;
  port: number | null;
}

interface CfContext {
  token: string;
  tunnel: TunnelRef;
}

interface Zone {
  id: string;
  name: string;
}

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
}

interface CfEnvelope<T> {
  success?: boolean;
  errors?: { message?: string }[];
  result: T;
}

/** 터널 토큰 = base64(JSON {a: accountTag, t: tunnelId, s: secret}) */
export function parseTunnelToken(token: string): { accountId: string; tunnelId: string } | null {
  try {
    const j = JSON.parse(Buffer.from(token.trim(), 'base64').toString('utf8')) as { a?: unknown; t?: unknown };
    if (typeof j.a === 'string' && typeof j.t === 'string' && j.a && j.t) return { accountId: j.a, tunnelId: j.t };
  } catch {
    /* 형식 오류 */
  }
  return null;
}

function readToken(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/** systemd 유닛의 ExecStart(--token-file / --token) 를 먼저 보고, 없으면 기본 경로를 본다 */
export async function findTunnel(): Promise<TunnelRef | null> {
  const cat = await tryRun('systemctl', ['cat', 'cloudflared'], { timeoutMs: 5000 });
  const exec = cat.code === 0 ? cat.stdout.split('\n').filter((l) => /^\s*ExecStart=/.test(l)).join(' ').replace(/["']/g, '') : '';
  const candidates: { token: string; source: string }[] = [];
  const file = /--token-file[=\s]+(\S+)/.exec(exec)?.[1];
  if (file) candidates.push({ token: readToken(file), source: file });
  const inline = /(?:^|\s)--token[=\s]+(\S+)/.exec(exec)?.[1];
  if (inline) candidates.push({ token: inline, source: 'systemd ExecStart' });
  candidates.push({ token: readToken(TOKEN_FILE_DEFAULT), source: TOKEN_FILE_DEFAULT });
  for (const c of candidates) {
    const p = c.token ? parseTunnelToken(c.token) : null;
    if (p) return { ...p, source: c.source };
  }
  return null;
}

/** ingress 에서 같은 호스트 이름 규칙을 빼고, 새 규칙을 catch-all 앞에 넣는다 */
export function upsertIngress(ingress: IngressRule[] | undefined, hostname: string, service: string): IngressRule[] {
  const h = hostname.toLowerCase();
  const list = (ingress ?? []).filter((r) => (r.hostname ?? '').toLowerCase() !== h);
  const rule: IngressRule = { hostname, service };
  const idx = list.findIndex((r) => !r.hostname);
  if (idx >= 0) {
    list.splice(idx, 0, rule);
    return list;
  }
  return [...list, rule, { service: CATCH_ALL }];
}

export function removeIngress(ingress: IngressRule[] | undefined, hostname: string): IngressRule[] {
  const h = hostname.toLowerCase();
  return (ingress ?? []).filter((r) => (r.hostname ?? '').toLowerCase() !== h);
}

/** 'a.b.danbi.cat' → ['a.b.danbi.cat', 'b.danbi.cat', 'danbi.cat'] (한 단어짜리 TLD 는 제외) */
export function zoneCandidates(hostname: string): string[] {
  const parts = hostname.toLowerCase().split('.');
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) out.push(parts.slice(i).join('.'));
  return out;
}

/** 공개 주소에서 호스트 이름만 뽑는다. 비어 있으면 null */
export function hostnameOf(publicUrl: string): string | null {
  const s = (publicUrl ?? '').trim();
  if (!s) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

async function cf<T>(token: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE', p: string, body?: unknown): Promise<T> {
  const base = process.env.HRONE_CF_API || API_DEFAULT;
  let res: Response;
  try {
    res = await fetch(base + p, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new HttpError(502, `Cloudflare 연결 실패: ${errMsg(e)}`);
  }
  let j: CfEnvelope<T> | null = null;
  try {
    j = (await res.json()) as CfEnvelope<T>;
  } catch {
    j = null;
  }
  if (!res.ok || !j || j.success === false) {
    const msgs = (j?.errors ?? []).map((e) => e.message).filter(Boolean);
    throw new HttpError(502, `Cloudflare: ${msgs.length ? msgs.join(', ') : `HTTP ${res.status}`}`);
  }
  return j.result;
}

/** 토큰 확인: 사용자 토큰 → 실패하면 계정 토큰. 문제가 없으면 null, 있으면 메시지 */
async function verifyToken(token: string, accountId: string | null): Promise<string | null> {
  const check = async (p: string) => {
    const r = await cf<{ status?: string } | null>(token, 'GET', p);
    if (r?.status && r.status !== 'active') throw new HttpError(502, `토큰 상태: ${r.status}`);
  };
  try {
    await check('/user/tokens/verify');
    return null;
  } catch (e1) {
    if (!accountId) return errMsg(e1);
    try {
      await check(`/accounts/${accountId}/tokens/verify`);
      return null;
    } catch (e2) {
      return errMsg(e2);
    }
  }
}

async function getConfig(token: string, t: TunnelRef): Promise<TunnelConfig> {
  const r = await cf<{ config?: TunnelConfig | null } | null>(token, 'GET', `/accounts/${t.accountId}/cfd_tunnel/${t.tunnelId}/configurations`);
  const c = r?.config;
  if (!c) throw new HttpError(409, '이 터널은 config.yml 로 관리됩니다. Cloudflare 대시보드 관리 터널만 자동 연결할 수 있습니다');
  return c;
}

async function putConfig(token: string, t: TunnelRef, config: TunnelConfig) {
  await cf(token, 'PUT', `/accounts/${t.accountId}/cfd_tunnel/${t.tunnelId}/configurations`, { config });
}

async function findZone(token: string, hostname: string): Promise<Zone | null> {
  for (const c of zoneCandidates(hostname)) {
    const zones = await cf<Zone[] | null>(token, 'GET', `/zones?name=${encodeURIComponent(c)}`);
    if (zones?.[0]) return zones[0];
  }
  return null;
}

async function dnsRecords(token: string, zoneId: string, hostname: string): Promise<DnsRecord[]> {
  return (await cf<DnsRecord[] | null>(token, 'GET', `/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}`)) ?? [];
}

const tunnelTarget = (t: TunnelRef) => `${t.tunnelId}.cfargotunnel.com`;
const isTunnelCname = (r: DnsRecord, t: TunnelRef) => r.type === 'CNAME' && r.content.replace(/\.$/, '').toLowerCase() === tunnelTarget(t).toLowerCase();

async function context(): Promise<CfContext> {
  const token = settings.cloudflareToken();
  if (!token) throw new HttpError(400, 'Cloudflare API 토큰을 설정에서 먼저 저장하세요');
  const tunnel = await findTunnel();
  if (!tunnel) throw new HttpError(400, 'cloudflared 터널을 찾지 못했습니다 (/etc/cloudflared/token 또는 systemd ExecStart 의 --token)');
  return { token, tunnel };
}

/** 토큰과 터널이 둘 다 있으면 자동 연결이 켜진 상태 */
export async function enabled(): Promise<boolean> {
  return !!settings.cloudflareToken() && !!(await findTunnel());
}

export async function status(): Promise<CloudflareStatus> {
  const token = settings.cloudflareToken();
  const tunnel = await findTunnel();
  const out: CloudflareStatus = {
    tokenSet: !!token,
    tunnel: tunnel ? { id: tunnel.tunnelId, accountId: tunnel.accountId, source: tunnel.source } : null,
    tokenOk: null,
    error: null,
    hostnames: [],
  };
  if (!token) return out;
  try {
    const err = await verifyToken(token, tunnel?.accountId ?? null);
    if (err) {
      out.tokenOk = false;
      out.error = err;
      return out;
    }
    out.tokenOk = true;
    if (!tunnel) return out;
    const cfg = await getConfig(token, tunnel);
    const apps = listApps();
    out.hostnames = (cfg.ingress ?? [])
      .filter((r) => r.hostname)
      .map((r) => {
        const port = Number(/:(\d+)$/.exec(r.service)?.[1]);
        return { hostname: r.hostname!, service: r.service, app: apps.find((a) => port && a.config.port === port)?.slug ?? null };
      });
  } catch (e) {
    out.error = errMsg(e);
  }
  return out;
}

export async function appStatus(app: AppRef & { publicUrl: string }): Promise<AppCfStatus> {
  const token = settings.cloudflareToken();
  const tunnel = token ? await findTunnel() : null;
  const hostname = hostnameOf(app.publicUrl);
  const expectedService = app.port ? `http://127.0.0.1:${app.port}` : null;
  const out: AppCfStatus = { enabled: !!(token && tunnel), hostname, expectedService, ingress: null, ingressService: null, dns: null, dnsRecord: null, error: null };
  if (!token || !tunnel || !hostname) return out;
  try {
    const cfg = await getConfig(token, tunnel);
    const rule = (cfg.ingress ?? []).find((r) => (r.hostname ?? '').toLowerCase() === hostname);
    if (!rule) out.ingress = 'missing';
    else {
      out.ingressService = rule.service;
      out.ingress = rule.service === expectedService ? 'ok' : 'other';
    }
    const zone = await findZone(token, hostname);
    if (!zone) {
      out.error = `${hostname} 의 도메인이 이 Cloudflare 계정(토큰 권한)에 없습니다`;
      return out;
    }
    const recs = await dnsRecords(token, zone.id, hostname);
    const mine = recs.find((r) => isTunnelCname(r, tunnel));
    if (mine) {
      out.dns = 'ok';
      out.dnsRecord = `CNAME ${mine.content}`;
    } else if (recs[0]) {
      out.dns = 'conflict';
      out.dnsRecord = `${recs[0].type} ${recs[0].content}`;
    } else out.dns = 'missing';
  } catch (e) {
    out.error = errMsg(e);
  }
  return out;
}

/** 토큰/터널을 주입해 발행한다 (순서: 포트 → 영역 → DNS 충돌 검사 → ingress PUT → DNS 생성) */
export async function publishWith(ctx: CfContext, app: AppRef, hostname: string) {
  if (!app.port) throw new HttpError(400, '포트가 없는 앱은 공개 주소를 연결할 수 없습니다');
  const service = `http://127.0.0.1:${app.port}`;
  const zone = await findZone(ctx.token, hostname);
  if (!zone) throw new HttpError(400, `${hostname} 의 도메인이 이 Cloudflare 계정(토큰 권한)에 없습니다`);
  const cfg = await getConfig(ctx.token, ctx.tunnel);
  const recs = await dnsRecords(ctx.token, zone.id, hostname);
  const hasMine = recs.some((r) => isTunnelCname(r, ctx.tunnel));
  if (!hasMine && recs[0]) throw new HttpError(409, `${hostname} 에 이미 다른 DNS 레코드가 있습니다 (${recs[0].type} ${recs[0].content})`);

  const nextIngress = upsertIngress(cfg.ingress, hostname, service);
  const ingressChanged = JSON.stringify(nextIngress) !== JSON.stringify(cfg.ingress ?? []);
  if (ingressChanged) await putConfig(ctx.token, ctx.tunnel, { ...cfg, ingress: nextIngress });
  if (!hasMine) {
    try {
      await cf(ctx.token, 'POST', `/zones/${zone.id}/dns_records`, {
        type: 'CNAME',
        name: hostname,
        content: tunnelTarget(ctx.tunnel),
        proxied: true,
        comment: `HROne ${app.slug}`,
      });
    } catch (e) {
      // DNS 를 못 만들었으면 ingress 도 되돌린다
      if (ingressChanged) await putConfig(ctx.token, ctx.tunnel, cfg).catch(() => {});
      throw e;
    }
  }
}

export async function publish(app: AppRef, hostname: string, actor: Actor | null = null) {
  const ctx = await context();
  await publishWith(ctx, app, hostname);
  audit(actor, 'cloudflare.publish', app.slug, { hostname, port: app.port });
  log.info(`cloudflare publish ${hostname} -> ${app.slug}`);
}

/** ingress 규칙을 빼고, DNS 는 이 터널을 가리키는 CNAME 일 때만 지운다 */
export async function unpublishWith(ctx: CfContext, hostname: string, opts: { onlyIfService?: string } = {}) {
  const cfg = await getConfig(ctx.token, ctx.tunnel);
  const rule = (cfg.ingress ?? []).find((r) => (r.hostname ?? '').toLowerCase() === hostname.toLowerCase());
  if (rule && opts.onlyIfService && rule.service !== opts.onlyIfService) return;
  if (rule) await putConfig(ctx.token, ctx.tunnel, { ...cfg, ingress: removeIngress(cfg.ingress, hostname) });
  const zone = await findZone(ctx.token, hostname);
  if (!zone) return;
  for (const r of await dnsRecords(ctx.token, zone.id, hostname)) {
    if (isTunnelCname(r, ctx.tunnel)) await cf(ctx.token, 'DELETE', `/zones/${zone.id}/dns_records/${r.id}`);
  }
}

export async function unpublish(hostname: string, opts: { onlyIfService?: string; slug?: string; actor?: Actor | null } = {}) {
  const ctx = await context();
  await unpublishWith(ctx, hostname, { onlyIfService: opts.onlyIfService });
  audit(opts.actor ?? null, 'cloudflare.unpublish', opts.slug ?? '', { hostname });
}
