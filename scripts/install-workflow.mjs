#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const skills = [
  'personal-dev-workflow',
  'technical-doc-templates',
  'personal-doc-review',
  'personal-knowledge',
];
const bundledSkills = fileURLToPath(new URL('../skills/', import.meta.url));
const usage = '用法: node scripts/install-workflow.mjs <skills-dir>';

function sameTree(source, destination) {
  const sourceEntry = fs.lstatSync(source);
  const installedEntry = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (sourceEntry.isDirectory() && installedEntry?.isDirectory()) {
    const sourceNames = fs.readdirSync(source);
    const installedNames = fs.readdirSync(destination);
    return sourceNames.length === installedNames.length
      && sourceNames.every(name => sameTree(path.join(source, name), path.join(destination, name)));
  }
  return sourceEntry.isFile() && installedEntry?.isFile()
    && fs.readFileSync(source).equals(fs.readFileSync(destination));
}

function installWorkflow(skillsDirectory) {
  const pending = [];
  const current = [];
  for (const skill of skills) {
    const source = path.join(bundledSkills, skill);
    const destination = path.join(skillsDirectory, skill);
    if (!fs.lstatSync(path.join(source, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`缺少随仓库分发的技能: ${source}`);
    }
    if (!fs.lstatSync(destination, { throwIfNoEntry: false })) {
      pending.push({ source, destination });
    } else if (!sameTree(source, destination)) {
      throw new Error(`目标存在不同版本或符号链接，已保留: ${destination}`);
    } else {
      current.push(destination);
    }
  }

  fs.mkdirSync(skillsDirectory, { recursive: true });
  const created = [];
  try {
    for (const { source, destination } of pending) {
      // 先独占创建目录，避免并发安装覆盖已经存在的同名项。
      fs.mkdirSync(destination);
      created.push(destination);
      // 目标根由本次安装创建，允许复制到其中，同时保留已有文件。
      fs.cpSync(source, destination, { recursive: true, force: false });
    }
  } catch (error) {
    const cleanupErrors = [];
    for (const destination of created.reverse()) {
      try {
        fs.rmSync(destination, { recursive: true, force: true });
      } catch (cleanupError) {
        cleanupErrors.push(`${destination}: ${cleanupError.message}`);
      }
    }
    if (cleanupErrors.length) {
      throw new Error(`${error.message}\n安装回滚失败:\n${cleanupErrors.join('\n')}`, { cause: error });
    }
    throw error;
  }

  for (const destination of current) {
    console.log(`已是当前版本: ${destination}`);
  }
  for (const destination of created) {
    console.log(`已安装: ${destination}`);
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(usage);
} else if (args.length !== 1 || !args[0] || args[0].startsWith('-')) {
  console.error(usage);
  process.exitCode = 2;
} else {
  try {
    installWorkflow(path.resolve(args[0]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
