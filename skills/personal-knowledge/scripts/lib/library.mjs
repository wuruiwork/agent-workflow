import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  canonical, contains, decode, fileRef, id, integer, isId, isText, jsonBytes,
  KBError, own, parse, requireThat, sha256, stableCompare, texts,
} from './common.mjs';
import { entries, readOptional, readRef, scoped, stat } from './files.mjs';
import { captureConfirmation, checkedScope, checkedSources, minimalSource, portableAnchor, sourceLocator, validRevision } from './evidence.mjs';
import { git } from './git.mjs';
import { processingRecords } from './ledger.mjs';
import { findProject, roles } from './registry.mjs';
import { openArchivedScope, openTask } from './task.mjs';

export function collection(root, visibility, owner, taskId) {
  const section = visibility === 'task' ? ['receipts', owner, 'tasks', id(taskId, '任务')] :
    visibility === 'personal' ? ['library', 'personal'] :
      ['library', visibility === 'shared' ? 'shared' : 'projects', id(owner, '目录范围')];
  return scoped(root, path.join(root, ...section), { dirs: true, aliases: true });
}

export function entryFiles(root, visibility, owner, taskId, entryId, revision) {
  const dir = collection(root, visibility, owner, taskId);
  id(entryId, '条目');
  requireThat(integer(revision), 'INVALID_INPUT', '修订须为正整数。');
  const base = path.join(dir, entryId, String(revision));
  let origin;
  if (visibility === 'shared') origin = path.join(root, 'receipts', 'shared-sources', owner, entryId, revision + '.json');
  else if (visibility === 'personal') origin = path.join(root, 'receipts', 'personal-sources', entryId, revision + '.json');
  else origin = path.join(root, 'receipts', owner, 'origins', entryId, revision + '.json');
  return {
    body: scoped(root, base + '.md', { aliases: true }),
    metadata: scoped(root, base + '.json', { aliases: true }),
    origin: scoped(root, origin, { aliases: true }),
  };
}

function trackedFiles(root, dir, visibility, owner) {
  const tracked = new Map();
  if (visibility === 'task') {
    for (const record of processingRecords(root, owner)) {
      for (const material of record.published ?? []) {
        const target = path.join(root, material.path);
        if (contains(dir, target)) tracked.set(target, material.sha256);
      }
    }
    return tracked;
  }
  const library = path.join(root, 'library');
  if (!stat(path.join(library, '.git'))?.isDirectory()) return tracked;
  const prefix = ':(literal)' + path.relative(library, dir);
  const result = git(library, ['ls-tree', '-r', '-z', 'HEAD', '--', prefix], { missing: true });
  for (const line of result?.toString().split('\0') ?? []) {
    const blob = line.match(/^100644 blob ([a-f0-9]+)\t(.+)$/su);
    if (blob) tracked.set(path.join(library, blob[2]), blob[1]);
  }
  return tracked;
}

function matchesPublication(file, bytes, tracked, visibility) {
  const expected = tracked.get(file);
  if (!expected) return true;
  if (!bytes) return false;
  if (visibility === 'task') return sha256(bytes) === expected;
  return createHash(expected.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === expected;
}

function readEntry(root, visibility, owner, taskId, entryId, revision, tracked) {
  const files = entryFiles(root, visibility, owner, taskId, entryId, revision);
  const bytes = readOptional(files.metadata);
  if (!bytes) return null;
  const body = readOptional(files.body);
  let metadata;
  try {
    metadata = parse(bytes, 'UNFINISHED_WRITE');
  } catch (error) {
    if (error instanceof KBError && error.issue.code === 'UNFINISHED_WRITE') return null;
    throw error;
  }
  if (!validRevision(metadata) || metadata.id !== entryId || metadata.revision !== revision ||
    metadata.visibility !== visibility || !body || sha256(body) !== metadata.bodySha256 ||
    !matchesPublication(files.body, body, tracked, visibility) || !matchesPublication(files.metadata, bytes, tracked, visibility)) return null;
  const origin = readOptional(files.origin);
  if (!origin || (metadata.originSha256 && sha256(origin) !== metadata.originSha256)) return null;
  return { metadata, files };
}

export function latestEntries(root, visibility, owner, taskId, issues = null) {
  const dir = collection(root, visibility, owner, taskId);
  const tracked = trackedFiles(root, dir, visibility, owner);
  const published = new Map();
  for (const file of tracked.keys()) {
    const [entryId, name, extra] = path.relative(dir, file).split(path.sep);
    if (extra || !isId(entryId) || !/^[1-9][0-9]*\.json$/u.test(name ?? '')) continue;
    if (!published.has(entryId)) published.set(entryId, []);
    published.get(entryId).push(name);
  }
  return [...new Set([...entries(dir).filter(isId), ...published.keys()])].flatMap(entryId => {
    const child = scoped(dir, path.join(dir, entryId), { dirs: true, aliases: true });
    const revisions = [...entries(child), ...(published.get(entryId) ?? [])].filter(name => /^[1-9][0-9]*\.json$/u.test(name))
      .map(name => Number(name.slice(0, -5))).filter(integer).sort((a, b) => b - a);
    if (!revisions.length) return [];
    const current = readEntry(root, visibility, owner, taskId, entryId, revisions[0], tracked);
    if (current) return [current];
    const problem = new KBError('UNFINISHED_WRITE', '已发布修订缺文件或摘要不一致，须核对原发布记录。');
    if (!issues) throw problem;
    issues.push(problem.issue);
    return [];
  });
}

export function originOf(entry) {
  const bytes = readOptional(entry.files.origin);
  return bytes ? parse(bytes, 'UNFINISHED_WRITE') : null;
}

function grantRoots(root, project) {
  return [path.join(root, 'registry'), ...project.roots.map(item => item.worktree)];
}

function grant(ref, roots) {
  try {
    return parse(readRef(ref, roots).bytes);
  } catch (error) {
    if (error instanceof KBError && error.issue.code !== 'IO_ERROR') return null;
    throw error;
  }
}

function grantAt(root, ref, project, topic, permission) {
  const record = grant(ref, grantRoots(root, project));
  return record?.approved === true && record.active === true && record[permission] === true &&
    record.projectId === project.id && record.topic === topic;
}

export function publication(root, topic, project = null) {
  id(topic, '共享主题');
  const manifest = scoped(root, path.join(root, 'registry', 'shared', topic + '.json'), { aliases: true });
  const bytes = readOptional(manifest);
  if (!bytes) return null;
  let settings;
  try {
    settings = parse(bytes);
  } catch (error) {
    if (error instanceof KBError && error.issue.code === 'INVALID_INPUT') return null;
    throw error;
  }
  if (settings?.topic !== topic || settings.active !== true || !settings.authorization) return null;
  if (project) return grantAt(root, settings.authorization, project, topic, 'publish') ? { project, settings } : null;
  // Inspect only this opted-in topic's publication record. A grant kept under
  // registry identifies its publisher without opening other projects' evidence.
  const ref = settings.authorization;
  const preliminary = grant(ref, [path.join(root, 'registry')]);
  const publisher = preliminary?.projectId ?? settings.projectId;
  if (!isId(publisher)) return null;
  const found = findProject(root, publisher);
  return found && grantAt(root, ref, found, topic, 'publish') ? { project: found, settings } : null;
}

export function subscribedTopics(root, project) {
  const topics = new Set();
  for (const item of project.subscriptions) {
    if (isId(item?.topic) && item.active === true && grantAt(root, item.authorization, project, item.topic, 'subscribe')) {
      const publisher = publication(root, item.topic);
      if (publisher) topics.add(item.topic);
    }
  }
  return [...topics].sort(stableCompare);
}

export function publishedTopics(root, project) {
  const dir = scoped(root, path.join(root, 'registry', 'shared'), { dirs: true });
  return entries(dir).filter(name => name.endsWith('.json') && isId(name.slice(0, -5)))
    .map(name => name.slice(0, -5)).filter(topic => publication(root, topic, project));
}

function applicable(record, projectId, role) {
  if (record.projects !== undefined && (!texts(record.projects) || !record.projects.includes(projectId))) return false;
  return record.roles === undefined || (texts(record.roles) && record.roles.every(value => roles.has(value)) &&
    record.roles.includes(role));
}

export function personalGrant(task, review, captureSha) {
  const authorization = review?.personalAuthorization;
  if (!authorization) return null;
  const record = grant(authorization, [path.join(task.kbRoot, 'registry'), ...task.evidenceRoots]);
  if (record?.approved !== true || record.retain !== true || record.projectId !== task.project.id ||
    record.taskId !== task.pointer.taskId || record.captureSha256 !== captureSha ||
    (record.projects !== undefined && !texts(record.projects)) || (record.roles !== undefined && !texts(record.roles))) return null;
  return { authorization: fileRef(authorization), ...record, projects: record.projects ?? [task.project.id] };
}

export function personalRules(root, projectId, role, registered) {
  const policy = scoped(root, path.join(root, 'registry', 'personal.json'), { aliases: true });
  const bytes = readOptional(policy);
  if (!bytes) return [];
  const registry = parse(bytes);
  requireThat(Array.isArray(registry?.rules), 'INVALID_INPUT', '个人规则登记格式无效。');
  const privateRegistry = path.join(root, 'registry');
  const rules = [];
  for (const rule of registry.rules) {
    if (!isId(rule?.id) || rule.active !== true) continue;
    const approval = grant(rule.authorization, [privateRegistry]);
    if (approval?.confirmed !== true || approval.ruleId !== rule.id || !applicable(approval, projectId, role) ||
      (!registered && approval.projects !== undefined)) continue;
    try {
      const instruction = readRef(approval.instruction, [privateRegistry]);
      rules.push({ id: rule.id, summary: decode(instruction.bytes), source: fileRef(approval.instruction),
        roles: approval.roles ?? null, projects: approval.projects ?? null });
    } catch (error) {
      if (!(error instanceof KBError) || error.issue.code === 'IO_ERROR') throw error;
    }
  }
  return rules.sort((left, right) => stableCompare(left.id, right.id));
}

function originScope(root, group, taskCache) {
  const cacheKey = group.card;
  if (!taskCache.has(cacheKey)) {
    try {
      taskCache.set(cacheKey, openTask(root, { card: group.card }));
    } catch (error) {
      if (!(error instanceof KBError) || error.issue.code === 'IO_ERROR') throw error;
      taskCache.set(cacheKey, null);
    }
  }
  const task = taskCache.get(cacheKey) ?? (group.components ? openArchivedScope(root, group) : null);
  if (!task || task.legacy || task.project.id !== group.projectId || !task.authorization.capture ||
    task.approval.sha256 !== group.authorization.sha256) return null;
  return task;
}

function retentionApprovals(task, group, visibility) {
  if (!task.knowledge) return archivedApprovals(task, group, visibility);
  const pack = own(task.knowledge.packages, group.packageId);
  const attempt = own(pack?.attempts ?? {}, String(group.attempt));
  const declaration = Array.isArray(attempt?.captures) &&
    attempt.captures.find(item => item?.file?.sha256 === group.captureSha256);
  if (!declaration || declaration.scopeReview?.sha256 !== group.scopeReviewSha256) return null;
  const review = checkedScope(task, declaration, group.captureSha256);
  if (!review?.visibility.includes(visibility)) return null;
  const confirmation = captureConfirmation(task, { packageId: group.packageId, number: group.attempt, attempt },
    declaration, group.captureSha256);
  return canonical(confirmation) === canonical(group.confirmation) ? review : null;
}

function archivedApprovals(task, group, visibility) {
  if (visibility !== 'project' || !group.scopeReview || !group.owner ||
    !Array.isArray(group.sources) || !group.sources.length) return null;
  const capture = parse(readRef(group.capture, task.evidenceRoots).bytes);
  if (capture?.projectId !== task.project.id || capture.taskId !== task.pointer.taskId ||
    capture.packageId !== group.packageId || capture.attempt !== group.attempt ||
    group.capture.sha256 !== group.captureSha256 || canonical(capture.receipt) !== canonical(group.receipt)) return null;
  readRef(group.receipt.file, task.evidenceRoots);
  const declaration = { scopeReview: group.scopeReview, confirmation: group.confirmation };
  const approval = checkedScope(task, declaration, group.captureSha256);
  if (!approval?.visibility.includes(visibility)) return null;
  const confirmed = captureConfirmation(task, { packageId: group.packageId, number: group.attempt, attempt: group.owner },
    declaration, group.captureSha256);
  return canonical(confirmed) === canonical(group.confirmation) ? approval : null;
}

export function disputedRevisions(root, project, taskCache, scopes) {
  const revisions = [];
  for (const record of processingRecords(root, project.id)) {
    const owner = record.conflictOwner;
    if (record.disposition !== 'conflict' || !owner || !record.id) continue;
    const recorded = record.conflicts ?? [{
      id: record.id, revision: record.revision, scope: owner.scope ?? { visibility: 'project', owner: project.id },
    }];
    const visible = recorded.filter(({ scope }) =>
      scopes.some(item => item.visibility === scope.visibility && item.owner === scope.owner));
    if (!visible.length) continue;
    try {
      let task;
      if (owner.authorization) {
        task = originScope(root, owner, taskCache);
      } else {
        // Earlier ledgers recorded only active-card identity.
        task = openTask(root, { project, card: owner.card });
      }
      if (!task || task.legacy || task.approval.sha256 !== owner.approvalSha256) continue;
      if (!owner.authorization) {
        const pack = own(task.knowledge.packages, owner.packageId);
        const attempt = own(pack?.attempts ?? {}, String(owner.attempt));
        if (pack?.activeAttempt !== owner.attempt || attempt?.activeCapture !== owner.captureSha256) continue;
      }
      for (const { id, revision, scope } of visible) {
        if (owner.authorization && !retentionApprovals(task, owner, scope.visibility)) continue;
        if (scope.visibility === 'shared' && !publication(root, scope.owner, task.project)) continue;
        revisions.push({ ...scope, id, revision });
      }
    } catch (error) {
      if (!(error instanceof KBError) || error.issue.code === 'IO_ERROR') throw error;
    }
  }
  return revisions;
}

export function usableEntry(root, entry, { projectId, role = null, taskId, taskCache = new Map(), observed }) {
  const { metadata } = entry;
  if (metadata.state !== 'verified') return null;
  const origin = originOf(entry);
  if (!origin || !Array.isArray(origin.groups)) return null;
  const sources = [];
  const revokedExternal = origin.groups.some(group => group.sources?.some(source => source.type === 'external_ref'));
  if (revokedExternal) return null;
  for (const group of origin.groups) {
    // The latest group supplied the current public text. If that group's
    // retention permission is no longer live, hide this revision as a unit.
    const currentText = group === origin.groups.at(-1);
    let verified = null;
    try {
      const task = originScope(root, group, taskCache);
      const approval = task && retentionApprovals(task, group, metadata.visibility);
      if (approval && authorizedReader(root, task, approval, group, metadata, { projectId, role, taskId })) {
        verified = checkedSources(task, group.sources, { current: true, observed });
      }
    } catch (error) {
      if (!(error instanceof KBError) || error.issue.code === 'IO_ERROR') throw error;
    }
    if (!verified) {
      if (currentText) return null;
      continue;
    }
    sources.push(...verified);
  }
  if (!sources.length) return null;
  if (metadata.visibility === 'shared') {
    // All cross-project fields come from the public revision, never private mappings.
    return {
      id: metadata.id, revision: metadata.revision, state: metadata.state, visibility: 'shared',
      topic: metadata.topic, summary: metadata.summary, conditions: metadata.conditions,
      counterexamples: metadata.counterexamples, keywords: metadata.keywords,
      evidenceTypes: [...new Set(sources.map(source => source.type))].sort(),
      appliesTo: { versions: [], environment: '共享排查方法' }, invalidWhen: [],
      sources: [{ type: 'shared_projection', locator: { topic: metadata.topic, id: metadata.id, revision: metadata.revision } }],
    };
  }
  const { id: entryId, revision, state, visibility, topic, summary, conditions, counterexamples, keywords,
    appliesTo, invalidWhen, acceptanceIds, verifiedAt, supersedes } = metadata;
  return {
    id: entryId, revision, state, visibility, topic, summary, conditions, counterexamples, keywords,
    appliesTo, invalidWhen, acceptanceIds, verifiedAt, supersedes,
    evidenceTypes: [...new Set(sources.map(source => source.type))].sort(),
    sources: [...new Map(sources.map(source => [canonical(source), source])).values()],
    runtimeCheck: appliesTo.runtimeCheck ?? null,
  };
}

function authorizedReader(root, task, approval, group, metadata, { projectId, role, taskId }) {
  switch (metadata.visibility) {
    case 'personal': {
      const grant = personalGrant(task, approval, group.captureSha256);
      return grant && applicable(grant, projectId, role);
    }
    case 'shared': return Boolean(publication(root, metadata.topic, task.project));
    case 'task': return task.project.id === projectId && task.pointer.taskId === taskId;
    case 'project': return task.project.id === projectId;
    default: return false;
  }
}

const restrictedText = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:^|\s)(?:~?\/[\w.-]+\/|[A-Za-z]:\\)|-----BEGIN [\w ]+KEY-----|\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=])/iu;
const stationIdentifier = /(?:(?:工位|设备|节点)\s*(?:号|编号|ID)?\s*[:：#-]?\s*\d{2,}|\d{2,}\s*(?:号)?工位|\b[A-Z0-9]+[-_](?:PRIVATE[-_])?STATION\b|\b(?:work)?station\s*(?:#|[-_])\s*[A-Z0-9_-]+)/iu;

export function safeLongText(values) {
  return values.every(value => !restrictedText.test(value.normalize('NFKC')));
}

export function safeLocator(values) {
  return safeLongText(values) && values.every(value => !stationIdentifier.test(value.normalize('NFKC')));
}

export function sharedProjection(task, review, finding) {
  if (!review?.visibility.includes('shared') || !Array.isArray(review.projections)) return null;
  const matches = review.projections.filter(item => item?.topic === finding.topic);
  if (matches.length !== 1) return null;
  const item = matches[0];
  if (!isId(item.topic) || !isText(item.summary) || !texts(item.conditions) || !texts(item.counterexamples) ||
    (item.keywords !== undefined && !texts(item.keywords)) || !publication(task.kbRoot, item.topic, task.project)) return null;
  const passthrough = [item.topic, item.summary, ...item.conditions, ...item.counterexamples, ...(item.keywords ?? [])];
  const privateValues = [task.project.id, task.pointer.taskId, task.target, task.cardRoot, task.raw.projectId,
    ...Object.values(task.components).flatMap(component => [component.worktree, component.commit]),
    ...finding.sources.filter(source => sourceLocator(source) === 'git').map(source => source.locator.path)]
    .filter(value => isText(value) && value.length >= 3);
  const visible = passthrough.join('\n').normalize('NFKC').toLowerCase();
  if (!safeLongText(passthrough) || stationIdentifier.test(visible) ||
    privateValues.some(value => visible.includes(value.normalize('NFKC').toLowerCase()))) return null;
  return {
    topic: item.topic, summary: item.summary, conditions: item.conditions, counterexamples: item.counterexamples,
    keywords: item.keywords ?? [], appliesTo: { versions: [], environment: '共享排查方法' },
    invalidWhen: [], acceptanceIds: [],
  };
}

export function entryContents(fact, binding) {
  const { id: entryId, revision, visibility, sources, receipts, supersedes, verifiedAt, originSha256 } = binding;
  const { topic, summary, keywords, conditions, counterexamples, invalidWhen, acceptanceIds, appliesTo } = fact;
  const { versions, environment, runtimeCheck } = appliesTo;
  const body = Buffer.from([
    '# ' + topic, '', summary, '', '## 成立条件', ...conditions.map(value => '- ' + value),
    '', '## 反例', ...counterexamples.map(value => '- ' + value), '',
  ].join('\n'));
  const metadata = {
    id: entryId, revision, state: 'verified', visibility, verifiedAt, topic, summary, keywords, conditions,
    counterexamples, invalidWhen, acceptanceIds, appliesTo: { versions, environment, runtimeCheck }, supersedes: supersedes ?? null,
    evidenceTypes: [...new Set(sources.map(source => source.type))].sort(),
    sources: visibility === 'shared'
      ? [{ type: 'shared_projection', locator: { topic, id: entryId, revision } }]
      : sources.filter(source => sourceLocator(source) === 'git' &&
        safeLocator([source.locator.component, source.locator.path]) && portableAnchor(source.locator.anchor, safeLocator)).map(minimalSource),
    receiptRefs: visibility === 'shared' ? [] : receipts,
    originSha256,
    bodySha256: sha256(body),
  };
  return { body, metadata: jsonBytes(metadata) };
}
