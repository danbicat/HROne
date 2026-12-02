import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomToken, sha256 } from '../../lib/crypto.ts';
import { HttpError } from '../../lib/util.ts';

const CODE_PREFIX = 'HRX1.';
const MAGIC = 'HRONEX01';
const ALG = 'aes-256-gcm';
const IV_LEN = 12;
const HEADER = MAGIC.length + IV_LEN; // 20
const TAG_LEN = 16;
const BAD_FILE = '이전 코드가 맞지 않거나 파일이 손상되었습니다';
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;

/** 이전 코드 만들기: `HRX1.` + base64url(`${baseUrl}|${secret}`) */
export function makeCode(baseUrl: string, secret: string): string {
  return CODE_PREFIX + Buffer.from(`${baseUrl}|${secret}`, 'utf8').toString('base64url');
}

/** 이전 코드 풀기. 형식이 틀리면 400 */
export function parseCode(text: string): { baseUrl: string; secret: string } {
  const bad = () => new HttpError(400, '이전 코드 형식이 아닙니다');
  const s = text.trim();
  if (!s.startsWith(CODE_PREFIX)) throw bad();
  const body = s.slice(CODE_PREFIX.length);
  if (!BASE64URL_RE.test(body)) throw bad();
  const decoded = Buffer.from(body, 'base64url').toString('utf8');
  const at = decoded.lastIndexOf('|');
  if (at < 0) throw bad();
  const baseUrl = decoded.slice(0, at);
  const secret = decoded.slice(at + 1);
  if (!/^https?:\/\/\S+$/.test(baseUrl)) throw bad();
  if (!SECRET_RE.test(secret)) throw bad();
  return { baseUrl, secret };
}

/** 한 번용 비밀 (base64url 43자) */
export function newSecret(): string {
  return randomToken(32);
}

/** A 가 비밀 대신 저장하는 해시. 받는 쪽 Bearer 로 행을 찾는다 */
export function authHash(secret: string): string {
  return sha256('hrone-transfer-auth:' + secret);
}

/** 번들 암호화 키 (32 바이트) */
export function bundleKey(secret: string): Buffer {
  return crypto.createHash('sha256').update('hrone-transfer-key:' + secret).digest();
}

/** 스트림을 `.hrx` 번들로 암호화해 쓴다. 파일 크기를 돌려준다 */
export async function encryptToFile(src: Readable, file: string, key: Buffer): Promise<number> {
  const iv = crypto.randomBytes(IV_LEN);
  fs.writeFileSync(file, Buffer.concat([Buffer.from(MAGIC, 'ascii'), iv]), { mode: 0o600 });
  const cipher = crypto.createCipheriv(ALG, key, iv);
  try {
    await pipeline(src, cipher, fs.createWriteStream(file, { flags: 'a' }));
    fs.appendFileSync(file, cipher.getAuthTag());
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  fs.chmodSync(file, 0o600);
  return fs.statSync(file).size;
}

/** `.hrx` 번들을 풀어 outFile 에 쓴다. 실패하면 outFile 을 지우고 에러를 던진다 */
export async function decryptFile(file: string, key: Buffer, outFile: string): Promise<void> {
  try {
    const size = fs.statSync(file).size;
    // 암호문이 최소 1 바이트는 있어야 한다 (tar 는 항상 1024 바이트 이상)
    if (size <= HEADER + TAG_LEN) throw new Error(BAD_FILE);
    const head = Buffer.alloc(HEADER);
    const tag = Buffer.alloc(TAG_LEN);
    const fh = await fs.promises.open(file, 'r');
    try {
      await fh.read(head, 0, HEADER, 0);
      await fh.read(tag, 0, TAG_LEN, size - TAG_LEN);
    } finally {
      await fh.close();
    }
    if (head.subarray(0, MAGIC.length).toString('ascii') !== MAGIC) throw new Error(BAD_FILE);
    const decipher = crypto.createDecipheriv(ALG, key, head.subarray(MAGIC.length, HEADER));
    decipher.setAuthTag(tag);
    await pipeline(
      fs.createReadStream(file, { start: HEADER, end: size - TAG_LEN - 1 }),
      decipher,
      fs.createWriteStream(outFile, { mode: 0o600 }),
    );
  } catch {
    fs.rmSync(outFile, { force: true });
    throw new Error(BAD_FILE);
  }
}
