import path from 'node:path';
import {
  canonical, isId, jsonBytes, KBError, parse, requireThat, sha256,
} from './common.mjs';
import { readOptional, readRef, scoped } from './files.mjs';
import { inspectTask } from './audit.mjs';
import { captureConfirmation, checkedScope, checkedSources, factScope, longSource, overlapsFact, overlapsScopes,
  sameFact, sameTopic, unique } from './evidence.mjs';
import { allIntents, existingIntent, existingRecord, keyFor, ledgerPath, publicationDamage, restorePublication } from './ledger.mjs';
import { disputedRevisions, entryContents, entryFiles, latestEntries, originOf, personalGrant, safeLocator,
  safeLongText, sharedProjection } from './library.mjs';
import { withLock } from './registry.mjs';
import { updateIndex } from './search.mjs';
import { activePackage, canCapture, cardUnchanged, openTask, verifiedReceipt } from './task.mjs';
import { runIntent, target } from './transaction.mjs';

export const publicRecord = ({ key, disposition, id, revision, reason }) => ({ key, disposition, id, revision, reason });

function record(key, disposition, reason, id = null, revision = null) {
  return { key, disposition, id, revision, reason };
}

function safeFact(finding) {
  return safeLongText([finding.topic, finding.summary, ...finding.keywords, ...finding.conditions,
    ...finding.counterexamples, ...finding.invalidWhen, ...finding.acceptanceIds, ...finding.appliesTo.versions,
    finding.appliesTo.environment, finding.appliesTo.runtimeCheck ?? '']);
}

function revisionPlan(task, visibility, owner, finding, group, existing, key, reason) {
  const root = task.kbRoot;
  const taskId = task.pointer.taskId;
  const previous = existing?.metadata;
  const previousOrigin = existing ? originOf(existing) : null;
  const same = previous && !finding.supersedes && sameFact(previous, finding);
  const oldGroups = same && Array.isArray(previousOrigin?.groups) ? previousOrigin.groups : [];
  if (previous && oldGroups.some(item => item.key === key)) {
    return { targets: [], entry: previous, reason: '已有核对一致的修订，补处理记录。' };
  }
  const groups = [...oldGroups, group];
  const entryId = previous?.id ?? `kb-${sha256(canonical({
    owner, visibility, task: visibility === 'task' ? taskId : null, scope: factScope(finding), summary: finding.summary,
  })).slice(0, 40)}`;
  const revision = (previous?.revision ?? 0) + 1;
  const supersedes = previous ? { id: previous.id, revision: previous.revision, reason } : null;
  const files = entryFiles(root, visibility, owner, taskId, entryId, revision);
  requireThat(!readOptional(files.metadata) && !readOptional(files.body) && !readOptional(files.origin),
    'CONFLICT', '下一个修订已占用，须先核对未完成处理。');
  const combined = unique(groups.flatMap(item => item.sources));
  const origin = jsonBytes({ groups });
  const content = entryContents(finding, {
    id: entryId, revision, visibility, sources: combined,
    receipts: groups.map(item => ({ key: item.key })), supersedes, verifiedAt: new Date().toISOString(),
    originSha256: sha256(origin),
  });
  return {
    entry: { id: entryId, revision },
    targets: [
      target(root, 'body', files.body, content.body),
      target(root, 'origin', files.origin, origin),
      target(root, 'metadata', files.metadata, content.metadata),
    ],
    reason, scope: reservation(visibility, owner, finding, taskId),
  };
}

function pendingPlan(task, item, capture, reason, conflicts = []) {
  const { root, projectId } = { root: task.kbRoot, projectId: task.project.id };
  const first = conflicts[0];
  const allowed = task.authorization.candidate && !item.finding.sources.some(source => source.type === 'external_ref');
  const result = record(item.key, first ? 'conflict' : allowed ? 'candidate' : 'deferred', reason,
    first?.id ?? null, first?.revision ?? null);
  if (!allowed) return { targets: [], result };
  const file = scoped(root, path.join(root, 'pending', projectId, item.key + '.json'), { aliases: true });
  return {
    targets: [target(root, 'pending', file, jsonBytes({
      key: item.key, state: first ? 'needs_review' : 'candidate', reason, source: capture.file,
      ...(first ? { conflictingRevisions: conflicts } : {}), finding: item.finding,
    }))],
    result,
  };
}

function revisionRef(entry) {
  return { id: entry.metadata.id, revision: entry.metadata.revision };
}

function revisionAt(view, reference) {
  return view && reference && view.entries.find(entry =>
    entry.metadata.state === 'verified' && entry.metadata.id === reference.id &&
    entry.metadata.revision === reference.revision && sameTopic(entry.metadata, view.fact));
}

function relatedRevision(privateView, sharedView, privateReplacement, sharedReplacement) {
  if (privateReplacement && sharedView) {
    const target = revisionRef(privateReplacement);
    return sharedView.entries.find(entry => originOf(entry)?.groups?.some(item =>
      item.projectRevision?.id === target.id && item.projectRevision.revision === target.revision));
  }
  if (sharedReplacement && privateView) {
    const groups = originOf(sharedReplacement)?.groups ?? [];
    for (const group of [...groups].reverse()) {
      const match = revisionAt(privateView, group.projectRevision);
      if (match) return match;
    }
  }
  return null;
}

function assessView(task, item, view, replacement) {
  const { visibility, owner, fact } = view;
  const entries = view.entries.filter(entry => entry.metadata.state === 'verified');
  const committed = entries.find(entry => originOf(entry)?.groups?.some(group => group.key === item.key));
  if (committed) return { view, committed };
  const different = entries.filter(entry => entry !== replacement &&
    overlapsFact(entry.metadata, fact) && !sameFact(entry.metadata, fact));
  if (different.length) {
    return { view, conflicts: different.map(entry => ({ ...revisionRef(entry), scope: { visibility, owner } })) };
  }
  if (replacement) return { view, target: replacement, replaces: revisionRef(replacement) };
  const duplicate = entries.find(entry => sameFact(entry.metadata, fact));
  if (duplicate) {
    const ref = revisionRef(duplicate);
    const disputed = disputedRevisions(task.kbRoot, task.project, new Map(), [{ visibility, owner }])
      .some(item => item.id === ref.id && item.revision === ref.revision);
    return { view, target: duplicate, disputed };
  }
  return { view };
}

function planFinding(task, current, capture, item, review) {
  const { finding, key } = item;
  if (!finding) return { targets: [], result: record(key, 'no_new', '已核对原负责人无新增。') };
  if (finding.sources.some(source => source.type === 'external_ref')) {
    return pendingPlan(task, item, capture, '企业来源当前权限不可核。');
  }
  const sources = checkedSources(task, finding.sources, { current: true });
  if (!sources) return pendingPlan(task, item, capture, '发现有来源或适用版本不可复读。');

  const { supersedes, ...localFact } = finding;
  const shared = finding.proposedVisibility === 'shared' ? sharedProjection(task, review, finding) : null;
  const permission = finding.proposedVisibility === 'shared' ? 'project' : finding.proposedVisibility;
  const personal = permission === 'personal' ? personalGrant(task, review, capture.file.sha256) : null;
  const retainedSources = permission === 'task' ? sources : sources.map(source => longSource(task, source, safeLocator));
  const approved = review?.visibility.includes(permission) && (permission !== 'personal' || personal) &&
    (permission === 'task' || (safeFact(finding) && safeLocator([review.reason]) && retainedSources.every(Boolean)));

  if (!approved && !shared) {
    return pendingPlan(task, item, capture, '缺准确的长期保留、发布授权或脱敏核对。');
  }

  const privateView = approved ? {
    visibility: permission, owner: task.project.id, fact: localFact, sources: retainedSources, reason: review.reason,
    entries: latestEntries(task.kbRoot, permission, task.project.id, task.pointer.taskId)
      .filter(entry => (permission !== 'personal' || originOf(entry)?.groups?.some(group => group.projectId === task.project.id))),
  } : null;
  const sharedView = shared ? {
    visibility: 'shared', owner: shared.topic, fact: shared, sources, reason: '共享发布授权及投影已经核对。',
    entries: latestEntries(task.kbRoot, 'shared', shared.topic),
  } : null;
  const privateReplacement = revisionAt(privateView, supersedes);
  const sharedReplacement = revisionAt(sharedView, supersedes);
  const related = relatedRevision(privateView, sharedView, privateReplacement, sharedReplacement);
  if (supersedes && !privateReplacement && !sharedReplacement) {
    return pendingPlan(task, item, capture, '替代关系需指向当前同题修订。');
  }

  const assessments = [];
  if (privateView && (!sharedReplacement || related)) {
    assessments.push(assessView(task, item, privateView, privateReplacement || related));
  }
  if (sharedView) {
    assessments.push(assessView(task, item, sharedView, sharedReplacement || (privateReplacement && related)));
  }

  const group = {
    key, projectId: task.project.id, card: task.target, authorization: task.approval, captureSha256: capture.file.sha256,
    packageId: current.packageId, attempt: current.number, scopeReviewSha256: capture.declared.scopeReview?.sha256,
    capture: capture.file, receipt: capture.receipt, confirmation: capture.confirmation,
    scopeReview: capture.declared.scopeReview,
    owner: { hostId: current.attempt.hostId, threadId: current.attempt.threadId },
    components: Object.values(task.components),
  };
  const conflicts = assessments.flatMap(result => result.conflicts ?? []);
  if (conflicts.length) {
    const plan = pendingPlan(task, item, capture, '同题同适用范围有相斥结论，须复核双方出处。', conflicts);
    return { ...plan, conflicts, conflictOwner: { ...group, sources, approvalSha256: task.approval.sha256 } };
  }
  if (assessments.some(result => result.disputed)) {
    return pendingPlan(task, item, capture, '同题同适用范围已有争议，须核对后明确替代。');
  }

  const plans = [];
  for (const assessment of assessments) {
    const { view, committed, target, replaces } = assessment;
    if (committed) {
      plans.push({ entry: committed.metadata, targets: [], reason: '该修订已发布，补处理记录。' });
      continue;
    }
    const primary = plans[0]?.entry;
    const origin = { ...group, sources: view.sources };
    if (view.visibility === 'shared' && primary) origin.projectRevision = { id: primary.id, revision: primary.revision };
    const fact = replaces ? { ...view.fact, supersedes: replaces } : view.fact;
    plans.push(revisionPlan(task, view.visibility, view.owner, fact, origin, target, key, view.reason));
  }
  const first = plans[0];
  return { targets: plans.flatMap(plan => plan.targets), reservations: plans.map(plan => plan.scope).filter(Boolean),
    result: record(key, 'applied', first.reason, first.entry.id, first.entry.revision) };
}

function reservation(visibility, owner, finding, taskId) {
  return { visibility, owner, ...(visibility === 'task' ? { taskId } : {}), fact: factScope(finding) };
}

function intentScopes(intent) {
  if (Array.isArray(intent.reservations)) return intent.reservations;
  return intent.targets.filter(target => target.kind === 'metadata').map(target => {
    const metadata = parse(Buffer.from(target.content, 'base64'), 'UNFINISHED_WRITE');
    return reservation(metadata.visibility, metadata.visibility === 'shared' ? metadata.topic : intent.projectId,
      metadata, intent.taskId);
  });
}

function checkReservations(task, item, review, pendingIntents) {
  if (!item.finding || !review) return;
  const { finding, key } = item;
  const permission = finding.proposedVisibility === 'shared' ? 'project' : finding.proposedVisibility;
  const possible = review.visibility.includes(permission) ? [reservation(permission, task.project.id, finding, task.pointer.taskId)] : [];
  const shared = finding.proposedVisibility === 'shared' && sharedProjection(task, review, finding);
  if (shared) possible.push(reservation('shared', shared.topic, shared, task.pointer.taskId));
  for (const intent of pendingIntents) {
    if (intent.key === key) continue;
    const intersects = intentScopes(intent).some(left => possible.some(right =>
      left.visibility === right.visibility && left.owner === right.owner && left.taskId === right.taskId &&
      overlapsScopes(left.fact, right.fact)));
    const sameRevision = finding.supersedes && intent.targets.some(target =>
      target.kind === 'metadata' && path.basename(path.dirname(target.path)) === finding.supersedes.id);
    requireThat(!intersects && !sameRevision, 'UNFINISHED_WRITE',
      '同一事实或修订有未完成的发布意图，须先核对原落盘目标。', intent.key);
  }
}

function verifyContinuity(task, current, capture) {
  const previousSha = capture.declared.replaces;
  if (!previousSha) return;
  const previous = current.attempt.captures.find(item => item.file.sha256 === previousSha);
  const data = parse(readRef(previous.file, [task.directory]).bytes);
  requireThat(Array.isArray(data?.input?.findings) && data?.receipt?.file?.sha256 === capture.receipt.file.sha256,
    'VERSION_MISMATCH', '上一份增量的有效业务签回不可核。');
  for (const [index, oldFinding] of data.input.findings.entries()) {
    const old = { ...capture, file: previous.file, input: data.input, receipt: data.receipt };
    const accepted = existingRecord(task.kbRoot, task.project.id, keyFor(task, current, old, oldFinding, index));
    if (!accepted || accepted.disposition !== 'applied') continue;
    const retained = capture.input.findings.some(finding => sameFact(finding, oldFinding) ||
      (finding.supersedes?.id === accepted.id && finding.supersedes.revision === accepted.revision));
    requireThat(retained, 'VERSION_MISMATCH', '完整增量遗漏已接收事实，须说明替代关系。', current.packageId);
  }
}

function revalidate(task, current, capture, finding, visibilities) {
  const fresh = cardUnchanged(task);
  canCapture(fresh);
  const active = activePackage(fresh, current.packageId);
  verifiedReceipt(fresh, active);
  const approval = captureConfirmation(fresh, active, capture.declared, capture.file.sha256);
  requireThat(canonical(approval) === canonical(capture.confirmation), 'CONFIRMATION_REQUIRED', '增量确认已变化。');
  if (!finding || !visibilities.length) return;
  const scope = checkedScope(fresh, capture.declared, capture.file.sha256);
  requireThat(scope && visibilities.every(visibility => {
    if (visibility === 'shared') return sharedProjection(fresh, scope, finding);
    if (visibility === 'personal') return scope.visibility.includes(visibility) && personalGrant(fresh, scope, capture.file.sha256);
    return scope.visibility.includes(visibility);
  }), 'CONFIRMATION_REQUIRED', '现有授权范围不足以发布该修订。');
  requireThat(checkedSources(fresh, finding.sources, { current: true }),
    'EVIDENCE_UNAVAILABLE', '发布时有结论依赖的证据不可复读。');
}

function targetVisibility(task, finding, file) {
  const parts = file.split('/');
  const [root] = parts;
  const [entryId, revision] = parts.slice(-2);
  requireThat(isId(entryId) && /^[1-9][0-9]*\.json$/u.test(revision),
    'SCOPE_DENIED', '修订元数据不在获准的发布目录内。');
  if (root === 'receipts') {
    const [, projectId, collection, taskId] = parts;
    if (parts.length === 6 && projectId === task.project.id &&
      collection === 'tasks' && taskId === task.pointer.taskId) return 'task';
  }
  if (root === 'library') {
    const [, section, owner] = parts;
    if (section === 'personal' && parts.length === 4) return 'personal';
    if (section === 'projects' && parts.length === 5 && owner === task.project.id) return 'project';
    if (section === 'shared' && parts.length === 5 && owner === finding?.topic && isId(owner)) return 'shared';
  }
  throw new KBError('SCOPE_DENIED', '修订元数据不在获准的发布目录内。');
}

function requiresConflictUpgrade(task, prior, finding, review) {
  return prior?.disposition === 'conflict' && !prior.conflicts &&
    prior.conflictOwner?.scope?.visibility === 'project' && finding?.proposedVisibility === 'shared' &&
    review?.visibility.includes('project') && sharedProjection(task, review, finding) &&
    latestEntries(task.kbRoot, 'project', task.project.id).some(({ metadata }) =>
      metadata.id === prior.id && metadata.revision === prior.revision);
}

function applyOne(task, current, capture, item, intent, options) {
  const root = task.kbRoot;
  const projectId = task.project.id;
  const prior = existingRecord(root, projectId, item.key, { inspect: false });
  const review = item.finding ? checkedScope(task, capture.declared, capture.file.sha256) : null;
  const upgrade = !intent && requiresConflictUpgrade(task, prior, item.finding, review);
  if (!intent && !upgrade && prior && !['candidate', 'deferred'].includes(prior.disposition)) {
    if (publicationDamage(root, prior).length) {
      requireThat(options.reconcile, 'UNFINISHED_WRITE', '已发布修订须按原处理摘要补差。');
      const metadata = prior.published.map(item => item.path).filter(file => {
        const [area, , section] = file.split('/');
        return file.endsWith('.json') && (area === 'library' || (area === 'receipts' && section === 'tasks'));
      });
      revalidate(task, current, capture, item.finding, metadata.map(file => targetVisibility(task, item.finding, file)));
      restorePublication(root, prior);
    }
    return prior;
  }
  checkReservations(task, item, review, options.pendingIntents);
  if (!intent) {
    const plan = planFinding(task, current, capture, item, review);
    if (upgrade && plan.result.disposition !== 'conflict') return prior;
    if (!upgrade && prior && canonical(publicRecord(prior)) === canonical(plan.result)) return prior;
    const file = ledgerPath(root, projectId, 'records', item.key);
    const previous = readOptional(file);
    const targets = new Set(plan.targets.map(target => target.path));
    requireThat(!options.pendingIntents.some(other => other.key !== item.key && other.targets.some(target => targets.has(target.path))),
      'UNFINISHED_WRITE', '当前目标已由其他未完成发布占用。');
    intent = {
      key: item.key, projectId, taskId: task.pointer.taskId, card: task.target, packageId: current.packageId,
      attempt: current.number, captureSha256: capture.file.sha256, receiptSha256: capture.receipt.file.sha256,
      approvalSha256: task.approval.sha256, scopeSha256: capture.declared.scopeReview?.sha256 ?? null,
      targets: plan.targets, reservations: plan.reservations ?? [], record: { ...plan.result,
        ...(plan.conflictOwner ? { conflictOwner: plan.conflictOwner, conflicts: plan.conflicts } : {}),
        published: plan.targets
        .filter(target => target.kind !== 'pending').map(({ path, sha256 }) => ({ path, sha256 })) },
      recordBefore: previous && sha256(previous),
    };
  }
  requireThat(intent.card === task.target && intent.taskId === task.pointer.taskId && intent.packageId === current.packageId &&
    intent.attempt === current.number && intent.captureSha256 === capture.file.sha256 &&
    intent.receiptSha256 === capture.receipt.file.sha256 && intent.approvalSha256 === task.approval.sha256 &&
    intent.scopeSha256 === (capture.declared.scopeReview?.sha256 ?? null), 'CONFLICT', '处理意图与有效原卡或授权不一致。');
  const visibilities = intent.targets.filter(target => target.kind === 'metadata')
    .map(target => targetVisibility(task, item.finding, target.path));
  if (intent.record.conflicts) visibilities.push(...intent.record.conflicts.map(({ scope }) => scope.visibility));
  const validate = () => revalidate(task, current, capture, item.finding, visibilities);
  return runIntent(root, intent, { allowInjection: options.allowInjection, validate });
}

export function merge(root, args, options) {
  const initial = openTask(root, { card: args.card });
  if (initial.legacy) return { data: { records: [], remaining: [], index: 'stale' }, issues: inspectTask(initial).issues };
  canCapture(initial);
  return withLock(root, () => {
    const task = openTask(root, { card: args.card });
    canCapture(task);
    const audit = inspectTask(task, { ignoreLock: true });
    const data = { records: [], index: 'stale' };
    const live = new Set(audit.ready.flatMap(batch => batch.keys.map(item => item.key)));
    const orphaned = allIntents(root, task.project.id).filter(intent => intent.card === task.target && !live.has(intent.key));
    const issues = [];
    for (const intent of orphaned) {
      issues.push(new KBError('UNFINISHED_WRITE', '旧尝试的处理意图仍需获授权负责人核对。', intent.key).issue);
    }
    try {
      for (const { current, capture, keys } of audit.ready) {
        try {
          verifyContinuity(task, current, capture);
        } catch (error) {
          if (!(error instanceof KBError) || error.exitCode !== 3) throw error;
          issues.push({ ...error.issue, ref: current.packageId });
          continue;
        }
        for (const item of keys) {
          try {
            const intent = existingIntent(root, task.project.id, item.key);
            const pendingIntents = allIntents(root, task.project.id);
            const applied = applyOne(task, current, capture, item, intent, { ...options, pendingIntents });
            data.records.push(publicRecord(applied));
          } catch (error) {
            if (!(error instanceof KBError) || error.exitCode !== 3 ||
              (options.allowInjection && process.env.KB_TEST_FAIL_AT && error.issue.message.startsWith('隔离测试在'))) throw error;
            issues.push(error.issue);
          }
        }
      }
      cardUnchanged(task);
      updateIndex(root, task.project, options);
      data.index = 'current';
    } catch (error) {
      if (error instanceof KBError && error.exitCode !== 2 && error.issue.code !== 'SCOPE_DENIED') issues.push(error.issue);
      else if (['EIO', 'ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
        issues.push(new KBError('IO_ERROR', '本机发布或索引写入中断，按已落盘的意图和处理记录补差。').issue);
      } else throw error;
    }
    const final = inspectTask(task, { ignoreLock: true });
    if (options.reconcile) data.remaining = [...final.remaining, ...orphaned.map(intent => ({
      packageId: intent.packageId, attempt: intent.attempt, key: intent.key, status: 'unfinished_write',
      ref: task.target, action: '核对原尝试授权和意图目标，按已落盘摘要处理。',
    }))];
    for (const item of final.remaining) {
      if (item.status === 'pending' && item.issues.length === 0) {
        issues.push(new KBError('CONFIRMATION_REQUIRED', '仍有发现等待授权范围或来源核对。', item.packageId).issue);
      }
    }
    return { data, issues: unique([...issues, ...final.issues]) };
  }, { recover: options.reconcile });
}
