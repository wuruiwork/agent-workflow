import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isCommit, KBError, requireThat } from './common.mjs';
import { physical, realDirectory, stat } from './files.mjs';

export function git(directory, args, { missing, input, env: extra = {} } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    LC_ALL: 'C',
  }, extra);
  const result = spawnSync('git', ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsync=all',
    '-C', directory, ...args],
    { input, env, maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw new KBError('IO_ERROR', '本机 Git 无法运行或读取结果。');
  if (result.status === 0) return result.stdout;
  if (missing) return null;
  throw new KBError('IO_ERROR', '本机 Git 未完成操作。');
}

export function worktree(input, optional = false) {
  const workingDir = realDirectory(input);
  const top = git(workingDir, ['rev-parse', '--show-toplevel'], { missing: true });
  if (!top && optional) return null;
  requireThat(top, 'SCOPE_DENIED', '目录不是可核验的 Git 工作树。');
  const root = physical(top.toString().trimEnd());
  const common = git(root, ['rev-parse', '--git-common-dir']).toString().trimEnd();
  return { worktree: root, gitCommonDir: physical(path.resolve(root, common)) };
}

export function fullCommit(directory, commit) {
  if (!isCommit(commit)) return false;
  const object = git(directory, ['rev-parse', '--verify', commit + '^{commit}'], { missing: true });
  return object?.toString().trimEnd() === commit;
}

export function head(directory) {
  return git(directory, ['rev-parse', '--verify', 'HEAD^{commit}'], { missing: true })?.toString().trimEnd() ?? null;
}

export function trulyIgnored(directory, target) {
  return git(directory, ['check-ignore', '-q', '--', target], { missing: true }) !== null &&
    git(directory, ['ls-files', '-z', '--', target]).length === 0;
}

export function gitPath(value) {
  requireThat(typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) &&
    !value.includes('\\') && !/[\0\r\n]/u.test(value) &&
    !value.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'),
  'INVALID_INPUT', 'Git 证据须使用无穿越段的仓库相对文件路径。');
  return value;
}

export function blob(directory, commit, file) {
  if (!fullCommit(directory, commit)) return null;
  const literal = ':(literal)' + gitPath(file);
  const tree = git(directory, ['ls-tree', '-z', '--full-tree', commit, '--', literal], { missing: true });
  const sha = tree?.toString().match(/^100(?:644|755) blob ([a-f0-9]+)\t/u)?.[1];
  return sha ? git(directory, ['cat-file', 'blob', sha], { missing: true }) : null;
}

export function libraryRepo(library) {
  const marker = path.join(library, '.git');
  if (!stat(marker)) {
    git(library, ['init', '--quiet', '--template=', '--initial-branch=main']);
  }
  requireThat(stat(marker)?.isDirectory() && !stat(path.join(marker, 'commondir')) &&
    !stat(path.join(marker, 'objects', 'info', 'alternates')), 'SCOPE_DENIED', '知识目录须使用独立本地 Git 库。');
  for (const name of ['config', 'HEAD', 'index', 'packed-refs']) {
    const info = stat(path.join(marker, name));
    requireThat(!info || (info.isFile() && info.nlink === 1), 'SCOPE_DENIED', '知识 Git 存在链接或不支持的目标。');
  }
  for (const name of ['objects', 'refs', 'logs']) requireGitTree(path.join(marker, name), name === 'logs');
  const repo = worktree(library);
  requireThat(repo.worktree === physical(library) && repo.gitCommonDir === physical(marker) &&
    !git(library, ['remote']).length, 'SCOPE_DENIED', '知识目录须使用无远端的独立本地 Git 库。');
  const base = head(library);
  if (base) {
    const tracked = git(library, ['ls-tree', '-r', '--name-only', '-z', base]).toString().split('\0').filter(Boolean);
    requireThat(tracked.every(name => trackedPath.test(name)), 'SCOPE_DENIED', '知识 Git 现有版本包含允许清单之外的文件。');
  }
  return base;
}

function requireGitTree(dir, appendOnly) {
  const info = stat(dir);
  if (!info) return;
  requireThat(info.isDirectory(), 'SCOPE_DENIED', '知识 Git 存在链接或不支持的目标。');
  for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
    requireThat(child.isFile() || child.isDirectory(), 'SCOPE_DENIED', '知识 Git 存在链接或不支持的目标。');
    const file = path.join(dir, child.name);
    if (child.isDirectory()) requireGitTree(file, appendOnly);
    else if (appendOnly) requireThat(stat(file)?.nlink === 1, 'SCOPE_DENIED', '知识 Git 日志存在链接目标。');
  }
}

const trackedPath = /^(?:projects\/[A-Za-z0-9_-]{1,80}\/|personal\/|shared\/[A-Za-z0-9_-]{1,80}\/)[A-Za-z0-9_-]{1,80}\/[1-9][0-9]*\.(?:md|json)$/u;

export function commitLibrary(library, fileNames, workDir) {
  const base = libraryRepo(library);
  requireThat(fileNames.length > 0 && fileNames.every(name => trackedPath.test(name)), 'SCOPE_DENIED', '知识 Git 提交路径不在允许清单内。');
  const indexDir = fs.mkdtempSync(path.join(workDir, '.git-index-'));
  const opts = { env: { GIT_INDEX_FILE: path.join(indexDir, 'index') } };
  try {
    git(library, ['read-tree', ...(base ? [base] : ['--empty'])], opts);
    for (const file of fileNames) {
      // Write the approved bytes directly, with no clean filters or attributes.
      const bytes = fs.readFileSync(path.join(library, file));
      const object = git(library, ['hash-object', '-w', '--stdin'], { input: bytes }).toString().trimEnd();
      git(library, ['update-index', '--add', '--cacheinfo', '100644', object, file], opts);
    }
    const changed = git(library, ['diff', '--cached', '--name-only', '--no-renames', '-z'], opts)
      .toString().split('\0').filter(Boolean);
    requireThat(changed.every(name => fileNames.includes(name) && trackedPath.test(name)),
      'SCOPE_DENIED', '知识 Git 暂存清单存在未批准的文件。');
    if (!changed.length) return base;
    const tree = git(library, ['write-tree'], opts).toString().trimEnd();
    const commit = git(library, ['-c', 'user.name=Local Knowledge', '-c', 'user.email=knowledge@localhost',
      'commit-tree', tree, ...(base ? ['-p', base] : []), '-m', 'Record verified local knowledge']).toString().trimEnd();
    const updated = git(library, ['update-ref', 'HEAD', commit, base ?? '0'.repeat(commit.length)], { missing: true });
    requireThat(updated, 'CONFLICT', '知识 Git 版本已被同时改动。');
    // Keep the repository index in sync only when it was clean/absent. The
    // transaction never incorporates or discards independently staged work.
    const realIndex = path.join(library, '.git', 'index');
    if (!stat(realIndex) || !git(library, ['diff', '--cached', '--name-only', ...(base ? [base] : [])]).length) {
      git(library, ['read-tree', commit]);
    }
    return commit;
  } finally {
    fs.rmSync(indexDir, { recursive: true, force: true });
  }
}
