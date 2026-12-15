#!/usr/bin/env node
import { handoff, inspectTask } from './lib/audit.mjs';
import { capture } from './lib/captures.mjs';
import { absolute, exitFor, id, integer, isText, KBError, requireThat } from './lib/common.mjs';
import { merge } from './lib/merge.mjs';
import { knowledgeRoot, register, roles } from './lib/registry.mjs';
import { index, prepareMapping, search } from './lib/search.mjs';
import { activePackage, openTask } from './lib/task.mjs';

const commands = {
  register: { required: ['project'], optional: ['worktree', 'directory'] },
  prepare: { required: ['project', 'worktree', 'role'], optional: ['card', 'task', 'package', 'attempt', 'query', 'limit'] },
  index: { required: ['project', 'worktree'], optional: [] },
  capture: { required: ['card', 'package', 'attempt', 'input'], optional: [] },
  check: { required: ['card'], optional: [] },
  merge: { required: ['card'], optional: [] },
  reconcile: { required: ['card'], optional: [] },
};

const usage = [
  'node kb.mjs register --project <id> (--worktree <path> | --directory <path>)',
  'node kb.mjs prepare --project <id> --worktree <path> --role <role> --query <text> [--limit <3–5>]',
  'node kb.mjs prepare --project <id> --worktree <path> --role <role> (--task <id> | --card <path>) [--package <id> --attempt <n>] [--query <text>]',
  'node kb.mjs index --project <id> --worktree <path>',
  'node kb.mjs capture --card <path> --package <id> --attempt <n> --input <path>',
  'node kb.mjs (check | merge | reconcile) --card <path>',
  '各命令可传 --root <绝对路径>。',
];

function parseArguments(argv) {
  const [command, ...flags] = argv;
  requireThat(Object.hasOwn(commands, command), 'INVALID_INPUT', '未知命令。使用 --help 查看用法。');
  const { required, optional } = commands[command];
  const args = Object.create(null);
  const known = new Set([...required, ...optional, 'root']);
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index];
    const value = flags[index + 1];
    const key = flag.slice(2);
    requireThat(flag.startsWith('--') && known.has(key) && !Object.hasOwn(args, key) &&
      isText(value) && !value.startsWith('--'), 'INVALID_INPUT', '参数未知、重复或缺值。');
    args[key] = value;
  }
  requireThat(required.every(key => Object.hasOwn(args, key)), 'INVALID_INPUT', '缺少必填参数。');
  for (const key of ['project', 'task', 'package']) {
    if (args[key] !== undefined) id(args[key], key);
  }
  for (const key of ['root', 'worktree', 'directory', 'card', 'input']) {
    if (args[key] !== undefined) args[key] = absolute(args[key]);
  }
  if (args.attempt !== undefined) {
    requireThat(/^[1-9][0-9]*$/u.test(args.attempt) && integer(Number(args.attempt)),
      'INVALID_INPUT', '尝试须为正整数。');
    args.attempt = Number(args.attempt);
  }
  if (args.limit !== undefined) {
    requireThat(/^[345]$/u.test(args.limit), 'INVALID_INPUT', '结果上限须为 3–5。');
    args.limit = Number(args.limit);
  }
  if (command === 'register') {
    requireThat(Boolean(args.worktree) !== Boolean(args.directory), 'INVALID_INPUT', '工作树和显式目录须二选一。');
  }
  if (command === 'prepare') {
    requireThat(roles.has(args.role), 'INVALID_INPUT', '角色不在现有工作流角色表中。');
    requireThat(!(args.card && args.task) && Boolean(args.package) === Boolean(args.attempt) &&
      (args.task || args.card || (args.query && !args.package)), 'INVALID_INPUT', '任务和查询参数组合无效。');
    requireThat(!(args.task || args.card) || args.package || ['dispatch', 'supervisor'].includes(args.role),
      'INVALID_INPUT', '工作包接手须提供包编号和有效尝试。');
    args.limit ??= 5;
  }
  return { command, args };
}

function prepare(root, args) {
  const { project, observed } = prepareMapping(root, args);
  if (!args.task && !args.card) return search(root, project, { ...args, observed, projectId: args.project });
  const task = openTask(root, { project, taskId: args.task, card: args.card });
  if (!task.legacy && args.package) {
    const current = activePackage(task, args.package);
    requireThat(current.packageData.role === args.role, 'SCOPE_DENIED', '角色与原派单不符。');
    requireThat(current.number === args.attempt, 'VERSION_MISMATCH', '工作包已更新到另一有效尝试。');
  }
  const audit = inspectTask(task);
  const topics = task.knowledge?.topics ?? task.raw.topics;
  const found = search(root, project, { ...args, observed, taskId: task.pointer.taskId,
    termsFromCard: Array.isArray(topics) ? topics : [] });
  return { data: { ...found.data, handoff: handoff(task, audit) }, issues: [...audit.issues, ...found.issues] };
}

function main(argv) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { data: { usage } };
  const { command, args } = parseArguments(argv);
  const root = knowledgeRoot(args.root);
  const options = { allowInjection: Boolean(args.root) };
  switch (command) {
    case 'register': return { data: register(root, args) };
    case 'prepare': return prepare(root, args);
    case 'index': return { data: index(root, args, options) };
    case 'capture': return { data: capture(root, args) };
    case 'check': return inspectTask(openTask(root, { card: args.card }));
    case 'merge':
    case 'reconcile':
      return merge(root, args, { ...options, reconcile: command === 'reconcile' });
  }
}

function report(data, issues, code) {
  const status = code === 0 ? 'ok' : code === 3 ? 'pending' : 'error';
  process.stdout.write(JSON.stringify({ status, data, issues }) + '\n');
  process.exitCode = code;
}

try {
  const { data, issues = [] } = main(process.argv.slice(2));
  const pendingCapture = !issues.length && data?.knowledge && Object.values(data.knowledge).some(item => item.status === 'pending');
  const code = issues.some(issue => exitFor(issue.code) === 1) ? 1 :
    issues.some(issue => exitFor(issue.code) === 2) ? 2 : issues.length || pendingCapture ? 3 : 0;
  report(data, issues, code);
} catch (error) {
  const failure = error instanceof KBError ? error :
    new KBError('IO_ERROR', '本机文件或 Git 操作失败，核对已落盘材料后补差。');
  report(null, [failure.issue], failure.exitCode);
}
