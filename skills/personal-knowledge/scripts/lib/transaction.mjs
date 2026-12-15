import path from 'node:path';
import {
  contains, isObject, isSha, jsonBytes, KBError, parse, requireThat, sha256,
} from './common.mjs';
import { atomic, drop, makeDirs, readOptional, scoped } from './files.mjs';
import { commitLibrary, libraryRepo } from './git.mjs';
import { ledgerPath } from './ledger.mjs';

export function faultAt(phase, allowInjection) {
  if (allowInjection && process.env.KB_TEST_FAIL_AT === phase) {
    throw new KBError(phase === 'before-index' ? 'INDEX_STALE' : 'UNFINISHED_WRITE', `隔离测试在 ${phase} 中断。`);
  }
}

export function target(root, kind, file, bytes) {
  const existing = readOptional(file);
  return {
    kind, path: path.relative(root, file), before: existing && sha256(existing),
    sha256: sha256(bytes), content: bytes.toString('base64'),
  };
}

function targetPath(root, intent, item) {
  const safeId = '[A-Za-z0-9_-]{1,80}';
  const suffix = '(?:md|json)';
  const filename = `[1-9][0-9]*\\.${suffix}`;
  const rev = new RegExp(`^(?:library/(?:projects/${safeId}/|personal/|shared/${safeId}/)|receipts/${safeId}/tasks/${safeId}/)${safeId}/${filename}$`, 'u');
  const origin = new RegExp(`^receipts/(?:${safeId}/origins/|personal-sources/|shared-sources/${safeId}/)${safeId}/[1-9][0-9]*\\.json$`, 'u');
  const ownLibrary = path.join(root, 'library', 'projects', intent.projectId);
  const ownReceipts = path.join(root, 'receipts', intent.projectId);
  const pending = path.join(root, 'pending', intent.projectId, intent.key + '.json');
  const file = scoped(root, path.join(root, item.path), { aliases: true });
  const specialLibrary = contains(path.join(root, 'library', 'shared'), file) ||
    contains(path.join(root, 'library', 'personal'), file);
  const specialOrigin = contains(path.join(root, 'receipts', 'shared-sources'), file) ||
    contains(path.join(root, 'receipts', 'personal-sources'), file);
  const allowed = item.kind === 'pending' ? file === pending : item.kind === 'origin'
    ? origin.test(item.path) && (specialOrigin || contains(ownReceipts, file))
    : rev.test(item.path) &&
      (specialLibrary || contains(ownReceipts, file) || contains(ownLibrary, file)) &&
      ((item.kind === 'body' && path.extname(file) === '.md') || (item.kind === 'metadata' && path.extname(file) === '.json'));
  requireThat(allowed && !item.path.split(path.sep).some(segment => segment === '..' || segment === '.') &&
    !path.isAbsolute(item.path) && (item.before === null || isSha(item.before)) && isSha(item.sha256) &&
    typeof item.content === 'string', 'SCOPE_DENIED', '处理意图记录了未授权的发布目标。');
  const bytes = Buffer.from(item.content, 'base64');
  requireThat(sha256(bytes) === item.sha256, 'CONFLICT', '处理意图中的目标摘要不符。');
  return { ...item, file, bytes };
}

function validatedTargets(root, intent) {
  const targets = intent.targets.map(item => {
    requireThat(isObject(item) && typeof item.path === 'string', 'CONFLICT', '处理意图缺目标路径。');
    return targetPath(root, intent, item);
  });
  const byPath = new Map(targets.map(item => [item.file, item]));
  requireThat(byPath.size === targets.length, 'CONFLICT', '处理意图含有重复写入目标。');
  for (const item of targets) {
    if (item.kind !== 'metadata') continue;
    const metadata = parse(item.bytes, 'UNFINISHED_WRITE');
    const body = byPath.get(item.file.slice(0, -5) + '.md');
    requireThat(body?.kind === 'body' && body.sha256 === metadata?.bodySha256, 'CONFLICT', '目标正文与元数据摘要不符。');
  }
  return targets;
}

function applyTarget(item) {
  const actual = readOptional(item.file);
  const sha = actual && sha256(actual);
  if (sha === item.sha256) return;
  requireThat(sha === item.before, 'CONFLICT', '处理意图的旧版与目标摘要均不匹配。');
  atomic(item.file, item.bytes, item.before);
}

export function runIntent(root, intent, { allowInjection, validate }) {
  const file = ledgerPath(root, intent.projectId, 'intents', intent.key);
  const processed = ledgerPath(root, intent.projectId, 'records', intent.key);
  const targets = validatedTargets(root, intent);
  const bytes = jsonBytes(intent);
  const existing = readOptional(file);
  requireThat(!existing || sha256(existing) === sha256(bytes), 'CONFLICT', '持续处理意图与本次请求不符。');
  const currentRecord = readOptional(processed);
  const resolved = jsonBytes(intent.record);
  requireThat(!currentRecord || sha256(currentRecord) === sha256(resolved) ||
    sha256(currentRecord) === intent.recordBefore, 'CONFLICT', '处理记录与旧版和预期结果均不符。');
  validate();
  // Check all targets before altering any of them, including partial states on replay.
  for (const item of targets) {
    const actual = readOptional(item.file);
    const sha = actual && sha256(actual);
    requireThat(sha === item.before || sha === item.sha256, 'CONFLICT', '处理意图的旧版与目标摘要均不匹配。');
  }
  const library = path.join(root, 'library');
  const publish = targets.filter(item => contains(library, item.file)).map(item => path.relative(library, item.file));
  if (publish.length) {
    makeDirs(library);
    libraryRepo(library);
  }
  if (!existing) atomic(file, bytes);
  faultAt('after-intent', allowInjection);
  for (const item of targets.filter(item => item.kind === 'body')) applyTarget(item);
  if (targets.some(item => item.kind === 'body')) faultAt('after-body', allowInjection);
  for (const item of targets.filter(item => item.kind === 'origin' || item.kind === 'pending')) applyTarget(item);
  validate();
  for (const item of targets.filter(item => item.kind === 'metadata')) applyTarget(item);
  if (targets.some(item => item.kind === 'metadata')) faultAt('after-publish', allowInjection);
  if (publish.length) commitLibrary(library, publish, path.dirname(file));
  if (!currentRecord || sha256(currentRecord) !== sha256(resolved)) {
    atomic(processed, resolved, currentRecord && sha256(currentRecord));
  }
  faultAt('after-record', allowInjection);
  drop(file);
  return intent.record;
}
