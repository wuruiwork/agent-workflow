import path from 'node:path';
import {
  canonical, isObject, jsonBytes, KBError, normalized, parse, requireThat, sha256, stableCompare,
} from './common.mjs';
import { atomic, readOptional, scoped } from './files.mjs';
import { disputedRevisions, latestEntries, personalRules, publication, publishedTopics, subscribedTopics, usableEntry } from './library.mjs';
import { mapProject, withLock } from './registry.mjs';
import { faultAt } from './transaction.mjs';

function visibleEntries(root, relevant, options) {
  const visible = [];
  let unavailable = false;
  for (const entry of relevant) {
    const uses = usableEntry(root, entry, options);
    if (uses) visible.push(uses);
    else if (['project', 'task', 'shared'].includes(entry.metadata.visibility)) unavailable = true;
  }
  visible.sort((a, b) => stableCompare(a.id, b.id));
  return { visible, unavailable };
}

function snapshot(root, project, { observed, taskCache = new Map(), taskId } = {}) {
  const issues = [];
  const ownScopes = [{ visibility: 'project', owner: project.id }, { visibility: 'personal', owner: project.id }];
  const personal = latestEntries(root, 'personal', undefined, undefined, issues);
  const relevant = latestEntries(root, 'project', project.id, undefined, issues);
  const byPublisher = new Map();
  for (const topic of new Set([...subscribedTopics(root, project), ...publishedTopics(root, project)])) {
    const publisher = publication(root, topic)?.project;
    if (!publisher) continue;
    if (!byPublisher.has(publisher.id)) byPublisher.set(publisher.id, { project: publisher, scopes: [] });
    byPublisher.get(publisher.id).scopes.push({ visibility: 'shared', owner: topic });
    relevant.push(...latestEntries(root, 'shared', topic, undefined, issues));
  }
  if (taskId) ownScopes.push({ visibility: 'task', owner: project.id });
  const options = { projectId: project.id, taskCache, observed };
  const own = byPublisher.get(project.id);
  const disputed = disputedRevisions(root, project, taskCache, [...ownScopes, ...(own?.scopes ?? [])]);
  byPublisher.delete(project.id);
  for (const publisher of byPublisher.values()) {
    disputed.push(...disputedRevisions(root, publisher.project, taskCache, publisher.scopes));
  }
  const allowed = ({ metadata }) => !disputed.some(item => metadata.visibility === item.visibility &&
    metadata.id === item.id && metadata.revision === item.revision);
  const active = relevant.filter(allowed);
  const activePersonal = personal.filter(allowed);
  const base = visibleEntries(root, active, options);
  const personalIndex = visibleEntries(root, activePersonal, options);
  const entries = [...base.visible, ...personalIndex.visible].sort((a, b) => stableCompare(a.id, b.id));
  const state = { schema: 1, projectId: project.id, entries };
  return { state: { ...state, generation: sha256(canonical(state)) }, ...base, personal: activePersonal, issues, allowed,
    blocked: relevant.length !== active.length || personal.length !== activePersonal.length };
}

function indexFile(root, project) {
  return scoped(root, path.join(root, 'index', project.id + '.json'), { aliases: true });
}

function readIndex(file) {
  const bytes = readOptional(file);
  if (!bytes) return { bytes, previous: null };
  try {
    return { bytes, previous: parse(bytes, 'INDEX_STALE') };
  } catch (error) {
    if (error instanceof KBError && error.issue.code === 'INDEX_STALE') return { bytes, previous: null };
    throw error;
  }
}

export function updateIndex(root, project, { allowInjection, observed } = {}) {
  faultAt('before-index', allowInjection);
  const { state } = snapshot(root, project, { observed });
  const file = indexFile(root, project);
  const { bytes, previous } = readIndex(file);
  if (!isObject(previous) || canonical(previous) !== canonical(state)) {
    atomic(file, jsonBytes(state), bytes && sha256(bytes));
  }
  return { generation: state.generation, count: state.entries.length };
}

export function index(root, args, options) {
  // Check first so denied writes cannot create a knowledge root.
  mapProject(root, args.project, args.worktree);
  return withLock(root, () => {
    const { project, observed } = mapProject(root, args.project, args.worktree);
    return updateIndex(root, project, { ...options, observed });
  });
}

function terms(query) {
  const words = query.match(/[a-z0-9][a-z0-9_.-]*|[\p{Script=Han}]+/gu) ?? [];
  const tokens = new Set(words);
  for (const word of words) {
    const letters = Array.from(word);
    if (!/\p{Script=Han}/u.test(word) || letters.length < 3) continue;
    for (let index = 0; index + 1 < letters.length; index += 1) tokens.add(letters.slice(index, index + 2).join(''));
  }
  return [...tokens];
}

function weight(entry, query, tokens) {
  const primary = [entry.topic, ...(entry.keywords ?? [])].map(normalized);
  const contextual = [
    entry.summary, ...entry.conditions, ...entry.counterexamples, ...entry.invalidWhen,
    ...entry.sources.flatMap(source => [source.locator.anchor, source.locator.path].filter(value => typeof value === 'string')),
  ].map(normalized);
  if (!query) return 0;
  let points = 0;
  for (const field of primary) {
    if (field === query) points += 40;
    else if (field.length >= 2 && (field.includes(query) || query.includes(field))) points += 18;
  }
  for (const field of contextual) {
    if (field.includes(query)) points += 8;
  }
  for (const token of tokens) {
    const match = fields => fields.some(field => field.includes(token));
    if (match(primary)) points += 4;
    else if (match(contextual)) points += 2;
  }
  for (const version of entry.appliesTo.versions) {
    if (query.includes(normalized(version))) points += 10;
  }
  return points;
}

export function search(root, project, { role, query, taskId, projectId, limit, observed, termsFromCard = [] }) {
  const rules = personalRules(root, project?.id ?? projectId, role, Boolean(project));
  const guidance = '从当前获准的代码、规范和原始记录回查。';
  if (!project) return { data: { matches: [], rules, search: 'degraded', next: guidance }, issues: [] };
  const taskCache = new Map();
  const { state, unavailable, visible, personal, blocked, issues, allowed } = snapshot(root, project, { observed, taskCache, taskId });
  const { previous } = readIndex(indexFile(root, project));
  const stale = !isObject(previous) || canonical(previous) !== canonical(state);
  if (stale) issues.push(new KBError('INDEX_STALE', '索引待重建，已直接核对稳定文件和权限。').issue);
  if (unavailable) issues.push(new KBError('EVIDENCE_UNAVAILABLE', '有项目内证据待核，已从可见范围移除。').issue);
  if (blocked) issues.push(new KBError('CONFLICT', '有同适用范围的结论待核，已从当前查询移除。').issue);
  const contextual = taskId ? latestEntries(root, 'task', project.id, taskId, issues).filter(allowed) : [];
  const scoped = visibleEntries(root, [...personal, ...contextual], { projectId: project.id, role, taskId, taskCache, observed });
  if (scoped.unavailable) issues.push(new KBError('EVIDENCE_UNAVAILABLE', '有任务内证据待核，已从可见范围移除。').issue);
  const combined = normalized([query, ...termsFromCard].filter(value => typeof value === 'string').join(' '));
  const tokens = terms(combined);
  const matches = [...visible, ...scoped.visible].map(entry => ({ entry, points: weight(entry, combined, tokens) }))
    .filter(({ points }) => points > 0)
    .sort((a, b) => b.points - a.points || stableCompare(a.entry.id, b.entry.id))
    .slice(0, limit).map(({ entry }) => entry);
  return {
    data: {
      matches, rules, search: issues.length ? 'degraded' : matches.length ? 'matched' : 'no_match',
      ...(matches.length ? {} : { next: guidance }),
    },
    issues,
  };
}

export function prepareMapping(root, args) {
  const mapping = mapProject(root, args.project, args.worktree, { allowUnknown: true });
  if (!mapping.project) requireThat(!args.card && !args.task, 'SCOPE_DENIED', '未登记项目无法读取任务卡。');
  return mapping;
}
