import type { AppConfig } from './types.ts';
import { HttpError } from './util.ts';

// 앱 하나에 공개 주소를 여러 개 두기 위한 순수 함수들 (순서 있는 목록, 첫 번째가 대표 주소).
// publicUrl 은 목록 첫 번째의 복사본으로 계속 저장해 둔다 (예전 패널·목록 화면 호환).

export const MAX_PUBLIC_URLS = 10;

/** 앞뒤 공백, 끝 / 를 지우고 https:// 가 없으면 붙인다. 빈 값은 빈 값 */
export function normPublicUrl(v: unknown): string {
  const t = String(v ?? '').trim().slice(0, 300).replace(/\/+$/, '');
  if (!t || /^https?:$/i.test(t)) return ''; // 빈 값, 또는 스킴만 남은 값 ('https://')
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
}

/** 공개 주소에서 호스트 이름만 뽑는다. 비어 있거나 형식이 틀리면 null */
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

/** 소문자 호스트 목록 (중복·형식 오류 제외, 순서 유지) */
export function hostsOf(urls: string[]): string[] {
  const out: string[] = [];
  for (const u of urls) {
    const h = hostnameOf(u);
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

/** 같은 호스트(대소문자 무시, 경로 무시)는 앞의 것만 남긴다. 호스트를 못 뽑는 항목은 문자열이 같을 때만 중복으로 본다 */
function dedupeByHost(urls: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of urls) {
    const key = hostnameOf(u) ?? `raw:${u}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(u);
  }
  return out;
}

/**
 * 읽기 경로 (절대 던지지 않는다): 저장된 publicUrl / publicUrls 에서 목록을 만든다.
 * 목록이 없으면 publicUrl 하나짜리 목록, 있는데 publicUrl 이 첫 번째와 다르면 (예전 패널이 publicUrl 만 고친 경우) 대표를 그 값으로 바꾼다.
 */
export function storedPublicUrls(publicUrl: unknown, publicUrls: unknown): string[] {
  const primary = normPublicUrl(publicUrl);
  if (!Array.isArray(publicUrls)) return primary ? [primary] : [];
  let list = dedupeByHost(publicUrls.map(normPublicUrl).filter(Boolean));
  if (publicUrl !== undefined && publicUrl !== null && primary !== (list[0] ?? '')) {
    list = primary ? [primary, ...list.slice(1)] : list.slice(1);
    list = dedupeByHost(list);
  }
  return list;
}

function listFromInput(v: unknown): string[] {
  if (v === null) return [];
  if (Array.isArray(v)) return v.map(normPublicUrl).filter(Boolean);
  if (typeof v === 'string') return v.split('\n').map(normPublicUrl).filter(Boolean);
  throw new HttpError(400, '공개 주소 목록 형식이 올바르지 않습니다');
}

/** 목록이 바뀌었을 때만 부르는 검사 */
function validate(list: string[]) {
  if (list.length > MAX_PUBLIC_URLS) throw new HttpError(400, `공개 주소는 ${MAX_PUBLIC_URLS}개까지 넣을 수 있습니다`);
  const seen = new Set<string>();
  for (const entry of list) {
    const h = hostnameOf(entry);
    if (!h) throw new HttpError(400, `공개 주소 형식이 올바르지 않습니다: ${entry}`);
    if (seen.has(h)) throw new HttpError(400, `같은 주소가 두 번 들어 있습니다: ${h}`);
    seen.add(h);
  }
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * 쓰기 경로: 요청(input)과 지금 저장된 값(base)으로 새 목록을 정한다.
 * (a) publicUrls 가 오고 지금과 다르면 그것을 쓴다.
 * (b) 아니고 publicUrl 이 오고 지금 대표와 다르면 대표만 바꾼다 (비우면 대표를 뺀다).
 * (c) 둘 다 아니면 그대로. 바뀐 경우에만 검증한다.
 */
export function resolvePublicUrls(input: Partial<AppConfig> | undefined, base: Pick<AppConfig, 'publicUrl' | 'publicUrls'>): string[] {
  input = input ?? {};
  const current = Array.isArray(base.publicUrls) ? base.publicUrls : storedPublicUrls(base.publicUrl, undefined);
  if (input.publicUrls !== undefined) {
    const wanted = listFromInput(input.publicUrls);
    if (!sameList(wanted, current)) {
      validate(wanted);
      return wanted;
    }
  }
  if (input.publicUrl !== undefined && input.publicUrl !== null) {
    const np = normPublicUrl(input.publicUrl);
    if (np !== normPublicUrl(base.publicUrl)) {
      const wanted = np ? [np, ...current.slice(1)] : current.slice(1);
      validate(wanted);
      return wanted;
    }
  }
  return current;
}
