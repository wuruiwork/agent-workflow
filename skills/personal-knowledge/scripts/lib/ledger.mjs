import path from 'node:path';
import { canonical, id, isObject, isSha, KBError, parse, requireThat, sha256 } from './common.mjs';
import { atomic, entries, readOptional, scoped, stat } from './files.mjs';
import { blob, head } from './git.mjs';

export function keyFor(task, current, capture, finding, index) {
  return sha256(canonical({
    project: task.project.id, task: task.pointer.taskId, package: current.packageId, attempt: current.number,
    receipt: capture.receipt.file.sha256, capture: capture.file.sha256, finding, index,
  }));
}

export function captureKeys(task, current, capture) {
  const findings = capture.input.findings.length ? capture.input.findings : [null];
  return findings.map((finding, index) => ({ finding, index, key: keyFor(task, current, capture, finding, index) }));
}

export function ledgerPath(root, project, group, key) {
  id(project, '项目');
  requireThat(isSha(key) && ['records', 'intents'].includes(group), 'INVALID_INPUT', '处理键或类别无效。');
  return scoped(root, path.join(root, 'receipts', project, group, key + '.json'), { aliases: true });
}

export function existingRecord(root, project, key, { inspect = true } = {}) {
  const bytes = readOptional(ledgerPath(root, project, 'records', key));
  if (!bytes) return null;
  const record = parse(bytes, 'UNFINISHED_WRITE');
  requireThat(isObject(record) && record.key === key && typeof record.disposition === 'string',
    'UNFINISHED_WRITE', '处理记录缺少可核的键或处置。');
  if (inspect) {
    requireThat(!publicationDamage(root, record).length, 'UNFINISHED_WRITE', '处理记录指向的发布文件缺失或摘要有变化。');
  }
  return record;
}

export function processingRecords(root, project) {
  const dir = scoped(root, path.join(root, 'receipts', id(project, '项目'), 'records'), { dirs: true });
  return entries(dir).filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
    .map(name => existingRecord(root, project, name.slice(0, -5), { inspect: false })).filter(Boolean);
}

export function publicationDamage(root, record) {
  const mismatches = [];
  for (const published of record.published ?? []) {
    requireThat(typeof published?.path === 'string' && !path.isAbsolute(published.path) &&
      /^(?:library|receipts)\//u.test(published.path) && !published.path.split('/').some(part => part === '..' || part === '.') &&
      isSha(published.sha256), 'CONFLICT', '处理记录包含无效的发布定位。');
    const file = scoped(root, path.join(root, published.path));
    const bytes = readOptional(file);
    const previous = bytes && sha256(bytes);
    if (previous !== published.sha256) mismatches.push({ ...published, file, previous });
  }
  return mismatches;
}

export function restorePublication(root, record) {
  const damage = publicationDamage(root, record);
  if (!damage.length) return;
  const library = path.join(root, 'library');
  const commit = stat(path.join(library, '.git'))?.isDirectory() && head(library);
  const copies = damage.map(expected => {
    const relative = expected.path.replace(/^library\//u, '');
    const bytes = commit && relative !== expected.path && blob(library, commit, relative);
    if (!bytes || sha256(bytes) !== expected.sha256) {
      throw new KBError('UNFINISHED_WRITE', '缺少与原处理记录摘要吻合的本地 Git 内容。');
    }
    return { ...expected, bytes };
  });
  for (const copy of copies) atomic(copy.file, copy.bytes, copy.previous);
}

export function existingIntent(root, project, key) {
  const bytes = readOptional(ledgerPath(root, project, 'intents', key));
  if (!bytes) return null;
  const intent = parse(bytes, 'UNFINISHED_WRITE');
  requireThat(isObject(intent) && intent.key === key && intent.projectId === project &&
    Array.isArray(intent.targets) && isObject(intent.record) && intent.record.key === key,
  'UNFINISHED_WRITE', '处理意图格式或摘要不匹配。');
  return intent;
}

export function allIntents(root, project) {
  const dir = scoped(root, path.join(root, 'receipts', project, 'intents'), { dirs: true, aliases: true });
  return entries(dir).filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
    .map(name => existingIntent(root, project, name.slice(0, -5))).filter(Boolean);
}
