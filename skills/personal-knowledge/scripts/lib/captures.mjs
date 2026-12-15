import path from 'node:path';
import {
  canonical, contains, fileRef, isObject, isSha, isText, jsonBytes, KBError,
  parse, recoverIssue, requireThat, sha256,
} from './common.mjs';
import { approvedPath, atomic, entries, physical, read, readOptional, readRef, scoped } from './files.mjs';
import { trulyIgnored } from './git.mjs';
import { captureConfirmation, validateInput } from './evidence.mjs';
import { activePackage, canCapture, cardUnchanged, openTask, verifiedReceipt } from './task.mjs';
import { withLock } from './registry.mjs';

export function attemptDirectory(task, current) {
  return scoped(task.cardRoot, path.join(task.directory, 'kb', current.packageId, String(current.number)),
    { dirs: true, aliases: true });
}

function captureFile(task, current, sha) {
  return scoped(task.cardRoot, path.join(attemptDirectory(task, current), sha + '.json'), { aliases: true });
}

function envelope(task, current, receipt, input) {
  return {
    schema: 1, projectId: task.project.id, taskId: task.pointer.taskId, packageId: current.packageId,
    attempt: current.number, basis: current.attempt.basis, receipt, input,
  };
}

export function checkedCapture(task, current, receipt, ref) {
  fileRef(ref);
  const target = captureFile(task, current, ref.sha256);
  requireThat(approvedPath([task.cardRoot], ref.path) === target, 'SCOPE_DENIED', '增量文件不在原尝试目录内。');
  const bytes = readRef(ref, [attemptDirectory(task, current)]).bytes;
  const document = parse(bytes);
  requireThat(isObject(document), 'INVALID_INPUT', '增量文件须包含 JSON 对象。');
  const { input, ...headers } = document;
  const { input: unused, ...expected } = envelope(task, current, receipt, input);
  requireThat(canonical(headers) === canonical(expected), 'VERSION_MISMATCH', '增量身份、版本或业务签回已变化。');
  validateInput(input, task);
  return { file: { path: target, sha256: ref.sha256 }, input, basis: current.attempt.basis, receipt };
}

function originalCaptureRefs(attempt) {
  const declared = attempt.captures ?? [];
  const dismissed = attempt.dismissedCaptures ?? [];
  requireThat(Array.isArray(declared) && Array.isArray(dismissed), 'INVALID_INPUT', '增量登记格式无效。');
  return { declared, dismissed };
}

export function observedCaptures(task, current, receipt) {
  const { attempt } = current;
  const { declared, dismissed } = originalCaptureRefs(attempt);
  const known = new Set();
  for (const item of declared) {
    const ref = fileRef(item?.file);
    requireThat(!known.has(ref.sha256), 'CONFLICT', '相同增量被重复登记。', current.packageId);
    requireThat(approvedPath([task.cardRoot], ref.path) === captureFile(task, current, ref.sha256),
      'SCOPE_DENIED', '增量登记超出原尝试目录。');
    requireThat(item.replaces === undefined || (isSha(item.replaces) && known.has(item.replaces)),
      'INVALID_INPUT', '替代登记须引用更早的增量。', current.packageId);
    known.add(ref.sha256);
  }
  for (const item of dismissed) {
    fileRef(item?.file);
    requireThat(isText(item.reason) && !known.has(item.file.sha256),
      'CONFLICT', '增量的有效登记和撤回记录重叠。', current.packageId);
    const ref = checkedCapture(task, current, receipt, item.file).file;
    readRef(item.basis, task.evidenceRoots);
    known.add(ref.sha256);
  }
  const unregisteredCaptures = [];
  const issues = [];
  for (const name of entries(attemptDirectory(task, current))) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    const sha = name.slice(0, -5);
    if (known.has(sha)) continue;
    try {
      const file = checkedCapture(task, current, receipt, { path: captureFile(task, current, sha), sha256: sha });
      unregisteredCaptures.push(file.file);
    } catch (error) {
      issues.push(recoverIssue(error));
    }
  }
  if (unregisteredCaptures.length) issues.push(new KBError('UNREGISTERED_CAPTURE', '有可核的增量尚未登记。', current.packageId).issue);
  if (!attempt.activeCapture && declared.length) {
    issues.push(new KBError('CONFIRMATION_REQUIRED', '增量历史中没有指定当前有效摘要。', current.packageId).issue);
  }
  return { declared, unregisteredCaptures, issues };
}

export function currentCapture(task, current, receipt, declarations) {
  const active = current.attempt.activeCapture;
  if (active === undefined || active === null) return null;
  requireThat(isSha(active), 'INVALID_INPUT', '有效增量摘要格式无效。', current.packageId);
  const declared = declarations.find(item => item.file.sha256 === active);
  requireThat(declared, 'UNREGISTERED_CAPTURE', '当前增量缺登记。', current.packageId);
  requireThat(declared === declarations.at(-1), 'VERSION_MISMATCH', '有效摘要未指向最近登记的增量。', current.packageId);
  if (declarations.length > 1) {
    requireThat(declared.replaces === declarations.at(-2).file.sha256,
      'VERSION_MISMATCH', '当前增量缺少与上一份有效增量的替代关联。', current.packageId);
  }
  const file = checkedCapture(task, current, receipt, declared.file);
  const confirmation = captureConfirmation(task, current, declared, active);
  return { ...file, declared, confirmation };
}

export function capture(kbRoot, args) {
  const task = openTask(kbRoot, { card: args.card });
  requireThat(!task.legacy, 'LEGACY_CARD', '须补可证实的知识兼容段。');
  canCapture(task);
  const current = activePackage(task, args.package);
  requireThat(current.number === args.attempt, 'VERSION_MISMATCH', '只能为有效尝试追加增量。', args.package);
  const receipt = verifiedReceipt(task, current);
  const source = approvedPath(task.evidenceRoots, args.input);
  requireThat(contains(task.directory, source) && source !== task.target, 'SCOPE_DENIED', '输入须来自原任务获准材料。');
  const input = validateInput(parse(read(source)), task);
  const bytes = jsonBytes(JSON.parse(canonical(envelope(task, current, receipt, input))));
  const sha = sha256(bytes);
  const file = captureFile(task, current, sha);
  return withLock(kbRoot, () => {
    const fresh = cardUnchanged(task);
    canCapture(fresh);
    verifiedReceipt(fresh, activePackage(fresh, args.package));
    validateInput(input, fresh);
    if (task.carrier) requireThat(trulyIgnored(task.cardRoot, file), 'SCOPE_DENIED', '增量目标须被 Git 忽略。');
    const previous = readOptional(file);
    requireThat(!previous || sha256(previous) === sha, 'CONFLICT', '增量已存在且摘要不符。');
    if (!previous) atomic(file, bytes);
    return { capture: { path: physical(file), sha256: sha }, disposition: previous ? 'replayed' : 'created' };
  });
}
