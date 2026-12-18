import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostnameOf, hostsOf, normPublicUrl, resolvePublicUrls, storedPublicUrls } from '../lib/publicurls.ts';

type Err = Error & { status?: number };
const bad = (message: string) => (e: Err) => {
  assert.equal(e.status, 400);
  assert.equal(e.message, message);
  return true;
};
const base = (publicUrls: string[]) => ({ publicUrl: publicUrls[0] ?? '', publicUrls });

test('normPublicUrl: https:// 를 붙이고 끝 / 와 공백을 지운다, 빈 값은 빈 값', () => {
  assert.equal(normPublicUrl('store.hirest.kr'), 'https://store.hirest.kr');
  assert.equal(normPublicUrl('  https://store.hirest.kr/// '), 'https://store.hirest.kr');
  assert.equal(normPublicUrl('http://x.kr/a/'), 'http://x.kr/a');
  assert.equal(normPublicUrl(''), '');
  assert.equal(normPublicUrl('https://'), '');
  assert.equal(normPublicUrl('   '), '');
  assert.equal(normPublicUrl(null), '');
  assert.equal(normPublicUrl(undefined), '');
});

test('hostnameOf / hostsOf: 소문자 호스트, 중복과 형식 오류는 뺀다', () => {
  assert.equal(hostnameOf('https://Todo.Danbi.cat/x'), 'todo.danbi.cat');
  assert.equal(hostnameOf(''), null);
  assert.deepEqual(hostsOf(['https://A.kr', 'https://a.kr/x', 'https://b.kr', 'https://']), ['a.kr', 'b.kr']);
});

test('storedPublicUrls: 목록이 없는 예전 행은 publicUrl 하나짜리 목록', () => {
  assert.deepEqual(storedPublicUrls('https://store.hirest.kr', undefined), ['https://store.hirest.kr']);
  assert.deepEqual(storedPublicUrls('store.hirest.kr/', undefined), ['https://store.hirest.kr']);
  assert.deepEqual(storedPublicUrls('', undefined), []);
  assert.deepEqual(storedPublicUrls(undefined, undefined), []);
});

test('storedPublicUrls: 정리와 같은 호스트 중복 제거 (앞의 것을 남긴다)', () => {
  assert.deepEqual(
    storedPublicUrls('https://a.kr', ['https://a.kr', '', 'B.kr/', 'https://b.kr/x', 'https://c.kr']),
    ['https://a.kr', 'https://B.kr', 'https://c.kr'],
  );
});

test('storedPublicUrls: 예전 패널이 publicUrl 만 고쳤으면 대표를 그 값으로 바꾼다', () => {
  assert.deepEqual(storedPublicUrls('https://new.kr', ['https://old.kr', 'https://b.kr']), ['https://new.kr', 'https://b.kr']);
  // 새 대표가 다른 항목과 같은 호스트면 하나로 합친다
  assert.deepEqual(storedPublicUrls('https://b.kr', ['https://old.kr', 'https://b.kr', 'https://c.kr']), ['https://b.kr', 'https://c.kr']);
});

test('storedPublicUrls: 예전 패널이 publicUrl 을 비웠으면 대표를 뺀다', () => {
  assert.deepEqual(storedPublicUrls('', ['https://a.kr', 'https://b.kr']), ['https://b.kr']);
  assert.deepEqual(storedPublicUrls('', ['https://a.kr']), []);
});

test('storedPublicUrls: publicUrl 키가 없으면 목록을 그대로 믿는다, 이미 맞으면 그대로', () => {
  assert.deepEqual(storedPublicUrls(undefined, ['https://a.kr', 'https://b.kr']), ['https://a.kr', 'https://b.kr']);
  assert.deepEqual(storedPublicUrls('https://a.kr', ['https://a.kr', 'https://b.kr']), ['https://a.kr', 'https://b.kr']);
});

test('resolvePublicUrls (a): publicUrls 가 오고 지금과 다르면 그것을 쓴다 (문자열·null 도)', () => {
  const b = base(['https://a.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrls: ['b.kr', 'a.kr/'] }, b), ['https://b.kr', 'https://a.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrls: 'b.kr\n\n  a.kr ' as unknown as string[] }, b), ['https://b.kr', 'https://a.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrls: null as unknown as string[] }, b), []);
  assert.deepEqual(resolvePublicUrls({ publicUrls: ['https://b.kr', '', '  '] }, b), ['https://b.kr']);
  // 목록이 이기면 publicUrl 은 무시한다
  assert.deepEqual(resolvePublicUrls({ publicUrls: ['b.kr'], publicUrl: 'z.kr' }, b), ['https://b.kr']);
});

test('resolvePublicUrls (b): publicUrl 만 바뀌면 대표만 바꾼다, 비우면 대표를 뺀다', () => {
  const b = base(['https://a.kr', 'https://b.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrl: 'new.kr' }, b), ['https://new.kr', 'https://b.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrl: '' }, b), ['https://b.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrl: 'a.kr' }, base([])), ['https://a.kr']);
});

test('resolvePublicUrls (c): 아무것도 안 바뀌면 그대로, 설정 전체를 다시 보내도 변화 없음', () => {
  const b = base(['https://a.kr', 'https://b.kr']);
  assert.deepEqual(resolvePublicUrls({}, b), ['https://a.kr', 'https://b.kr']);
  assert.deepEqual(resolvePublicUrls({ port: 3000 } as never, b), ['https://a.kr', 'https://b.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrls: ['https://a.kr', 'https://b.kr'], publicUrl: 'https://a.kr' }, b), ['https://a.kr', 'https://b.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrls: ['a.kr/', 'b.kr'], publicUrl: 'a.kr' }, b), ['https://a.kr', 'https://b.kr']);
});

test('resolvePublicUrls: 예전 번들이 보낸 요청 (publicUrl 수정 + 낡은 publicUrls) 은 대표만 바꾼다', () => {
  const b = base(['https://a.kr', 'https://b.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrl: 'new.kr', publicUrls: ['https://a.kr', 'https://b.kr'] }, b), ['https://new.kr', 'https://b.kr']);
});

test('검증 메시지: 형식 오류, 대소문자 무시 중복, 11개 초과 (모두 400)', () => {
  const b = base(['https://a.kr']);
  assert.throws(() => resolvePublicUrls({ publicUrls: ['https://a.kr', 'https://b<c.kr'] }, b), bad('공개 주소 형식이 올바르지 않습니다: https://b<c.kr'));
  assert.throws(() => resolvePublicUrls({ publicUrls: ['https://a b.kr'] }, b), bad('공개 주소 형식이 올바르지 않습니다: https://a b.kr'));
  assert.throws(() => resolvePublicUrls({ publicUrls: ['https://X.kr/a', 'https://x.KR/b'] }, b), bad('같은 주소가 두 번 들어 있습니다: x.kr'));
  const eleven = Array.from({ length: 11 }, (_, i) => `https://h${i}.kr`);
  assert.throws(() => resolvePublicUrls({ publicUrls: eleven }, b), bad('공개 주소는 10개까지 넣을 수 있습니다'));
  assert.deepEqual(resolvePublicUrls({ publicUrls: eleven.slice(0, 10) }, b).length, 10);
  assert.throws(() => resolvePublicUrls({ publicUrls: 5 as unknown as string[] }, b), (e: Err) => e.status === 400);
  // 대표만 바꿔 다른 항목과 같아지는 경우도 중복 400
  assert.throws(() => resolvePublicUrls({ publicUrl: 'b.kr' }, base(['https://a.kr', 'https://b.kr'])), bad('같은 주소가 두 번 들어 있습니다: b.kr'));
});

test('바뀌지 않은 예전 데이터는 검증하지 않는다 (목록이 같으면 통과)', () => {
  // 이미 저장돼 있던 값이 형식이 이상해도, 그대로 다시 보내는 한 저장은 막지 않는다
  const legacy = base(['https://a b.kr', 'https://c.kr']);
  assert.deepEqual(resolvePublicUrls({ publicUrls: ['https://a b.kr', 'https://c.kr'], publicUrl: 'https://a b.kr' }, legacy), ['https://a b.kr', 'https://c.kr']);
  assert.deepEqual(resolvePublicUrls({}, legacy), ['https://a b.kr', 'https://c.kr']);
  // 읽기 경로도 던지지 않는다
  assert.deepEqual(storedPublicUrls('https://a b.kr', ['https://a b.kr', 'https://c.kr']), ['https://a b.kr', 'https://c.kr']);
});
