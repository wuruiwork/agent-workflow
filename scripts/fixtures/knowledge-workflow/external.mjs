import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './sandbox.mjs';

// The DingTalk and workstation skills describe human handoffs. This fake endpoint
// only records the simulated calls and lets a write succeed with a lost reply.
export function fakeEndpoint() {
  const rows = new Map();
  const calls = [];
  return {
    calls,
    read(key) {
      calls.push(['read', key]);
      return rows.get(key);
    },
    write(key, value, loseReply = false) {
      calls.push(['write', key, value]);
      rows.set(key, value);
      if (loseReply) throw new Error('simulated lost reply');
    },
  };
}

export function simulateArchive(endpoint, artifact) {
  if (!artifact.final) return { state: 'skipped' };
  if (!artifact.available) return { state: 'pending', reason: '模拟来源暂不可归档' };
  const key = `archive/${artifact.id}`;
  const existing = endpoint.read(key);
  if (existing) return { state: 'reused', link: existing };
  const link = `https://archive.example.invalid/${artifact.id}`;
  endpoint.write(key, link);
  return { state: 'verified', link: endpoint.read(key) };
}

export function simulateOtaReview(box, tree, event) {
  const { tag, newlyPublished, isOtaRelease } = event;
  if (!isOtaRelease || !newlyPublished || !/^\d+\.\d+\.\d+$/.test(tag)) return { state: 'skipped' };
  const result = box.run('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { cwd: tree });
  if (result.status !== 0) return { state: 'skipped' };
  const commit = result.stdout.trim();
  const common = path.resolve(tree, box.git(tree, 'rev-parse', '--git-common-dir'));
  const receipt = path.join(common, 'dingtalk-ota-docs', 'reviews', `${tag}.md`);
  if (fs.existsSync(receipt)) {
    return { state: readJson(receipt).commit === commit ? 'reused' : 'conflict', commit, receipt };
  }
  writeJson(receipt, { tag, commit });
  return { state: 'verified', commit, receipt };
}

export function simulateStation(box, tree, endpoint, update) {
  if (!update.deployed) return { state: 'skipped' };
  const actual = box.git(tree, 'rev-parse', '--verify', `${update.commit}^{commit}`);
  const tags = box.git(tree, 'tag', '--points-at', actual).split('\n');
  const version = tags.includes(update.confirmedTag) ? update.confirmedTag : actual;
  const key = `station/${update.station}/${update.component}`;
  if (endpoint.read(key) !== version) {
    try {
      endpoint.write(key, version, update.loseReply);
    } catch (error) {
      assert.equal(error.message, 'simulated lost reply');
    }
  }
  assert.equal(endpoint.read(key), version);
  return { state: 'verified', version, deployment: actual, runtime: update.runtime, acceptance: update.acceptance };
}
