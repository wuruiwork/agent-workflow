import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const resolver = fileURLToPath(new URL('../skills/personal-dev-workflow/scripts/resolve-session-model.mjs', import.meta.url));
const installer = fileURLToPath(new URL('./install-workflow.mjs', import.meta.url));

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-session-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(file, args, cwd) {
  const result = spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

function query(cwd, args, file = resolver) {
  const result = run(file, args, cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function rejects(cwd, args, error, status = 1) {
  const result = run(resolver, args, cwd);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, error);
}

function overrideFile(project) {
  const dir = path.join(project, '.claude', 'flows');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'session-models.json');
}

function writeOverride(project, table) {
  const file = overrideFile(project);
  fs.writeFileSync(file, JSON.stringify(table));
  return file;
}

test('内置角色按约定使用三个固定组合，查询可重复且不创建配置', (t) => {
  const cwd = sandbox(t);
  const presets = [
    { model: 'gpt-6.2-sol', reasoning_effort: 'medium', roles: ['dispatch', 'requirements', 'documentation', 'offline-test', 'deployment'] },
    { model: 'gpt-6.2-sol', reasoning_effort: 'high', roles: ['implementation'] },
    { model: 'gpt-6.2-astra', reasoning_effort: 'high', roles: ['supervisor', 'doc-review', 'code-review', 'integration'] },
  ];
  for (const { model, reasoning_effort, roles } of presets) {
    for (const role of roles) {
      assert.deepEqual(query(cwd, [role]), { role, host: 'codex', model, reasoning_effort, source: 'builtin' });
    }
  }
  assert.equal(run(resolver, ['implementation'], cwd).stdout, run(resolver, ['implementation'], cwd).stdout);
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('项目按宿主和角色局部覆盖，显式参数逐字段优先，查询不改配置', (t) => {
  const cwd = sandbox(t);
  const project = path.join(cwd, '另一个 项目');
  const file = writeOverride(project, {
    codex: { implementation: { model: 'project-model', reasoning_effort: 'project-effort' } },
    claude: { 'doc-review': { model: 'local-claude', reasoning_effort: 'local-effort' } },
  });
  const original = fs.readFileSync(file);
  const projectOptions = ['--project', project];
  const preset = {
    role: 'implementation', host: 'codex', model: 'project-model', reasoning_effort: 'project-effort', source: 'project',
  };
  assert.deepEqual(query(project, ['implementation']), preset);
  assert.deepEqual(query(cwd, ['implementation', ...projectOptions]), preset);
  assert.deepEqual(query(cwd, ['implementation', '--project', path.basename(project)]), preset);
  assert.deepEqual(query(cwd, ['implementation', '--model', 'specified', ...projectOptions]), { ...preset, model: 'specified' });
  assert.deepEqual(query(cwd, ['implementation', '--reasoning-effort', 'specified', ...projectOptions]), { ...preset, reasoning_effort: 'specified' });
  assert.deepEqual(query(cwd, ['doc-review', '--host', 'claude', ...projectOptions]), {
    role: 'doc-review', host: 'claude', model: 'local-claude', reasoning_effort: 'local-effort', source: 'project',
  });
  assert.equal(query(cwd, ['documentation', ...projectOptions]).source, 'builtin');
  assert.deepEqual(query(cwd, ['documentation', '--model', 'specified']), {
    role: 'documentation', host: 'codex', model: 'specified', reasoning_effort: 'medium', source: 'builtin',
  });
  assert.deepEqual(fs.readFileSync(file), original);
});

test('未配置宿主只接受完整显式组合，原型成员不可充当角色或预设', (t) => {
  const cwd = sandbox(t);
  writeOverride(cwd, {
    codex: { constructor: { model: 'hidden', reasoning_effort: 'hidden' } },
  });
  const explicit = ['--model', 'custom-model', '--reasoning-effort', 'custom-effort'];
  for (const role of ['unknown', 'constructor', 'toString', '__proto__']) {
    rejects(cwd, [role, ...explicit], /未知会话角色/);
  }
  for (const host of ['another-host', 'constructor', 'toString', '__proto__']) {
    rejects(cwd, ['implementation', '--host', host, '--model', 'custom-model'], /没有角色 implementation 的预设/);
  }
  rejects(cwd, ['implementation', '--host', 'another-host', '--reasoning-effort', 'custom-effort'], /没有角色 implementation 的预设/);
  for (const host of ['another-host', 'codex']) {
    assert.deepEqual(query(cwd, ['implementation', '--host', host, ...explicit]), {
      role: 'implementation', host, model: 'custom-model', reasoning_effort: 'custom-effort', source: 'explicit',
    });
  }
});

test('与查询相关的损坏配置报错，其他宿主或角色不阻断有效查询', (t) => {
  const cwd = sandbox(t);
  writeOverride(cwd, {
    codex: { implementation: { model: 'missing' }, 'code-review': null },
    other: [],
  });
  assert.equal(query(cwd, ['deployment']).source, 'builtin');
  rejects(cwd, ['deployment', '--host', 'other'], /宿主 other 的角色表须为对象/);
  rejects(cwd, ['implementation'], /codex\/implementation.*同时提供/);
  rejects(cwd, ['implementation', '--model', 'specified', '--reasoning-effort', 'specified'], /codex\/implementation.*同时提供/);
  rejects(cwd, ['code-review'], /codex\/code-review.*同时提供/);

  const file = writeOverride(cwd, { codex: { implementation: { model: 12, reasoning_effort: '   ' } } });
  rejects(cwd, ['implementation'], /codex\/implementation.*同时提供/);
  for (const content of ['{', Buffer.from([0xff])]) {
    fs.writeFileSync(file, content);
    rejects(cwd, ['deployment'], /有效的 UTF-8 JSON/);
  }
  fs.writeFileSync(file, '[]');
  rejects(cwd, ['deployment'], /根节点须为对象/);
});

test('有效项目缺失覆盖时使用内置预设，无效路径和参数明确报错', (t) => {
  const cwd = sandbox(t);
  assert.equal(query(cwd, ['implementation', '--project', cwd]).source, 'builtin');
  const file = overrideFile(cwd);
  assert.equal(query(cwd, ['implementation']).source, 'builtin');
  fs.mkdirSync(file);
  rejects(cwd, ['implementation'], /无法读取角色预设.*路径须指向文件/);
  fs.rmdirSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(cwd, 'missing.json'), file);
    rejects(cwd, ['implementation'], /无法读取角色预设/);
  }
  const notDirectory = path.join(cwd, 'project-file');
  fs.writeFileSync(notDirectory, 'not a directory');
  rejects(cwd, ['implementation', '--project', notDirectory], /项目根路径须指向目录/);
  rejects(cwd, ['implementation', '--project', '不存在的 项目'], /项目根目录不存在.*不存在的 项目/);

  rejects(cwd, [], /用法/, 2);
  rejects(cwd, ['implementation', '--unknown', 'something'], /未知选项/, 2);
  rejects(cwd, ['implementation', '--host', ''], /缺少有效的 --host 参数/, 2);
  rejects(cwd, ['implementation', '--project'], /缺少有效的 --project 参数/, 2);
  rejects(cwd, ['implementation', '--model', '--reasoning-effort', 'high'], /缺少有效的 --model 参数/, 2);
  rejects(cwd, ['implementation', '--model', '   '], /缺少有效的 --model 参数/, 2);
  rejects(cwd, ['implementation', '--host', 'codex', '--host', 'other'], /重复选项/, 2);
});

test('仅复制安装包含可从其他目录运行的查询器和预设', (t) => {
  const cwd = sandbox(t);
  const installPath = path.join(cwd, '隔离 安装', 'skills');
  const result = run(installer, [installPath], cwd);
  assert.equal(result.status, 0, result.stderr);
  const installedResolver = path.join(installPath, 'personal-dev-workflow', 'scripts', 'resolve-session-model.mjs');
  const project = path.join(cwd, '目标 项目');
  writeOverride(project, { codex: { implementation: { model: 'project-model', reasoning_effort: 'project-effort' } } });
  assert.deepEqual(query(cwd, ['implementation', '--project', project], installedResolver), {
    role: 'implementation', host: 'codex', model: 'project-model', reasoning_effort: 'project-effort', source: 'project',
  });
  assert.deepEqual(query(cwd, ['integration'], installedResolver), {
    role: 'integration', host: 'codex', model: 'gpt-6.2-astra', reasoning_effort: 'high', source: 'builtin',
  });
});
