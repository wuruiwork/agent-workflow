import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const cli = path.join(repoRoot, 'skills', 'personal-knowledge', 'scripts', 'kb.mjs');
const guard = fileURLToPath(new URL('offline-guard.cjs', import.meta.url));
export const noNew = { kind: 'no_new', used: [], findings: [] };
export const taskId = 'DEMO-042';
export const projectId = 'sample';

export function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return ref(file);
}

export function writeJson(file, value) {
  return write(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function ref(file) {
  return { path: file, sha256: sha(fs.readFileSync(file)) };
}

export function files(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const target = path.join(directory, entry.name);
      return entry.isDirectory() ? files(target) : [target];
    });
}

export function manifest(root) {
  return Object.fromEntries(files(root).map((file) => [path.relative(root, file), ref(file).sha256]));
}

export function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-workflow-')));
  const home = path.join(root, '隔离 HOME');
  const knowledge = path.join(root, '知识 根');
  const networkLog = path.join(root, 'unexpected-network.log');
  fs.mkdirSync(home);
  t.after(() => {
    try {
      assert.equal(fs.existsSync(networkLog) ? fs.readFileSync(networkLog, 'utf8') : '', '', 'network call attempted');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    CODEX_HOME: path.join(home, '.codex'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Author',
    GIT_COMMITTER_EMAIL: 'author@example.invalid',
    FIXTURE_NETWORK_LOG: networkLog,
  };

  function run(command, args, { cwd = root, extraEnv = {} } = {}) {
    const result = spawnSync(command, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    return result;
  }

  function git(cwd, ...args) {
    const result = run('git', args, { cwd });
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
    return result.stdout.trim();
  }

  function gitRepo(directory, tracked = {}) {
    fs.mkdirSync(directory, { recursive: true });
    git(directory, 'init', '-q');
    write(path.join(directory, '.gitignore'), '/.tmp/\n');
    for (const [file, contents] of Object.entries(tracked)) write(path.join(directory, file), contents);
    git(directory, 'add', '.');
    git(directory, 'commit', '-qm', 'Synthetic starting point');
    return directory;
  }

  function cliArgs(action, args, { entry = cli, rootOverride = knowledge } = {}) {
    return ['--require', guard, entry, action, '--root', rootOverride, ...args];
  }

  function kb(action, args = [], { entry, rootOverride, ...options } = {}) {
    const result = run(process.execPath, cliArgs(action, args, { entry, rootOverride }), options);
    return response(`${action} ${args.join(' ')}`, result.status, result.stdout, result.stderr);
  }

  function kbParallel(action, args = []) {
    return new Promise((resolve, reject) => {
      execFile(process.execPath, cliArgs(action, args), { cwd: root, env, timeout: 15_000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        try {
          resolve(response(action, error?.code ?? 0, stdout, stderr));
        } catch (failure) {
          reject(failure);
        }
      });
    });
  }

  return { root, home, knowledge, env, run, git, gitRepo, kb, kbParallel };
}

function response(command, exit, stdout, stderr) {
  const diagnostic = `${command} (exit ${exit})\n${stdout}\n${stderr}`;
  let body;
  try {
    body = JSON.parse(stdout);
  } catch (error) {
    assert.fail(`${error.message}\n${diagnostic}`);
  }
  assert.ok(['ok', 'pending', 'error'].includes(body.status), diagnostic);
  assert.ok(Object.hasOwn(body, 'data') && Array.isArray(body.issues), diagnostic);
  for (const issue of body.issues) {
    assert.equal(typeof issue.code, 'string', diagnostic);
    assert.equal(typeof issue.message, 'string', diagnostic);
  }
  return { exit, ...body, diagnostic };
}

export function ok(result) {
  assert.equal(result.exit, 0, result.diagnostic);
  assert.equal(result.status, 'ok', result.diagnostic);
  return result.data;
}

export function issue(result, code, exit) {
  if (exit !== undefined) assert.equal(result.exit, exit, result.diagnostic);
  assert.ok(result.issues.some((item) => item.code === code), result.diagnostic);
  return result.data;
}

export function scope(worktree, id = projectId) {
  return ['--project', id, '--worktree', worktree];
}
