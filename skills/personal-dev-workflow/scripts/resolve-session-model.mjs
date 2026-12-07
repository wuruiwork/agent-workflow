#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';

const defaultHost = 'codex';
const builtinFile = fileURLToPath(new URL('../references/session-models.json', import.meta.url));
const usage = '用法: node resolve-session-model.mjs <role> [--host codex] [--project <root>] [--model <ID>] [--reasoning-effort <level>]';
const optionNames = new Set(['--host', '--project', '--model', '--reasoning-effort']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonemptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isArgument(value) {
  return isNonemptyText(value) && !value.startsWith('-');
}

function parseArguments([role, ...args]) {
  if (!isArgument(role)) throw new Error('缺少有效的角色 ID');

  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!optionNames.has(name)) throw new Error(`未知选项：${name}`);
    if (options.has(name)) throw new Error(`重复选项：${name}`);
    if (!isArgument(value)) throw new Error(`缺少有效的 ${name} 参数`);
    options.set(name, value);
  }

  return {
    role,
    host: options.get('--host') ?? defaultHost,
    project: options.get('--project') ?? process.cwd(),
    model: options.get('--model'),
    reasoning_effort: options.get('--reasoning-effort'),
  };
}

function projectOverrideFile(project) {
  const root = path.resolve(project);
  let entry;
  try {
    entry = fs.statSync(root, { throwIfNoEntry: false });
  } catch (error) {
    if (error.code === 'ENOTDIR') throw new Error(`项目根路径须指向目录：${root}`);
    throw new Error(`无法访问项目根目录 ${root}：${error.message}`);
  }
  if (!entry) throw new Error(`项目根目录不存在：${root}`);
  if (!entry.isDirectory()) throw new Error(`项目根路径须指向目录：${root}`);

  try {
    fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK);
  } catch (error) {
    throw new Error(`无法读取项目根目录 ${root}：${error.message}`);
  }
  return path.join(root, '.claude', 'flows', 'session-models.json');
}

function readTable(file, optional = false) {
  let bytes;
  try {
    if (optional && !fs.lstatSync(file, { throwIfNoEntry: false })) return {};
    if (!fs.statSync(file).isFile()) throw new Error('路径须指向文件');
    bytes = fs.readFileSync(file);
  } catch (error) {
    throw new Error(`无法读取角色预设 ${file}：${error.message}`);
  }

  let table;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    table = JSON.parse(text);
  } catch (error) {
    throw new Error(`角色预设须为有效的 UTF-8 JSON：${file}（${error.message}）`);
  }
  if (!isRecord(table)) throw new Error(`角色预设根节点须为对象：${file}`);
  return table;
}

function hostRoles(table, file, host) {
  if (!Object.hasOwn(table, host)) return undefined;
  const roles = table[host];
  if (!isRecord(roles)) throw new Error(`宿主 ${host} 的角色表须为对象：${file}`);
  return roles;
}

function rolePreset(roles, file, host, role) {
  if (!roles || !Object.hasOwn(roles, role)) return undefined;
  const preset = roles[role];
  if (!isRecord(preset) || !Object.hasOwn(preset, 'model') || !Object.hasOwn(preset, 'reasoning_effort')
    || !isNonemptyText(preset.model) || !isNonemptyText(preset.reasoning_effort)) {
    throw new Error(`角色预设 ${host}/${role} 须同时提供 model 和 reasoning_effort：${file}`);
  }
  return preset;
}

function resolve({ role, host, project, model, reasoning_effort }) {
  const projectFile = projectOverrideFile(project);
  const builtin = readTable(builtinFile);
  const knownRoles = hostRoles(builtin, builtinFile, defaultHost);
  if (!knownRoles) throw new Error(`缺少宿主 ${defaultHost} 的内置角色表：${builtinFile}`);
  if (!Object.hasOwn(knownRoles, role)) throw new Error(`未知会话角色：${role}`);

  const projectTable = readTable(projectFile, true);
  const builtinPreset = rolePreset(hostRoles(builtin, builtinFile, host), builtinFile, host, role);
  const projectPreset = rolePreset(hostRoles(projectTable, projectFile, host), projectFile, host, role);
  const preset = projectPreset ?? builtinPreset;

  if (model !== undefined && reasoning_effort !== undefined) {
    return { role, host, model, reasoning_effort, source: 'explicit' };
  }
  if (!preset) {
    throw new Error(`宿主 ${host} 没有角色 ${role} 的预设，请配置固定组合或同时指定 --model 和 --reasoning-effort`);
  }
  return {
    role,
    host,
    model: model ?? preset.model,
    reasoning_effort: reasoning_effort ?? preset.reasoning_effort,
    source: projectPreset ? 'project' : 'builtin',
  };
}

function main() {
  let args;
  try {
    args = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${usage}`);
    process.exitCode = 2;
    return;
  }

  try {
    console.log(JSON.stringify(resolve(args)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

main();
