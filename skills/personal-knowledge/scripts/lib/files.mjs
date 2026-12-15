import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { absolute, contains, fileRef, KBError, parse, requireThat, sha256, stableCompare } from './common.mjs';

export function stat(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function physical(file) {
  file = absolute(file);
  if (stat(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  return path.join(physical(parent), path.basename(file));
}

export function realDirectory(file) {
  file = absolute(file);
  requireThat(stat(file)?.isDirectory(), 'SCOPE_DENIED', '目录不存在或目录映射不符合授权。');
  return physical(file);
}

function checkAlias(parent, name) {
  if (!stat(parent)) return;
  const equivalent = fs.readdirSync(parent).find(item =>
    item !== name && item.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase());
  requireThat(!equivalent, 'CONFLICT', '路径存在大小写或 Unicode 规范化别名。');
}

export function scoped(root, file, { dirs = false, aliases = false } = {}) {
  const target = absolute(file, 'SCOPE_DENIED');
  requireThat(contains(root, target), 'SCOPE_DENIED', '路径超出获准范围。');
  const relative = path.relative(root, target);
  let candidate = root;
  if (!relative) return candidate;
  const parts = relative.split(path.sep);
  for (const [index, part] of parts.entries()) {
    if (aliases) checkAlias(candidate, part);
    candidate = path.join(candidate, part);
    const info = stat(candidate);
    if (!info) continue;
    const directory = dirs || index < parts.length - 1;
    requireThat(directory ? info.isDirectory() : info.isFile(), 'SCOPE_DENIED', '路径类型不符合要求。');
    requireThat(info.isDirectory() || info.nlink === 1, 'SCOPE_DENIED', '路径类型不符合要求。');
  }
  return target;
}

// Canonicalize aliases to the approved root only. Descendants must stay on the
// lexical path and are checked without following links.
export function approvedPath(roots, input) {
  const file = absolute(input, 'SCOPE_DENIED');
  for (const root of roots) {
    if (contains(root, file)) return scoped(root, file);
    let ancestor = path.dirname(file);
    while (ancestor !== path.dirname(ancestor)) {
      if (stat(ancestor)?.isDirectory() && physical(ancestor) === root) {
        return scoped(root, path.join(root, path.relative(ancestor, file)));
      }
      ancestor = path.dirname(ancestor);
    }
  }
  throw new KBError('SCOPE_DENIED', '路径超出获准范围。');
}

export function read(file, { allowLinked = false } = {}) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags);
  try {
    const info = fs.fstatSync(fd);
    requireThat(info.isFile() && (allowLinked || info.nlink === 1), 'SCOPE_DENIED', '路径类型不符合要求。');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readOptional(file, options) {
  try {
    return read(file, options);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function entries(dir) {
  const info = stat(dir);
  if (!info) return [];
  requireThat(info.isDirectory(), 'SCOPE_DENIED', '路径类型不符合要求。');
  return fs.readdirSync(dir).sort(stableCompare);
}

export function readRef(ref, roots, { missing = 'EVIDENCE_UNAVAILABLE', mismatch = 'VERSION_MISMATCH' } = {}) {
  fileRef(ref);
  const file = approvedPath(roots, ref.path);
  const bytes = readOptional(file);
  requireThat(bytes, missing, '所需回执或证据文件不可复读。');
  requireThat(sha256(bytes) === ref.sha256, mismatch, '文件实际摘要与记录不一致。');
  return { file, bytes };
}

export function syncDirectory(dir) {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function makeDirs(dir) {
  if (stat(dir)?.isDirectory()) return;
  makeDirs(path.dirname(dir));
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDirectory(path.dirname(dir));
  } catch (error) {
    if (error.code !== 'EEXIST' || !stat(dir)?.isDirectory()) throw error;
  }
}

export function atomic(file, bytes, expected = null) {
  makeDirs(path.dirname(file));
  const temp = path.join(path.dirname(file), `.tmp-${randomUUID()}`);
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    const current = readOptional(file);
    requireThat((current && sha256(current)) === expected, 'CONFLICT', '写入目标的实际摘要已变更。');
    fs.renameSync(temp, file);
    syncDirectory(path.dirname(file));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (stat(temp)) fs.unlinkSync(temp);
  }
}

export function drop(file) {
  fs.unlinkSync(file);
  syncDirectory(path.dirname(file));
}
