import { createHash } from 'node:crypto';
import path from 'node:path';

const exitCodes = { INVALID_INPUT: 2, SCOPE_DENIED: 1, IO_ERROR: 1 };
export const exitFor = code => exitCodes[code] ?? 3;
export class KBError extends Error {
  constructor(code, message, ref) {
    super(message);
    this.issue = ref === undefined ? { code, message } : { code, message, ref };
    this.exitCode = exitFor(code);
  }
}

export function requireThat(condition, code, message, ref) {
  if (!condition) throw new KBError(code, message, ref);
}

export function recoverIssue(error) {
  if (error instanceof KBError && error.exitCode === 3) return error.issue;
  throw error;
}

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isCommit = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isText = value => typeof value === 'string' && value.trim().length > 0;
export const texts = items => Array.isArray(items) && items.every(isText);
export const integer = value => Number.isSafeInteger(value) && value > 0;
export const own = (value, key) => Object.hasOwn(value, key) ? value[key] : undefined;
export const stableCompare = (left, right) => left < right ? -1 : Number(left > right);
export const normalized = value => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');

export function jsonBytes(value) {
  return Buffer.from(JSON.stringify(value, null, 2) + '\n');
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!isObject(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export function decode(bytes, code = 'INVALID_INPUT') {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new KBError(code, '文件须使用有效的 UTF-8。');
  }
}

export function parse(bytes, code = 'INVALID_INPUT') {
  try {
    return JSON.parse(decode(bytes, code));
  } catch {
    throw new KBError(code, '文件须包含有效的 UTF-8 JSON。');
  }
}

export function absolute(value, code = 'INVALID_INPUT') {
  requireThat(typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0') &&
    !value.split(path.sep).some(segment => segment === '..' || segment === '.'), code, '路径须为绝对路径且无穿越段。');
  return path.normalize(value);
}

export function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function id(value, label) {
  requireThat(isId(value), 'INVALID_INPUT', `${label} 须为 1–80 个 ASCII 字母、数字、下划线或连字符。`);
  return value;
}

export function fileRef(ref) {
  requireThat(isObject(ref) && isSha(ref.sha256), 'INVALID_INPUT', '文件引用须包含路径和小写 SHA-256。');
  absolute(ref.path);
  return { path: ref.path, sha256: ref.sha256 };
}
