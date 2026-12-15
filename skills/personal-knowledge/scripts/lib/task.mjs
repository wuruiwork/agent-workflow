import path from 'node:path';
import {
  absolute, canonical, contains, decode, id, integer, isCommit, isObject, isText, KBError,
  own, parse, recoverIssue, requireThat, sha256, stableCompare,
} from './common.mjs';
import { approvedPath, physical, read, readRef, realDirectory, scoped, stat } from './files.mjs';
import { fullCommit, trulyIgnored, worktree } from './git.mjs';
import { componentIsMapped, findProject, projects, repositoryBoundary, roles } from './registry.mjs';

export const versions = ['requirements', 'docs', 'plan'];
export const roleStages = {
  requirements: 1, documentation: 2, 'doc-review': 3, implementation: 4, 'code-review': 5,
  'offline-test': 6, deployment: 7, integration: 7,
};

function versionIds(description) {
  requireThat(isObject(description) && isText(description.requirements) &&
    Object.keys(description).every(key => versions.includes(key) && isText(description[key])),
  'INVALID_INPUT', '依据版本须含需求及实际引用的文档、计划版本。');
  return description;
}

function indexedCard(kbRoot, { project, taskId, card }) {
  const sources = project ? [project] : projects(kbRoot, { skipMalformed: true });
  const hits = [];
  for (const candidate of sources) {
    for (const pointer of candidate.tasks) {
      if (!isObject(pointer)) continue;
      if (taskId && pointer.taskId !== taskId) continue;
      if (card && pointer.card !== card) {
        if (typeof pointer.card !== 'string' || path.basename(pointer.card) !== path.basename(card) ||
          path.basename(path.dirname(pointer.card)) !== path.basename(path.dirname(card))) continue;
        // An absolute path may use a system alias to the authorized worktree.
        if (physical(pointer.card) !== physical(card)) continue;
      }
      hits.push({ project: candidate, pointer });
    }
  }
  requireThat(hits.length, 'SCOPE_DENIED', '任务未绑定到调用范围内的原卡。');
  requireThat(hits.length === 1, 'CONFLICT', '任务或原卡指针存在歧义。');
  return hits[0];
}

function taskPath(directory, target, cardRoot) {
  const resolved = approvedPath([cardRoot], target);
  requireThat(contains(directory, resolved), 'SCOPE_DENIED', '文件不在原任务目录内。');
  return resolved;
}

function validateApproval(kbRoot, project, pointer) {
  id(pointer.taskId, '任务');
  const cardRoot = realDirectory(pointer.cardRoot);
  repositoryBoundary(kbRoot, cardRoot);
  const target = approvedPath([cardRoot], pointer.card);
  const directory = path.join(cardRoot, '.tmp', pointer.taskId);
  requireThat(path.dirname(target) === directory && path.extname(target) === '.json',
    'SCOPE_DENIED', '原卡须位于登记工作树的任务目录内。');
  const authorizationPath = taskPath(directory, pointer.authorization?.path, cardRoot);
  const originalRef = { path: authorizationPath, sha256: pointer.authorization?.sha256 };
  const authorization = parse(readRef(originalRef, [directory]).bytes);
  requireThat(authorization?.projectId === project.id && authorization.taskId === pointer.taskId &&
    realDirectory(authorization.cardRoot) === cardRoot && approvedPath([cardRoot], authorization.card) === target &&
    Array.isArray(authorization.roots) && Array.isArray(authorization.evidenceRoots) &&
    typeof authorization.capture === 'boolean' && typeof authorization.candidate === 'boolean',
  'SCOPE_DENIED', '任务授权不覆盖登记的原卡或证据范围。');
  const roots = authorization.roots.map(root => realDirectory(root));
  const evidenceRoots = authorization.evidenceRoots.map(root => realDirectory(root));
  requireThat(roots.includes(cardRoot) && evidenceRoots.every(root => roots.some(allowed => contains(allowed, root))),
  'SCOPE_DENIED', '任务证据范围超出获准组件。');
  roots.forEach(root => repositoryBoundary(kbRoot, root));
  const carrier = worktree(cardRoot, true);
  if (carrier) {
    requireThat(carrier.worktree === cardRoot && trulyIgnored(cardRoot, directory) && trulyIgnored(cardRoot, target),
      'SCOPE_DENIED', '原任务目录及原卡须被 Git 忽略且未被跟踪。');
  }
  return { cardRoot, target, directory, authorization, roots, evidenceRoots, approval: pointer.authorization, carrier };
}

function checkComponents(task, components) {
  requireThat(Array.isArray(components) && components.length > 0, 'INVALID_INPUT', '原卡缺组件版本。');
  const result = {};
  for (const component of components) {
    requireThat(isObject(component), 'INVALID_INPUT', '组件格式无效。');
    const name = id(component.id, '组件');
    requireThat(!Object.keys(result).some(key => key.toLowerCase() === name.toLowerCase()), 'CONFLICT', '组件编号发生别名冲突。');
    const root = realDirectory(component.worktree);
    requireThat(task.roots.includes(root), 'SCOPE_DENIED', '卡中组件超出任务授权。');
    const observed = worktree(root, true);
    const common = component.gitCommonDir === null ? null : realDirectory(component.gitCommonDir);
    requireThat((observed?.worktree ?? root) === root && (observed?.gitCommonDir ?? null) === common,
      'SCOPE_DENIED', '卡中组件与实际工作树映射不一致。');
    if (common) repositoryBoundary(task.kbRoot, common);
    const validCommit = common ? isCommit(component.commit) && fullCommit(root, component.commit) : component.commit === null;
    if (!validCommit) task.versionIssues.push(new KBError('VERSION_MISMATCH', '组件完整提交不可核。', name).issue);
    Object.defineProperty(result, name, { value: { id: name, worktree: root, gitCommonDir: common, commit: component.commit },
      enumerable: true });
  }
  requireThat(Object.values(result).some(component => componentIsMapped(task.project, component)),
    'SCOPE_DENIED', '原卡未绑定当前知识项目。');
  return result;
}

function originalHost(entry, single) {
  return isObject(entry) && (isText(entry.hostId) || (single && entry.hostId === null)) &&
    (isText(entry.threadId) || (single && entry.threadId === null));
}

function originalBinding(task, name, packageData, attempt, reference, bytes) {
  const legacy = isObject(task.raw.packages) ? own(task.raw.packages, name) : undefined;
  if (task.single && legacy === undefined) return;
  requireThat(isObject(legacy), 'MISSING_RECEIPT', '原派单缺工作包及原签回回合。', name);
  if (!task.single) {
    requireThat(integer(legacy.attempt) && isText(legacy.hostId) && isText(legacy.threadId),
      'MISSING_RECEIPT', '原派单缺当前尝试及原负责人的定位。', name);
  }
  const identity = { attempt: packageData.activeAttempt, hostId: attempt.hostId,
    threadId: attempt.threadId, role: packageData.role };
  requireThat(Object.entries(identity).every(([key, value]) => !Object.hasOwn(legacy, key) || legacy[key] === value),
    'VERSION_MISMATCH', '有效尝试与原派单记录不一致。', name);
  if (task.single && (legacy.receipts === undefined ||
    (isObject(legacy.receipts) && !Object.keys(legacy.receipts).length))) return;
  requireThat(isObject(legacy.receipts), 'MISSING_RECEIPT', '原派单缺业务签回映射。', name);
  const original = own(legacy.receipts, reference.turnId);
  requireThat(isText(original) || isObject(original), 'MISSING_RECEIPT', '原派单中找不到该业务签回回合。', name);
  const same = typeof original === 'string' ? Buffer.from(original).equals(bytes) :
    (original?.file ?? original)?.sha256 === reference.file.sha256;
  requireThat(same, 'VERSION_MISMATCH', '业务签回副本与原派单记录的摘要不一致。', name);
}

function sameSupervisor(raw, supervisor) {
  if (!isObject(raw.packages)) return true;
  const legacy = Object.values(raw.packages).find(item => item?.role === 'supervisor');
  return !legacy || (legacy.hostId === supervisor.hostId && legacy.threadId === supervisor.threadId);
}

function checkDocuments(task) {
  const doc = task.knowledge.versions;
  requireThat(isObject(doc) && Array.isArray(doc.acceptanceIds) && doc.acceptanceIds.every(isText) &&
    isObject(doc.requirements), 'INVALID_INPUT', '原卡产物版本或验收编号无效。');
  const ids = {};
  for (const label of versions) {
    if (doc[label] === undefined) continue;
    requireThat(isObject(doc[label]), 'INVALID_INPUT', '产物版本须为 JSON 对象。');
    const { id: version, files } = doc[label];
    requireThat(isText(version) && Array.isArray(files) && files.length, 'INVALID_INPUT', '产物版本须引用实际文件。');
    ids[label] = version;
    for (const file of files) {
      try {
        readRef(file, task.evidenceRoots);
      } catch (error) {
        task.versionIssues.push({ ...recoverIssue(error), ref: label });
      }
    }
  }
  if (canonical(ids) !== canonical(versionIds(task.pointer.versions))) {
    for (const label of versions) {
      if (ids[label] === task.pointer.versions[label]) continue;
      task.versionIssues.push(new KBError('VERSION_MISMATCH', '原卡产物版本与登记版本不一致。', label).issue);
    }
  }
  return ids;
}

function checkStage(task) {
  const stage = task.knowledge.stage;
  requireThat(isObject(stage) && (task.single ? stage.current === null : integer(stage.current) && stage.current <= 7) &&
    isText(stage.outcome) && Array.isArray(stage.basis), 'INVALID_INPUT', '原卡业务阶段格式无效。');
  for (const ref of stage.basis) {
    try {
      readRef(ref, task.evidenceRoots);
    } catch (error) {
      task.stageIssues.push(recoverIssue(error));
    }
  }
  if (/已推送|\bpushed\b/u.test(stage.outcome)) {
    // A local handoff checks the saved remote observation, avoiding a live fetch.
    const expected = Object.values(task.components).filter(component => component.gitCommonDir);
    const proved = stage.basis.some(ref => {
      try {
        const proof = parse(readRef(ref, task.evidenceRoots).bytes);
        const target = expected.find(component => proof?.component
          ? component.id === proof.component : component.worktree === task.cardRoot);
        const tested = Object.keys(task.knowledge.packages).some(packageId => {
          if (own(task.knowledge.packages, packageId)?.role !== 'offline-test') return false;
          try {
            const current = activePackage(task, packageId);
            return own(current.attempt.basis?.commits ?? {}, target?.id) === proof?.verifiedCommit &&
              Boolean(verifiedReceipt(task, current));
          } catch (error) {
            if (error instanceof KBError && error.issue.code !== 'SCOPE_DENIED') return false;
            throw error;
          }
        });
        return isObject(proof) && isCommit(proof.verifiedCommit) && tested && target?.commit === proof.verifiedCommit &&
          proof.localCommit === proof.verifiedCommit && proof.remoteCommit === proof.verifiedCommit &&
          typeof proof.remoteRef === 'string' && proof.remoteRef.startsWith('refs/heads/') &&
          isText(proof.remote) && isText(proof.checkedAt);
      } catch (error) {
        if (error instanceof KBError && error.issue.code !== 'SCOPE_DENIED') return false;
        throw error;
      }
    });
    if (!proved) task.stageIssues.push(new KBError('VERSION_MISMATCH', '缺少与已验完整提交一致的远端分支核对记录。').issue);
  }
  return stage;
}

export function openTask(kbRoot, input) {
  const { project, pointer } = indexedCard(kbRoot, input);
  const paths = validateApproval(kbRoot, project, pointer);
  const bytes = stat(paths.target) ? read(paths.target) : null;
  requireThat(bytes, 'EVIDENCE_UNAVAILABLE', '原卡不可复读。');
  const raw = parse(bytes);
  requireThat(isObject(raw), 'INVALID_INPUT', '原卡须为 JSON 对象。');
  const task = { ...paths, kbRoot, project, pointer, raw, cardSha: sha256(bytes), versionIssues: [], stageIssues: [] };
  if (!raw.knowledge || raw.knowledge.schema !== 1) return { ...task, legacy: true };
  const knowledge = raw.knowledge;
  requireThat(knowledge.projectId === project.id && knowledge.taskId === pointer.taskId &&
    realDirectory(knowledge.cardRoot) === paths.cardRoot &&
    (raw.task === undefined || (typeof raw.task === 'string' && raw.task === knowledge.taskId) ||
      (isObject(raw.task) && raw.task.id === knowledge.taskId)),
  'SCOPE_DENIED', '原卡身份与登记指针不一致。');
  requireThat(knowledge.mode === 'workflow' || knowledge.mode === 'single', 'INVALID_INPUT', '原卡模式无效。');
  task.knowledge = knowledge;
  task.single = knowledge.mode === 'single';
  requireThat(task.single ? knowledge.supervisor === null : originalHost(knowledge.supervisor, false),
    'INVALID_INPUT', '原监工定位无效。');
  if (!task.single && !sameSupervisor(raw, knowledge.supervisor)) {
    task.stageIssues.push(new KBError('VERSION_MISMATCH', '监工定位与原派单不一致。').issue);
  }
  requireThat(isObject(knowledge.packages), 'INVALID_INPUT', '原卡工作包格式无效。');
  const packageIds = Object.keys(knowledge.packages).sort(stableCompare);
  requireThat(packageIds.length > 0 && (!task.single || packageIds.length === 1),
    'INVALID_INPUT', '原卡工作包数量与模式不符。');
  requireThat(new Set(packageIds.map(key => key.toLowerCase())).size === packageIds.length,
    'CONFLICT', '工作包编号发生别名冲突。');
  task.components = checkComponents(task, knowledge.components);
  task.versionIds = checkDocuments(task);
  task.stage = checkStage(task);
  return task;
}

// Archive lookup uses the still-active registry pointer and approval. A live
// card, including a broken one, is always authoritative over this fallback.
export function openArchivedScope(kbRoot, group) {
  const project = findProject(kbRoot, group.projectId);
  if (!project) return null;
  const binding = indexedCard(kbRoot, { project, card: group.card });
  const paths = validateApproval(kbRoot, project, binding.pointer);
  if (stat(paths.target) || group.authorization.sha256 !== paths.approval.sha256) return null;
  const task = { ...paths, kbRoot, project, pointer: binding.pointer, versionIssues: [] };
  task.components = checkComponents(task, group.components);
  return task;
}

export function activePackage(task, packageId) {
  id(packageId, '包');
  const packageData = own(task.knowledge.packages, packageId);
  requireThat(isObject(packageData) && roles.has(packageData.role) && integer(packageData.activeAttempt) &&
    isObject(packageData.attempts), 'INVALID_INPUT', '原卡不存在有效的工作包或尝试。', packageId);
  const attempt = own(packageData.attempts, String(packageData.activeAttempt));
  requireThat(originalHost(attempt, task.single), 'MISSING_RECEIPT', '有效尝试缺原负责人定位。', packageId);
  return { packageId, packageData, attempt, number: packageData.activeAttempt };
}

export function verifiedReceipt(task, current) {
  const { packageId, packageData, attempt } = current;
  requireThat(isObject(attempt.basis) && isObject(attempt.basis.commits), 'INVALID_INPUT', '尝试的版本依据格式无效。', packageId);
  const basis = versionIds(attempt.basis.versions);
  for (const [label, value] of Object.entries(basis)) {
    requireThat(task.versionIds[label] === value && !task.versionIssues.some(issue => issue.ref === label),
      'VERSION_MISMATCH', '有效尝试的产物版本需重新核验。', packageId);
  }
  const commits = Object.entries(attempt.basis.commits);
  requireThat(commits.length, 'INVALID_INPUT', '尝试须绑定实际使用的组件版本。', packageId);
  for (const [name, commit] of commits) {
    const component = own(task.components, name);
    requireThat(component && commit === component.commit && !task.versionIssues.some(issue => issue.ref === name) &&
      (component.gitCommonDir ? isCommit(commit) : commit === null),
    'VERSION_MISMATCH', '有效尝试的组件提交需重新核验。', packageId);
  }
  const receipt = attempt.receipt;
  requireThat(isObject(receipt) && isText(receipt.turnId) && isObject(receipt.file), 'MISSING_RECEIPT', '缺有效业务签回。', packageId);
  const { bytes } = readRef(receipt.file, task.evidenceRoots, { missing: 'MISSING_RECEIPT' });
  requireThat(isText(decode(bytes)), 'MISSING_RECEIPT', '业务签回文件缺正文。', packageId);
  originalBinding(task, packageId, packageData, attempt, receipt, bytes);
  return receipt;
}

export function cardUnchanged(task) {
  const fresh = openTask(task.kbRoot, { card: task.target });
  requireThat(sha256(read(task.target)) === task.cardSha && fresh.cardSha === task.cardSha &&
    fresh.approval.sha256 === task.approval.sha256 && canonical(task.pointer) === canonical(fresh.pointer),
  'CONFLICT', '原卡或授权版本已改变，请使用当前登记重跑。');
  return fresh;
}

export function canCapture(task) {
  requireThat(task.authorization.capture, 'SCOPE_DENIED', '当前任务未授权写入知识增量。');
}
