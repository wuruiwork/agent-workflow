import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const portableInstaller = path.join(repoRoot, 'scripts', 'install-workflow.mjs');
const skillNames = ['personal-dev-workflow', 'technical-doc-templates', 'personal-doc-review'];
const portableSkillNames = [...skillNames, 'personal-knowledge'];
const bash = '/bin/bash';
const noBash = process.platform === 'win32' || !fs.existsSync(bash);

function makeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-bootstrap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(command, args, cwd, env = { ...shellEnvironment(cwd), PATH: process.env.PATH }) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 15_000 });
  assert.ifError(result.error);
  return result;
}

function assertSuccess(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

function assertCopy(expected, actual) {
  const source = fs.lstatSync(expected);
  const target = fs.lstatSync(actual);
  assert.equal(target.isDirectory(), source.isDirectory(), actual);
  if (source.isDirectory()) {
    const entries = fs.readdirSync(expected).sort();
    assert.deepEqual(fs.readdirSync(actual).sort(), entries, actual);
    for (const entry of entries) {
      assertCopy(path.join(expected, entry), path.join(actual, entry));
    }
  } else {
    assert.ok(target.isFile(), actual);
    assert.deepEqual(fs.readFileSync(actual), fs.readFileSync(expected), actual);
  }
}

function shellEnvironment(sandbox) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: path.join(sandbox, 'home'),
    USERPROFILE: path.join(sandbox, 'home'),
    XDG_CONFIG_HOME: path.join(sandbox, 'xdg-config'),
    XDG_DATA_HOME: path.join(sandbox, 'xdg-data'),
    CODEX_HOME: path.join(sandbox, '甲 机配置', 'Codex Config'),
    CLAUDE_CONFIG_DIR: path.join(sandbox, '乙 机配置', 'Claude Config'),
    AGENT_WORKFLOW_WORKSPACES: path.join(sandbox, '临时 工作区'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(sandbox, 'gitconfig'),
  };
}

test('Node 接入在两套空白配置中安装相同技能与三个模板，并可重复运行', (t) => {
  const sandbox = makeSandbox(t);
  const targets = [
    path.join(sandbox, '第一台 电脑', 'skills'),
    path.join(sandbox, '第二台 电脑', 'skills'),
  ];
  const localOnly = path.join(targets[0], '现有 偏好.txt');
  for (const target of targets) {
    assertSuccess(run(process.execPath, [portableInstaller, target], sandbox));
    const templates = path.join(target, 'technical-doc-templates', 'assets');
    assert.deepEqual(fs.readdirSync(templates).sort(), [
      'api-contract.md',
      'api-quick-reference.html',
      'backend-implementation.md',
    ]);
    assert.deepEqual(fs.readdirSync(target).sort(), [...portableSkillNames].sort());
    for (const skill of portableSkillNames) {
      assertCopy(path.join(repoRoot, 'skills', skill), path.join(target, skill));
    }

    const roleScript = path.join(target, 'personal-dev-workflow', 'scripts', 'resolve-session-model.mjs');
    const role = run(process.execPath, [roleScript, 'implementation', '--project', sandbox], sandbox);
    assertSuccess(role);
    assert.equal(JSON.parse(role.stdout).role, 'implementation');

    const registryRoot = path.join(path.dirname(target), '知识 根');
    const sampleDirectory = path.join(sandbox, '样例项目');
    fs.mkdirSync(sampleDirectory, { recursive: true });
    const kb = path.join(target, 'personal-knowledge', 'scripts', 'kb.mjs');
    const result = run(process.execPath, [kb, 'register', '--root', registryRoot,
      '--project', 'sample', '--directory', sampleDirectory], sandbox);
    assertSuccess(result);
    assert.equal(JSON.parse(result.stdout).data.projectId, 'sample');
  }

  fs.writeFileSync(localOnly, 'keep the local preferences\n');
  const repeated = run(process.execPath, [portableInstaller, targets[0]], sandbox);
  assertSuccess(repeated);
  assert.equal((repeated.stdout.match(/已是当前版本:/g) ?? []).length, portableSkillNames.length);
  assert.equal(fs.readFileSync(localOnly, 'utf8'), 'keep the local preferences\n');
  for (const skill of portableSkillNames) {
    assertCopy(path.join(targets[1], skill), path.join(targets[0], skill));
  }
});

test('仅复制安装后，文档编写与独立复审能沿相对链接找到可读性规则', (t) => {
  const sandbox = makeSandbox(t);
  const target = path.join(sandbox, '新电脑 配置', 'skills');
  assertSuccess(run(process.execPath, [portableInstaller, target], sandbox));

  const workflow = path.join(target, 'personal-dev-workflow');
  const review = path.join(target, 'personal-doc-review');
  const entry = path.join(review, 'SKILL.md');
  const guide = path.join(review, 'references', 'technical-review.md');
  const stages = path.join(workflow, 'references', 'development-stages.md');

  function assertLink(source, destination) {
    const text = fs.readFileSync(source, 'utf8');
    const links = Array.from(text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g),
      ([, href]) => path.resolve(path.dirname(source), href));
    assert.ok(links.includes(destination), `${source} 未引用 ${destination}`);
    assert.ok(fs.statSync(destination).isFile(), destination);
  }
  assertLink(path.join(workflow, 'SKILL.md'), entry);
  assertLink(path.join(workflow, 'SKILL.md'), path.join(target, 'personal-knowledge', 'SKILL.md'));
  assertLink(stages, entry);
  assertLink(stages, guide);
  assertLink(path.join(workflow, 'references', 'multi-session.md'), entry);
  assertLink(entry, guide);
});

test('Node 接入保留不同版本并在写入任何新技能前报告冲突', (t) => {
  const sandbox = makeSandbox(t);
  for (const skill of portableSkillNames) {
    const target = path.join(sandbox, `自定义 ${skill}`, 'skills');
    const existing = path.join(target, skill);
    const original = 'locally customized skill\n';
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'SKILL.md'), original);

    const result = run(process.execPath, [portableInstaller, target], sandbox);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok((result.stdout + result.stderr).includes(skill));
    assert.deepEqual(fs.readdirSync(target), [skill]);
    assert.deepEqual(fs.readdirSync(existing), ['SKILL.md']);
    assert.equal(fs.readFileSync(path.join(existing, 'SKILL.md'), 'utf8'), original);
  }

  assert.equal(run(process.execPath, [portableInstaller], sandbox).status, 2);
});

test('Node 接入保留同版内容的符号链接及目标，预检失败前不创建技能', {
  skip: process.platform === 'win32',
}, (t) => {
  const sandbox = makeSandbox(t);
  const target = path.join(sandbox, '目标 skills');
  const copied = path.join(sandbox, '链接目标');
  const source = path.join(repoRoot, 'skills', 'personal-knowledge');
  fs.cpSync(source, copied, { recursive: true });
  fs.mkdirSync(target);
  const link = path.join(target, 'personal-knowledge');
  fs.symlinkSync(copied, link);

  const result = run(process.execPath, [portableInstaller, target], sandbox);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /personal-knowledge/);
  assert.deepEqual(fs.readdirSync(target), ['personal-knowledge']);
  assert.equal(fs.readlinkSync(link), copied);
  assertCopy(source, copied);
});

test('Node 接入在第二个技能复制失败时清除本次写入并保留已安装的同版技能', (t) => {
  const sandbox = makeSandbox(t);
  const preload = path.join(sandbox, 'fail-template-copy.cjs');
  const firstSkill = path.join(repoRoot, 'skills', 'personal-dev-workflow');
  const fault = 'injected template copy failure';
  fs.writeFileSync(preload, `
const fs = require('node:fs');
const path = require('node:path');
const copy = fs.cpSync;
fs.cpSync = (source, destination, options) => {
  if (path.basename(source) === 'technical-doc-templates') {
    fs.mkdirSync(destination, { recursive: true });
    fs.writeFileSync(path.join(destination, 'partial.txt'), 'partial installation');
    throw new Error(${JSON.stringify(fault)});
  }
  return copy(source, destination, options);
};
`);

  const clean = path.join(sandbox, '空白 技能');
  const firstFailure = run(process.execPath, ['--require', preload, portableInstaller, clean], sandbox);
  assert.equal(firstFailure.status, 1, firstFailure.stdout + firstFailure.stderr);
  assert.ok(firstFailure.stderr.includes(fault), firstFailure.stderr);
  for (const skill of portableSkillNames) {
    assert.ok(!fs.existsSync(path.join(clean, skill)), skill);
  }

  const occupied = path.join(sandbox, '已装 同版');
  fs.mkdirSync(occupied);
  fs.cpSync(firstSkill, path.join(occupied, 'personal-dev-workflow'), { recursive: true });
  const secondFailure = run(process.execPath, ['--require', preload, portableInstaller, occupied], sandbox);
  assert.equal(secondFailure.status, 1, secondFailure.stdout + secondFailure.stderr);
  assert.ok(secondFailure.stderr.includes(fault), secondFailure.stderr);
  assert.deepEqual(fs.readdirSync(occupied), ['personal-dev-workflow']);
  assertCopy(firstSkill, path.join(occupied, 'personal-dev-workflow'));
});

test('Bash 安装将两个 Agent 的技能、流程和覆盖写入各自的完整配置路径', { skip: noBash }, (t) => {
  const sandbox = makeSandbox(t);
  const env = shellEnvironment(sandbox);
  const workspace = path.join(env.AGENT_WORKFLOW_WORKSPACES, 'bootstrap-check');
  const overlay = path.join(workspace, 'skills', 'local-check');
  fs.mkdirSync(overlay, { recursive: true });
  fs.writeFileSync(path.join(overlay, 'SKILL.md'), 'local overlay\n');

  assertSuccess(run(bash, [
    path.join(repoRoot, 'install.sh'),
    '--agents=claude,codex',
    '--hosts=',
    '--no-node',
    '--no-input',
    '--no-plugins',
    '--workspace=bootstrap-check',
  ], sandbox, env));

  for (const config of [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) {
    assertCopy(
      path.join(repoRoot, 'flows', 'graph-demo'),
      path.join(config, 'flows', 'graph-demo'),
    );
    for (const skill of skillNames) {
      assertCopy(path.join(repoRoot, 'skills', skill), path.join(config, 'skills', skill));
    }
    assertCopy(overlay, path.join(config, 'skills', 'local-check'));
  }
  assert.deepEqual(fs.readdirSync(sandbox).sort(), ['临时 工作区', '乙 机配置', '甲 机配置'].sort());
});

test('Bash 项目接入生成图流程快照并保留后续编辑的 profile 与策略', { skip: noBash }, (t) => {
  const sandbox = makeSandbox(t);
  const env = shellEnvironment(sandbox);
  const project = path.join(sandbox, '协作 流程项目');
  assertSuccess(run('git', ['init', '-q', project], sandbox, env));
  const initArgs = [path.join(repoRoot, 'scripts', 'init-project.sh'), project, 'graph-demo'];
  assertSuccess(run(bash, initArgs, sandbox, env));

  const profile = path.join(project, '.claude', 'flows', 'profile.yaml');
  const policy = path.join(project, '.skillgate', 'done.yaml');
  const snapshot = path.join(project, '.claude', 'flows', 'flow-graphs', 'graph-demo', 'flow.yaml');
  assert.match(fs.readFileSync(profile, 'utf8'), /^flows: \[graph-demo\]$/m);
  assertCopy(path.join(repoRoot, 'flows', 'graph-demo', 'policy.yaml'), policy);
  assertCopy(path.join(repoRoot, 'flows', 'graph-demo', 'flow.yaml'), snapshot);

  const customProfile = fs.readFileSync(profile, 'utf8') + '\n# local profile\n';
  const customPolicy = fs.readFileSync(policy, 'utf8') + '\n# local policy\n';
  fs.writeFileSync(profile, customProfile);
  fs.writeFileSync(policy, customPolicy);
  assertSuccess(run(bash, initArgs, sandbox, env));
  assert.equal(fs.readFileSync(profile, 'utf8'), customProfile);
  assert.equal(fs.readFileSync(policy, 'utf8'), customPolicy);
  assertCopy(path.join(repoRoot, 'flows', 'graph-demo', 'flow.yaml'), snapshot);
});
