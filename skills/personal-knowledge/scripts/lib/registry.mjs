import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { absolute, contains, id, isId, isObject, jsonBytes, KBError, own, parse, requireThat, sha256 } from './common.mjs';
import { atomic, drop, entries, makeDirs, physical, readOptional, realDirectory, scoped, stat, syncDirectory } from './files.mjs';
import { git, worktree } from './git.mjs';

export const roles = new Set([
  'dispatch', 'supervisor', 'requirements', 'documentation', 'doc-review', 'implementation',
  'code-review', 'offline-test', 'integration', 'deployment',
]);

export function repositoryBoundary(root, directory) {
  requireThat(!contains(directory, root) && !contains(root, directory),
    'SCOPE_DENIED', '知识根须与业务仓库和登记的工作目录分离。');
}

export function knowledgeRoot(value) {
  const given = absolute(value ?? path.join(os.homedir(), '.local', 'share', 'codex-knowledge'));
  const info = stat(given);
  requireThat(!info || info.isDirectory(), 'SCOPE_DENIED', '知识根须为真实目录。');
  const root = physical(given);
  let ancestor = root;
  while (!stat(ancestor)) ancestor = path.dirname(ancestor);
  requireThat(!git(ancestor, ['rev-parse', '--git-dir'], { missing: true }), 'SCOPE_DENIED', '知识根须在 Git 仓库外。');
  requireThat(!info || typeof process.getuid !== 'function' || info.uid === process.getuid(),
    'SCOPE_DENIED', '知识根须由当前账户持有。');
  return root;
}

function lockOwner(lock) {
  const existing = readOptional(lock, { allowLinked: true });
  if (!existing) return null;
  try {
    const owner = parse(existing);
    return Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.token === 'string' ? owner : {};
  } catch {
    return {};
  }
}

function processStopped(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === 'ESRCH';
  }
  return false;
}

function recoverLock(root, lock) {
  const owner = lockOwner(lock);
  if (!owner) return;
  if (!processStopped(owner.pid)) throw new KBError('BUSY', '知识根有占用中的写锁。');
  const claim = path.join(root, '.lock-recovery');
  try {
    fs.mkdirSync(claim, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new KBError('BUSY', '有另一个进程正在核查失主写锁。');
  }
  try {
    if (lockOwner(lock)?.token === owner.token && processStopped(owner.pid)) drop(lock);
  } finally {
    fs.rmdirSync(claim);
  }
}

export function withLock(root, callback, { recover = false } = {}) {
  makeDirs(root);
  if (stat(root).mode & 0o077) fs.chmodSync(root, 0o700);
  const lock = path.join(root, '.write-lock');
  if (recover) recoverLock(root, lock);
  const token = randomUUID();
  const temp = path.join(root, '.lock-' + token);
  atomic(temp, jsonBytes({ pid: process.pid, token }));
  try {
    try {
      fs.linkSync(temp, lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw new KBError('BUSY', '知识根有占用中的写锁。');
    }
  } finally {
    fs.unlinkSync(temp);
  }
  try {
    syncDirectory(root);
    return callback();
  } finally {
    if (lockOwner(lock)?.token === token) drop(lock);
  }
}

function projectFile(root, project) {
  id(project, '项目');
  return scoped(root, path.join(root, 'registry', 'projects', project + '.json'), { aliases: true });
}

function parseProject(bytes, expected) {
  const project = parse(bytes);
  requireThat(project?.id === expected && Array.isArray(project.roots) && project.roots.length &&
    Array.isArray(project.subscriptions) && Array.isArray(project.tasks),
  'INVALID_INPUT', '项目登记格式无效。');
  for (const root of project.roots) {
    requireThat(isObject(root) && own(root, 'gitCommonDir') !== undefined, 'INVALID_INPUT', '项目根映射格式无效。');
    absolute(root.worktree);
    if (root.gitCommonDir !== null) absolute(root.gitCommonDir);
  }
  return project;
}

export function findProject(root, project) {
  const bytes = readOptional(projectFile(root, project));
  return bytes ? parseProject(bytes, project) : null;
}

export function projects(root, { skipMalformed = false } = {}) {
  const dir = scoped(root, path.join(root, 'registry', 'projects'), { dirs: true });
  const found = [];
  for (const name of entries(dir)) {
    if (!name.endsWith('.json') || !isId(name.slice(0, -5))) continue;
    try {
      const project = findProject(root, name.slice(0, -5));
      if (project) found.push(project);
    } catch (error) {
      if (!skipMalformed || !(error instanceof KBError) || error.issue.code !== 'INVALID_INPUT') throw error;
    }
  }
  return found;
}

function ownerMatches(roots, observed) {
  return roots.some(root => {
    if (root.gitCommonDir) return observed.gitCommonDir === root.gitCommonDir;
    return observed.gitCommonDir === null && contains(root.worktree, observed.worktree);
  });
}

function overlaps(root, observed) {
  if (root.gitCommonDir && observed.gitCommonDir) return root.gitCommonDir === observed.gitCommonDir;
  return contains(root.worktree, observed.worktree) || contains(observed.worktree, root.worktree);
}

export function mapProject(kbRoot, projectId, workingDir, { allowUnknown = false } = {}) {
  const observed = worktree(workingDir, true) ?? { worktree: realDirectory(workingDir), gitCommonDir: null };
  repositoryBoundary(kbRoot, observed.worktree);
  if (observed.gitCommonDir) repositoryBoundary(kbRoot, observed.gitCommonDir);
  const project = findProject(kbRoot, projectId);
  const all = projects(kbRoot, { skipMalformed: true });
  requireThat(!all.some(item => item.id !== projectId && item.roots.some(root => overlaps(root, observed))),
    'SCOPE_DENIED', '调用目录不属于请求的项目。');
  if (!project && allowUnknown) return { project, observed };
  requireThat(project && ownerMatches(project.roots, observed), 'SCOPE_DENIED', '调用目录不属于请求的项目。');
  return { project, observed };
}

export function componentIsMapped(project, component) {
  return ownerMatches(project.roots, component);
}

export function register(root, { project: projectId, worktree: tree, directory }) {
  const observed = tree ? worktree(tree) : { worktree: realDirectory(directory), gitCommonDir: null };
  repositoryBoundary(root, observed.worktree);
  if (observed.gitCommonDir) repositoryBoundary(root, observed.gitCommonDir);
  requireThat(tree || !worktree(directory, true), 'SCOPE_DENIED', 'Git 目录须按工作树登记。');
  return withLock(root, () => {
    const file = projectFile(root, projectId);
    const previous = readOptional(file);
    const project = previous ? parseProject(previous, projectId) :
      { id: projectId, roots: [], subscriptions: [], tasks: [] };
    const clash = projects(root).some(item => item.id !== projectId && item.roots.some(mapping => overlaps(mapping, observed)));
    requireThat(!clash && !project.roots.some(mapping => mapping.worktree === observed.worktree &&
      mapping.gitCommonDir !== observed.gitCommonDir), 'CONFLICT', '目录已登记到不相容的项目映射。');
    const changed = !project.roots.some(mapping => mapping.worktree === observed.worktree &&
      mapping.gitCommonDir === observed.gitCommonDir);
    if (changed) {
      project.roots.push(observed);
      atomic(file, jsonBytes(project), previous && sha256(previous));
    }
    return { projectId, root: observed.worktree, gitCommonDir: observed.gitCommonDir, changed };
  });
}

// The lock is relevant to diagnostics but does not stop reads of published versions.
export function lockIssue(root) {
  const lock = path.join(root, '.write-lock');
  const info = stat(lock);
  if (!info) return null;
  // A hard link briefly exists until the parent removes its temporary name.
  if (info.nlink > 1) return { code: 'BUSY', message: '知识根有占用中的写锁。' };
  const owner = lockOwner(lock);
  if (!owner) return null;
  return processStopped(owner.pid)
    ? { code: 'UNFINISHED_WRITE', message: '发现已停止进程的写锁，可由授权负责人执行补差。' }
    : { code: 'BUSY', message: '知识根有占用中的写锁。' };
}
