import { isObject, KBError, recoverIssue, stableCompare } from './common.mjs';
import { currentCapture, observedCaptures } from './captures.mjs';
import { captureKeys, existingIntent, existingRecord, publicationDamage } from './ledger.mjs';
import { lockIssue } from './registry.mjs';
import { activePackage, roleStages, verifiedReceipt } from './task.mjs';

function completed(outcome) {
  return ['pass', 'passed', 'completed', 'complete', '已通过', '通过', '完成', '已完成',
    '现场验收通过', '已验收', '已完成现场验收'].includes(outcome);
}

export function inspectTask(task, { ignoreLock = false } = {}) {
  if (task.legacy) {
    const references = Object.entries(isObject(task.raw.packages) ? task.raw.packages : {}).map(([id, pack]) => ({
      id, role: pack?.role, hostId: pack?.hostId, threadId: pack?.threadId, attempt: pack?.attempt,
    }));
    return {
      data: { business: { stage: null, references, affectedStages: [], firstPendingStage: null }, knowledge: {} },
      issues: [new KBError('LEGACY_CARD', '原卡缺可核的知识兼容段。').issue], ready: [], remaining: [],
    };
  }
  const issues = [...task.versionIssues, ...task.stageIssues];
  if (!ignoreLock) {
    const lock = lockIssue(task.kbRoot);
    if (lock) issues.push(lock);
  }
  const knowledge = Object.create(null);
  const business = {
    stage: task.stage, versions: task.versionIds, references: [], affectedStages: [], firstPendingStage: task.stage.current,
    rollbackReasons: [],
  };
  const ready = [];
  const remaining = [];
  const stageAffected = (stage, issue, packageId) => {
    if (!stage || stage > task.stage.current) return;
    if (!business.affectedStages.includes(stage)) business.affectedStages.push(stage);
    business.rollbackReasons.push({ stage, ...issue, ...(packageId ? { packageId } : {}) });
  };
  for (const issue of task.versionIssues) {
    let stage = { requirements: 1, docs: 3, plan: 4 }[issue.ref] ?? Math.min(task.stage.current || 1, 4);
    // A changed document at its drafting stage belongs to that stage.
    if (issue.ref === 'docs' && task.stage.current === 2) stage = 2;
    stageAffected(stage, issue);
  }
  for (const issue of task.stageIssues) stageAffected(task.stage.current, issue);
  for (const packageId of Object.keys(task.knowledge.packages).sort(stableCompare)) {
    const result = {
      status: 'missing_receipt', attempt: task.knowledge.packages[packageId]?.activeAttempt,
      activeCapture: null, unregisteredCaptures: [], issues: [],
    };
    knowledge[packageId] = result;
    let current;
    let owner;
    let businessValid = false;
    try {
      current = activePackage(task, packageId);
      const { attempt, number, packageData } = current;
      owner = { hostId: attempt.hostId, threadId: attempt.threadId };
      result.activeCapture = attempt.activeCapture ?? null;
      const receipt = verifiedReceipt(task, current);
      businessValid = true;
      business.references.push({ packageId, role: packageData.role, attempt: number, ...owner, basis: attempt.basis, receipt });
      const observed = observedCaptures(task, current, receipt);
      result.issues.push(...observed.issues);
      result.unregisteredCaptures = observed.unregisteredCaptures;
      result.status = observed.unregisteredCaptures.length ? 'unregistered_capture' : 'missing_capture';
      const capture = currentCapture(task, current, receipt, observed.declared);
      if (capture) {
        const keys = captureKeys(task, current, capture);
        const records = [];
        for (const item of keys) {
          const record = existingRecord(task.kbRoot, task.project.id, item.key, { inspect: false });
          const intent = existingIntent(task.kbRoot, task.project.id, item.key);
          if (record) {
            if (publicationDamage(task.kbRoot, record).length) {
              result.issues.push(new KBError('UNFINISHED_WRITE', '已发布修订须按原处理记录核对完整性。', packageId).issue);
            } else records.push(record);
          }
          if (intent) {
            result.issues.push(new KBError('UNFINISHED_WRITE', '有增量处理意图尚未收尾。', packageId).issue);
          }
        }
        const conflict = records.some(record => record.disposition === 'conflict');
        const incomplete = records.length !== keys.length || records.some(record => record.disposition === 'candidate' ||
          record.disposition === 'deferred') || result.issues.some(issue => issue.code === 'UNFINISHED_WRITE');
        const disposition = conflict ? 'conflict' : incomplete ? 'pending' : capture.input.kind === 'no_new' ? 'no_new' : 'applied';
        if (!observed.unregisteredCaptures.length) result.status = disposition;
        if (conflict) result.issues.push(new KBError('CONFLICT', '相斥的结论等待复核。', packageId).issue);
        if (!observed.unregisteredCaptures.length && !observed.issues.length) ready.push({ current, capture, keys, records });
        result.records = records.map(({ key, disposition, id, revision, reason }) => ({ key, disposition, id, revision, reason }));
      } else if (result.status === 'missing_capture' && !result.issues.length) {
        result.issues.push(new KBError('MISSING_CAPTURE', '原负责人尚未完成增量盘点。', packageId).issue);
      }
    } catch (error) {
      const issue = recoverIssue(error);
      result.issues.push({ ...issue, ref: packageId });
      if (!businessValid) stageAffected(roleStages[current?.packageData.role], issue, packageId);
      else if (result.status !== 'unregistered_capture') result.status = 'pending';
    }
    if (result.issues.length || ['pending', 'missing_capture'].includes(result.status)) {
      remaining.push({
        packageId, attempt: result.attempt, status: result.status, owner: owner ?? null,
        ref: result.unregisteredCaptures[0]?.path ?? task.target, issues: result.issues,
      });
    }
    issues.push(...result.issues);
  }
  business.affectedStages.sort((a, b) => a - b);
  if (business.affectedStages.length) business.firstPendingStage = business.affectedStages[0];
  else if (!task.single && ['已推送，待部署', '已部署，待现场验收'].includes(task.stage.outcome)) business.firstPendingStage = 7;
  else if (completed(task.stage.outcome) && task.stage.current !== null) {
    if (task.stage.current !== 7) business.firstPendingStage = task.stage.current + 1;
    else if (business.references.some(ref => ref.role === 'integration' && task.stage.basis.some(file =>
      file.sha256 === ref.receipt.file.sha256 && file.path === ref.receipt.file.path))) business.firstPendingStage = null;
    else issues.push(new KBError('MISSING_RECEIPT', '完成第 7 阶段须有可核的现场验收签回。').issue);
  }
  return { data: { business, knowledge }, issues, ready, remaining };
}

export function handoff(task, audit) {
  const { business, knowledge } = audit.data;
  const valid = new Map(business.references.map(ref => [ref.packageId, ref]));
  const packages = task.legacy ? business.references : Object.fromEntries(Object.entries(task.knowledge.packages).map(([id, pack]) => {
    const attempt = pack?.attempts?.[pack.activeAttempt];
    const record = valid.get(id);
    return [id, {
      role: pack?.role, activeAttempt: pack?.activeAttempt,
      hostId: attempt?.hostId, threadId: attempt?.threadId, basis: attempt?.basis,
      receipt: record?.receipt ?? null, verified: Boolean(record),
      configuration: task.raw.packages?.[id]?.configuration ?? null,
    }];
  }));
  return {
    projectId: task.project.id, taskId: task.pointer.taskId, card: task.target,
    components: Object.values(task.components ?? {}), versions: task.knowledge?.versions ?? null,
    supervisor: task.knowledge?.supervisor ?? null, packages, business, knowledge,
    firstPendingStage: business.firstPendingStage, rollbackReasons: business.rollbackReasons ?? [],
  };
}
