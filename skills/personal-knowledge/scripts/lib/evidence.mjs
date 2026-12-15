import path from 'node:path';
import {
  canonical, contains, decode, fileRef, id, integer, isCommit, isObject, isSha, isText,
  KBError, normalized, own, parse, requireThat, texts,
} from './common.mjs';
import { readRef } from './files.mjs';
import { blob, git, gitPath, head } from './git.mjs';

export const evidenceTypes = new Set([
  'code', 'decision', 'offline_test', 'isolated_sample', 'historical_field', 'deployment', 'runtime',
  'field_acceptance', 'external_ref',
]);
export const visibilities = new Set(['task', 'project', 'personal', 'shared']);
const historical = new Set(['historical_field', 'isolated_sample', 'decision', 'offline_test']);
const timestamp = value => typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) &&
  Number.isFinite(Date.parse(value));

export function sourceLocator(source) {
  requireThat(isObject(source) && evidenceTypes.has(source.type) && timestamp(source.checkedAt) &&
    isObject(source.locator), 'INVALID_INPUT', '证据须有支持的类型、定位和 RFC 3339 核查日期。');
  const locator = source.locator;
  if (source.type === 'external_ref') {
    requireThat(isText(locator.pointer ?? locator.id ?? locator.url) && isText(locator.status ?? locator.permission),
      'INVALID_INPUT', '企业来源须有获准指针和核验状态。');
    return 'external';
  }
  if (typeof locator.component === 'string') {
    id(locator.component, '证据组件');
    gitPath(locator.path);
    requireThat(isCommit(locator.commit) && (isText(locator.anchor) || integer(locator.anchor)),
      'INVALID_INPUT', 'Git 证据须含完整提交及行号或符号定位。');
    return 'git';
  }
  fileRef(locator.file ?? locator);
  requireThat(locator.anchor === undefined || isText(locator.anchor) || integer(locator.anchor),
    'INVALID_INPUT', '文件证据的定位无效。');
  return 'file';
}

export function minimalSource(source) {
  const { type, checkedAt, locator } = source;
  if (sourceLocator(source) === 'git') {
    const { component, commit, path, anchor } = locator;
    return { type, checkedAt, locator: { component, commit, path, anchor } };
  }
  const file = fileRef(locator.file ?? locator);
  return { type, checkedAt, locator: locator.anchor === undefined ? file : { file, anchor: locator.anchor } };
}

function anchorPresent(bytes, anchor) {
  if (anchor === undefined) return true;
  const line = integer(anchor) ? anchor : typeof anchor === 'string' && /^L?[1-9][0-9]*(?:[-:]L?[1-9][0-9]*)?$/u.test(anchor)
    ? Number(anchor.match(/[1-9][0-9]*$/u)[0]) : null;
  let content;
  try {
    content = decode(bytes, 'EVIDENCE_UNAVAILABLE');
  } catch {
    return false;
  }
  return line === null ? content.includes(anchor) : line <= content.split(/\r?\n/u).length;
}

export function evidenceAt(task, source, { current = false, observed } = {}) {
  const format = sourceLocator(source);
  if (format === 'external') {
    // The local CLI has no enterprise connector with an independently verified
    // current permission. A stored permission claim cannot grant read access.
    return null;
  }
  const locator = source.locator;
  if (format === 'file') {
    try {
      const file = readRef(locator.file ?? locator, task.evidenceRoots);
      return anchorPresent(file.bytes, locator.anchor) ? source : null;
    } catch (error) {
      if (error instanceof KBError && error.issue.code !== 'IO_ERROR') return null;
      throw error;
    }
  }
  const component = own(task.components, locator.component);
  requireThat(component && component.gitCommonDir && task.evidenceRoots.some(root =>
    contains(root, path.join(component.worktree, locator.path))), 'SCOPE_DENIED', '证据超出任务获准范围。');
  const bytes = blob(component.worktree, locator.commit, locator.path);
  if (!bytes || !anchorPresent(bytes, locator.anchor)) return null;
  if (current && !historical.has(source.type)) {
    const checkout = observed?.gitCommonDir === component.gitCommonDir ? observed.worktree : component.worktree;
    const currentCommit = head(checkout);
    if (!currentCommit) return null;
    if (currentCommit !== locator.commit && !blob(checkout, currentCommit, locator.path)?.equals(bytes)) return null;
    if (!git(checkout, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ':(literal)' + locator.path],
      { missing: true })) return null;
  }
  return source;
}

export function checkedSources(task, sources, options) {
  const found = [];
  for (const source of sources) {
    const verified = evidenceAt(task, source, options);
    if (!verified) return null;
    found.push(minimalSource(verified));
  }
  return found.length ? found : null;
}

// Metadata keeps safe symbols and numeric anchors. Other text stays at its
// original source, where a line number can still locate it.
export function longSource(task, source, safeText) {
  if (sourceLocator(source) !== 'git') return source;
  const locator = source.locator;
  if (!safeText([locator.component, locator.path])) return null;
  if (portableAnchor(locator.anchor, safeText)) return source;
  const bytes = blob(own(task.components, locator.component).worktree, locator.commit, locator.path);
  if (!bytes) return null;
  const text = decode(bytes, 'EVIDENCE_UNAVAILABLE');
  const offset = text.indexOf(locator.anchor);
  if (offset === -1) return null;
  const line = text.slice(0, offset).split('\n').length;
  return { ...source, locator: { ...locator, anchor: line } };
}

export function portableAnchor(anchor, safeText) {
  return integer(anchor) || (/^[\p{L}\p{N}_.$-]{1,80}$/u.test(anchor) && safeText([anchor]));
}

export function validateFinding(item) {
  requireThat(isObject(item) && isText(item.topic) && isText(item.summary) && texts(item.keywords) &&
    texts(item.conditions) && texts(item.counterexamples) && texts(item.invalidWhen) && texts(item.acceptanceIds) &&
    isObject(item.appliesTo) && texts(item.appliesTo.versions) && item.appliesTo.versions.length > 0 &&
    isText(item.appliesTo.environment) && (item.appliesTo.runtimeCheck === undefined || isText(item.appliesTo.runtimeCheck)) &&
    visibilities.has(item.proposedVisibility) && Array.isArray(item.sources) && item.sources.length > 0,
  'INVALID_INPUT', '每条发现须有结论、边界、验收、适用版本、证据和拟保存范围。');
  item.sources.forEach(sourceLocator);
  if (item.supersedes !== undefined) requireThat(isObject(item.supersedes) && id(item.supersedes.id, '被替代条目') &&
    integer(item.supersedes.revision), 'INVALID_INPUT', '替代关系须引用准确的条目和修订。');
  return item;
}

export function validateInput(input, task) {
  requireThat(isObject(input) && (input.kind === 'findings' || input.kind === 'no_new') &&
    Array.isArray(input.used) && Array.isArray(input.findings) && (input.kind === 'no_new') === !input.findings.length,
  'INVALID_INPUT', '增量须指定 findings 或 no_new，并包含 used 和对应的 findings 数组。');
  for (const item of input.used) {
    requireThat(isObject(item) && id(item.id, '已引用条目') && integer(item.revision),
      'INVALID_INPUT', '已引用条目须包含编号和修订。');
  }
  for (const finding of input.findings) {
    validateFinding(finding);
    requireThat(finding.acceptanceIds.every(item => task.knowledge.versions.acceptanceIds.includes(item)),
      'VERSION_MISMATCH', '发现关联了当前需求版本之外的验收编号。');
    for (const source of finding.sources) {
      if (sourceLocator(source) !== 'file') continue;
      const ref = source.locator.file ?? source.locator;
      // This verifies the permitted path even when a temporary artifact is gone.
      try {
        readRef(ref, task.evidenceRoots);
      } catch (error) {
        if (!(error instanceof KBError) || error.exitCode !== 3) throw error;
      }
    }
    for (const source of finding.sources) {
      if (sourceLocator(source) === 'git') evidenceAt(task, source);
    }
  }
  return input;
}

function hasCheckedData(value) {
  return isObject(value) && typeof value.captureSha256 === 'string';
}

export function captureConfirmation(task, current, declared, captureSha) {
  const confirmation = declared.confirmation;
  requireThat(isObject(confirmation) && isText(confirmation.turnId) && isObject(confirmation.file),
    'CONFIRMATION_REQUIRED', '原负责人尚未确认当前增量。', current.packageId);
  let bytes;
  try {
    bytes = readRef(confirmation.file, task.evidenceRoots, { missing: 'CONFIRMATION_REQUIRED', mismatch: 'CONFIRMATION_REQUIRED' }).bytes;
  } catch (error) {
    if (error instanceof KBError && error.issue.code === 'INVALID_INPUT') {
      throw new KBError('CONFIRMATION_REQUIRED', '原负责人确认缺可核的文件摘要。', current.packageId);
    }
    throw error;
  }
  const message = decode(bytes);
  if (message.trimStart().startsWith('{')) {
    const check = parse(bytes, 'CONFIRMATION_REQUIRED');
    requireThat(hasCheckedData(check) && check.captureSha256 === captureSha && check.packageId === current.packageId &&
      check.attempt === current.number && check.hostId === current.attempt.hostId && check.threadId === current.attempt.threadId,
    'CONFIRMATION_REQUIRED', '确认正文与增量摘要或原负责人不匹配。', current.packageId);
  } else {
    const digests = message.match(/(?<![a-fA-F0-9])[a-f0-9]{64}(?![a-fA-F0-9])/gu) ?? [];
    requireThat(digests.includes(captureSha), 'CONFIRMATION_REQUIRED', '确认原文未定位当前增量摘要。', current.packageId);
  }
  return { turnId: confirmation.turnId, file: fileRef(confirmation.file) };
}

export function checkedScope(task, declared, captureSha) {
  if (!declared.scopeReview) return null;
  try {
    const review = parse(readRef(declared.scopeReview, task.evidenceRoots).bytes);
    if (!isObject(review) || review.captureSha256 !== captureSha || review.redacted !== true || !isText(review.reason) ||
      !texts(review.visibility) || !review.visibility.every(value => visibilities.has(value)) ||
      !isObject(review.authorization) || canonical(fileRef(review.authorization)) !== canonical(fileRef(task.approval))) return null;
    return review;
  } catch (error) {
    if (error instanceof KBError && error.issue.code !== 'SCOPE_DENIED') return null;
    throw error;
  }
}

export function factScope(finding) {
  return {
    topic: normalized(finding.topic),
    conditions: [...new Set(finding.conditions.map(normalized))].sort(),
    versions: [...new Set(finding.appliesTo.versions.map(normalized))].sort(),
    environment: normalized(finding.appliesTo.environment),
  };
}

export function sameFact(left, right) {
  return canonical(factScope(left)) === canonical(factScope(right)) && normalized(left.summary) === normalized(right.summary);
}

export function sameTopic(left, right) {
  return normalized(left.topic) === normalized(right.topic);
}

export function overlapsFact(left, right) {
  return overlapsScopes(factScope(left), factScope(right));
}

export function overlapsScopes(a, b) {
  return a.topic === b.topic && a.environment === b.environment &&
    ((!a.versions.length && !b.versions.length) || a.versions.some(version => b.versions.includes(version))) &&
    (a.conditions.every(condition => b.conditions.includes(condition)) || b.conditions.every(condition => a.conditions.includes(condition)));
}

export function unique(items) {
  return [...new Map(items.map(item => [canonical(item), item])).values()];
}

export function validRevision(value) {
  return isObject(value) && typeof value.id === 'string' && integer(value.revision) &&
    isSha(value.bodySha256) && isObject(value.appliesTo) && texts(value.appliesTo.versions) &&
    isText(value.topic) && isText(value.summary) && texts(value.keywords) && texts(value.conditions) &&
    texts(value.counterexamples) && texts(value.invalidWhen);
}
