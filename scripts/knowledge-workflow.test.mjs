import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { fakeEndpoint, simulateArchive, simulateOtaReview, simulateStation } from './fixtures/knowledge-workflow/external.mjs';
import {
  files, issue, makeSandbox, manifest, noNew, ok, projectId, readJson, ref, repoRoot, scope, taskId, write, writeJson,
} from './fixtures/knowledge-workflow/sandbox.mjs';
import { makeTask, queueQuery, queueSummary } from './fixtures/knowledge-workflow/task.mjs';
import './fixtures/knowledge-workflow/review-regressions.mjs';

const codes = (result) => result.issues.map(({ code }) => code);

function contains(value, ...fragments) {
  const serialized = JSON.stringify(value);
  for (const fragment of fragments) assert.ok(serialized.includes(fragment), `Missing ${fragment}\n${serialized}`);
}

function excludes(value, ...fragments) {
  const serialized = JSON.stringify(value);
  for (const fragment of fragments) assert.ok(!serialized.includes(fragment), `Unexpected ${fragment}\n${serialized}`);
}

function currentMatches(result) {
  assert.ok([0, 3].includes(result.exit), result.diagnostic);
  assert.ok(Array.isArray(result.data?.matches), result.diagnostic);
  return result.data.matches;
}

function projectMetadata(box) {
  const directory = path.join(box.knowledge, 'library', 'projects', projectId);
  return files(directory).filter((file) => file.endsWith('.json')).map(readJson);
}

function install(box, target) {
  const result = box.run(process.execPath, [path.join(repoRoot, 'scripts', 'install-workflow.mjs'), target]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

const localArchive = '本地定制：同一文档负责人只归档本次定稿，查重、写入后复读。\n';
const localStation = '本地定制：实际工位成功更新后登记对应组件。\n';

test('AC-02 隔离试装、受控合并和回退保留原定制、卡、原始回执及已核知识', (t) => {
  const box = makeTask(t);
  const config = path.join(box.home, '模拟 Codex');
  const stage = path.join(box.root, '仅复制 安装');
  const guide = path.join(config, 'AGENTS.md');
  const workflow = path.join(config, 'skills', 'personal-dev-workflow', 'SKILL.md');
  const specialized = [
    write(path.join(config, 'skills', 'dingtalk-ota-docs', 'SKILL.md'), localArchive),
    write(path.join(config, 'skills', 'dingtalk-workstation-register', 'SKILL.md'), localStation),
  ];
  write(guide, localStation + '本地分支与宿主规则。\n');
  write(workflow, '# 旧技能\n\n' + localArchive + localStation);
  const before = manifest(config);
  const backup = path.join(box.root, '回退 备份');
  fs.cpSync(config, backup, { recursive: true });
  install(box, stage);
  fs.cpSync(path.join(stage, 'personal-knowledge'), path.join(config, 'skills', 'personal-knowledge'), { recursive: true });
  const stagedWorkflow = path.join(stage, 'personal-dev-workflow', 'SKILL.md');
  write(workflow, fs.readFileSync(stagedWorkflow, 'utf8') + '\n' + localArchive + localStation);
  fs.appendFileSync(guide, '\n参见 skills/personal-knowledge/SKILL.md。\n');
  assert.ok(fs.existsSync(path.join(config, 'skills', 'personal-knowledge', 'SKILL.md')));
  assert.deepEqual(specialized.map(({ path: file }) => ref(file)), specialized);
  assert.match(fs.readFileSync(workflow, 'utf8'), /查重、写入后复读/);
  assert.match(fs.readFileSync(guide, 'utf8'), /本地分支与宿主规则/);
  const entry = path.join(config, 'skills', 'personal-knowledge', 'scripts', 'kb.mjs');
  ok(box.kb('register', ['--project', 'extra-sample', '--directory', config], { entry }));
  box.withEntry();
  const evidenceBefore = manifest(box.taskDir);
  const libraryBefore = manifest(path.join(box.knowledge, 'library'));

  fs.copyFileSync(path.join(backup, 'AGENTS.md'), guide);
  fs.copyFileSync(path.join(backup, 'skills', 'personal-dev-workflow', 'SKILL.md'), workflow);
  fs.rmSync(path.join(config, 'skills', 'personal-knowledge'), { recursive: true });
  assert.deepEqual(manifest(config), before);
  assert.deepEqual(manifest(box.taskDir), evidenceBefore);
  assert.deepEqual(manifest(path.join(box.knowledge, 'library')), libraryBefore);
  fs.rmSync(path.join(box.knowledge, 'index'), { recursive: true, force: true });
  assert.ok(ok(box.index()).count > 0);
  contains(currentMatches(box.query(queueQuery)), queueSummary);
});

test('AC-03 模拟本次定稿归档查重、写后复读及待归档原因', () => {
  const endpoint = fakeEndpoint();
  const final = { id: 'demo-final', final: true, available: true };
  assert.equal(simulateArchive(endpoint, { id: 'draft', final: false }).state, 'skipped');
  assert.deepEqual(simulateArchive(endpoint, { id: 'unavailable', final: true }), {
    state: 'pending', reason: '模拟来源暂不可归档',
  });
  const first = simulateArchive(endpoint, final);
  const repeated = simulateArchive(endpoint, final);
  assert.deepEqual(first, { state: 'verified', link: 'https://archive.example.invalid/demo-final' });
  assert.deepEqual(repeated, { state: 'reused', link: first.link });
  assert.deepEqual(endpoint.calls, [
    ['read', 'archive/demo-final'], ['write', 'archive/demo-final', first.link],
    ['read', 'archive/demo-final'], ['read', 'archive/demo-final'],
  ]);
});

test('AC-03 模拟仅本次 OTA 三段数字新标签触发，附注标签跨 worktree 共用回执', (t) => {
  const box = makeSandbox(t);
  const primary = box.gitRepo(path.join(box.root, '试样 项目'));
  const linked = path.join(box.root, '链接 工作树');
  const original = box.git(primary, 'rev-parse', 'HEAD');
  box.git(primary, 'worktree', 'add', '-q', '--detach', linked, original);
  box.git(primary, 'tag', '-a', '9.8.7', '-m', 'Synthetic annotated release');
  box.git(primary, 'tag', 'v9.8.7');
  box.git(primary, 'tag', '9.8.7-rc1');
  box.git(primary, 'tag', '9.8.6');
  box.git(primary, 'branch', '9.8.5');
  assert.notEqual(box.git(primary, 'rev-parse', 'refs/tags/9.8.7'), original);
  const published = { tag: '9.8.7', newlyPublished: true, isOtaRelease: true };
  for (const event of [
    { ...published, tag: 'v9.8.7' }, { ...published, tag: '9.8.7-rc1' }, { ...published, tag: '9.8.5' },
    { ...published, tag: '9.8.6', newlyPublished: false }, { ...published, tag: undefined, activity: 'commit' },
    { ...published, isOtaRelease: false, activity: 'push' }, { ...published, isOtaRelease: false, activity: 'install' },
  ]) assert.equal(simulateOtaReview(box, primary, event).state, 'skipped');
  assert.equal(fs.existsSync(path.join(primary, '.git', 'dingtalk-ota-docs')), false);

  const first = simulateOtaReview(box, primary, published);
  assert.equal(first.state, 'verified');
  assert.equal(first.commit, original);
  const duplicate = simulateOtaReview(box, linked, published);
  assert.deepEqual(duplicate, { ...first, state: 'reused' });
  box.git(primary, 'commit', '--allow-empty', '-qm', 'A different synthetic commit');
  const changed = box.git(primary, 'rev-parse', 'HEAD');
  box.git(primary, 'tag', '-f', '9.8.7', changed);
  assert.deepEqual(simulateOtaReview(box, linked, published), { ...first, state: 'conflict', commit: changed });
  assert.deepEqual(readJson(first.receipt), { tag: '9.8.7', commit: original });
});

test('AC-03 模拟工位按实际成功组件登记，回执丢失先复读并区分运行与现场验收', (t) => {
  const box = makeSandbox(t);
  const tree = box.gitRepo(path.join(box.root, '模拟 设备源码'));
  const endpoint = fakeEndpoint();
  const tagged = box.git(tree, 'rev-parse', 'HEAD');
  box.git(tree, 'tag', '-a', 'demo-exact', '-m', 'Synthetic exact tag');
  box.git(tree, 'commit', '--allow-empty', '-qm', 'Synthetic untagged commit');
  const untagged = box.git(tree, 'rev-parse', 'HEAD');
  const base = { station: 'demo-station', component: 'demo-app', deployed: true, commit: tagged, confirmedTag: 'demo-exact' };
  for (const activity of ['local-change', 'push', 'tag', 'failed-deployment']) {
    assert.equal(simulateStation(box, tree, endpoint, { ...base, activity, deployed: false }).state, 'skipped');
  }
  assert.deepEqual(endpoint.calls, []);
  const result = simulateStation(box, tree, endpoint, { ...base, loseReply: true, runtime: 'unconfirmed', acceptance: 'pending' });
  assert.deepEqual(result, { state: 'verified', version: 'demo-exact', deployment: tagged, runtime: 'unconfirmed', acceptance: 'pending' });
  simulateStation(box, tree, endpoint, base);
  const other = simulateStation(box, tree, endpoint, { ...base, component: 'demo-worker', commit: untagged });
  assert.equal(other.version, untagged);
  assert.deepEqual(endpoint.calls, [
    ['read', 'station/demo-station/demo-app'], ['write', 'station/demo-station/demo-app', 'demo-exact'],
    ['read', 'station/demo-station/demo-app'], ['read', 'station/demo-station/demo-app'], ['read', 'station/demo-station/demo-app'],
    ['read', 'station/demo-station/demo-worker'], ['write', 'station/demo-station/demo-worker', untagged],
    ['read', 'station/demo-station/demo-worker'],
  ]);
});

test('AC-04 合成历史现象在前三条，分别保留回调、回放、样本和现场适用边界', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const gripSummary = '软件在通信恢复后可自愈，硬件断链仍需在场核验。';
  const manualSummary = '历史手册适用试样版 demo-release-aug，补充仅适用模拟安全步骤。';
  const sampled = '仅在四线程离线样本中记录耗时。';
  box.submit('T', box.finding(), box.finding({
    topic: '右夹爪恢复合成样例', summary: gripSummary, keywords: ['右夹爪'],
    conditions: ['设备通信已恢复'], counterexamples: ['硬件物理断链'],
    sources: [box.gitSource('historical_field', '链路恢复')],
  }), box.finding({
    topic: '手册合成交接', summary: manualSummary, keywords: ['交接手册'],
    conditions: ['历史版本 demo-release-aug'], counterexamples: ['未核对当前版本'],
    sources: [box.gitSource('decision', '手册范围')],
  }), box.finding({
    topic: '合成性能样本', summary: sampled, keywords: ['四线程样本'],
    conditions: ['隔离环境'], counterexamples: ['现场环境未验收'],
    sources: [box.gitSource('isolated_sample', 'replay_final_confirmation', 'test/sample-replay.txt')],
  }));
  ok(box.command('merge'));
  ok(box.index());
  const queue = ok(box.query(queueQuery, { flags: ['--limit', '3'] }));
  assert.equal(queue.search, 'matched');
  assert.ok(queue.matches.length > 0 && queue.matches.length <= 3);
  const hit = queue.matches.find(({ summary }) => summary === queueSummary);
  assert.ok(hit, JSON.stringify(queue.matches));
  contains(hit, '前序拒绝', 'sample_callbacks', 'replay_final_confirmation', box.basis.commits.collector,
    'historical_field', 'offline_test', '队列为空', '事件序号', '拒绝响应', '接收端版本');
  assert.ok(hit.sources.some(({ type, locator }) => type === 'code' && locator.path === 'test/sample-replay.txt'));
  assert.ok(hit.sources.some(({ type, locator }) => type === 'offline_test' &&
    locator.file?.path.endsWith('offline-replay-receipt.txt')));
  contains(ok(box.query('右夹爪')).matches, gripSummary, '硬件物理断链', '链路恢复');
  contains(ok(box.query('交接手册')).matches, manualSummary, '手册范围', 'decision');
  contains(ok(box.query('四线程样本')).matches, sampled, 'isolated_sample', '隔离环境');
  const empty = ok(box.query('xylophone-with-no-matching-trace'));
  assert.equal(empty.search, 'no_match');
  assert.deepEqual(empty.matches, []);
  issue(box.query(queueQuery, { flags: ['--limit', '6'] }), 'INVALID_INPUT', 2);
});

test('AC-05 以 Git 公共目录识别链接 worktree 和子目录，拒绝冒用及独立克隆', (t) => {
  const box = makeTask(t);
  box.withEntry();
  ok(box.index());
  const linked = path.join(box.root, '链接 业务工作树');
  box.git(box.collector, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  const clone = path.join(box.root, '克隆', path.basename(box.collector));
  fs.mkdirSync(path.dirname(clone));
  box.git(box.root, 'clone', '-q', '--local', box.collector, clone);
  contains(ok(box.query(queueQuery, { tree: path.join(linked, 'docs') })).matches, queueSummary);
  assert.equal(ok(box.kb('register', scope(linked))).gitCommonDir, box.components[1].gitCommonDir);
  assert.equal(ok(box.kb('register', scope(linked))).changed, false);
  issue(box.kb('register', scope(linked, 'wrong-project')), 'CONFLICT');
  issue(box.query(queueQuery, { tree: clone }), 'SCOPE_DENIED', 1);
  issue(box.query(queueQuery, { tree: box.workflow }), 'SCOPE_DENIED', 1);
  const cloneMapping = ok(box.kb('register', scope(clone, 'isolated-clone')));
  assert.notEqual(cloneMapping.gitCommonDir, box.components[1].gitCommonDir);
  ok(box.kb('index', scope(clone, 'isolated-clone')));
  assert.deepEqual(ok(box.kb('prepare', [...scope(clone, 'isolated-clone'), '--role', 'offline-test', '--query', queueQuery])).matches, []);
});

test('AC-05 双向授权才显示跨项目投影，输出和索引排除私有来源，撤权即失效', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const consumerId = 'consumer';
  const consumer = box.gitRepo(path.join(box.root, '消费者 样例'));
  ok(box.kb('register', scope(consumer, consumerId)));
  const topic = 'demo-shared-topic';
  const projectPrivate = ['DEMO-PRIVATE-STATION', '192.0.2.42', 'https://private.example.invalid/fake', taskId];
  const publicSummary = '先复读首个被拒事件，再检查后续确认。';
  const sharedAuthPath = path.join(box.knowledge, 'registry', 'test-permissions', 'publication.json');
  const subscriberAuthPath = path.join(box.knowledge, 'registry', 'test-permissions', 'subscription.json');
  const sharedAuth = writeJson(sharedAuthPath, {
    projectId, topic, active: true, publish: true, approved: true,
  });
  const subscriberAuth = writeJson(subscriberAuthPath, {
    projectId: consumerId, topic, active: true, subscribe: true, approved: true,
  });
  const sharedRegistry = path.join(box.knowledge, 'registry', 'shared', `${topic}.json`);
  writeJson(sharedRegistry, { topic, active: true, authorization: sharedAuth });
  const foreignQuery = () => box.kb('prepare', [...scope(consumer, consumerId), '--role', 'offline-test', '--query', queueQuery]);
  const privateFinding = box.finding({
    topic, summary: `${queueSummary} ${projectPrivate.join(' ')}`, conditions: [`私有条件 ${projectPrivate[0]}`],
    proposedVisibility: 'shared',
  });
  const captured = ok(box.capture('T', { kind: 'findings', used: [], findings: [privateFinding] })).capture;
  box.confirm('T', captured, {
    visibility: ['project', 'shared'],
    projections: [{ topic, summary: publicSummary, conditions: ['队列按顺序处理'],
      counterexamples: ['队列可跳过失败项'], keywords: [queueQuery] }],
  });
  ok(box.command('merge'));
  ok(box.kb('index', scope(consumer, consumerId)));
  assert.deepEqual(ok(foreignQuery()).matches, []);
  const consumerRegistry = path.join(box.knowledge, 'registry', 'projects', `${consumerId}.json`);
  const record = readJson(consumerRegistry);
  record.subscriptions.push({ topic, active: true, authorization: subscriberAuth });
  writeJson(consumerRegistry, record);
  ok(box.kb('index', scope(consumer, consumerId)));
  const sharedMatches = ok(foreignQuery()).matches;
  assert.equal(sharedMatches.length, 1);
  contains(sharedMatches, publicSummary, '队列按顺序处理');
  excludes(sharedMatches, ...projectPrivate, box.collector, box.basis.commits.collector, 'docs/sample-guide.md');
  const indexFile = path.join(box.knowledge, 'index', `${consumerId}.json`);
  excludes(readJson(indexFile), ...projectPrivate, box.collector, box.basis.commits.collector, 'docs/sample-guide.md');
  for (const file of files(path.join(box.knowledge, 'library', 'shared', topic))) {
    excludes(fs.readFileSync(file, 'utf8'), ...projectPrivate, box.collector, box.basis.commits.collector, 'docs/sample-guide.md');
  }
  fs.rmSync(subscriberAuthPath);
  assert.deepEqual(currentMatches(foreignQuery()), []);
  excludes(foreignQuery().data, ...projectPrivate, publicSummary);
  ok(box.kb('index', scope(consumer, consumerId)));
  excludes(readJson(indexFile), ...projectPrivate, publicSummary);
});

test('AC-05 证据只在本机临时文件时移除证据即撤下摘要，Git 历史仍可复读', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const ephemeral = write(path.join(box.taskDir, 'ephemeral.md'), '临时合成数据用于待核现象。\n');
  const summary = '临时采样提示存在某个待核现象。';
  box.submit('T', box.finding(), box.finding({
    topic: '临时证据样例', summary, keywords: ['临时证据'],
    sources: [{ type: 'isolated_sample', locator: ephemeral, checkedAt: '2026-01-02T03:04:05Z' }],
  }));
  ok(box.command('merge'));
  ok(box.index());
  contains(ok(box.query('临时证据')).matches, summary);
  fs.rmSync(ephemeral.path);
  const stale = box.query('临时证据');
  excludes(stale.data, summary);
  assert.deepEqual(currentMatches(stale), []);
  assert.ok(codes(stale).some((code) => ['EVIDENCE_UNAVAILABLE', 'INDEX_STALE'].includes(code)), stale.diagnostic);
  contains(currentMatches(box.query(queueQuery)), queueSummary);
});

test('AC-06 两个 CLI 进程并发合并，事实只发布一次且保留两份来源', async (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  box.addPackage('U');
  const input = { kind: 'findings', used: [], findings: [box.finding()] };
  const first = box.submit('T', ...input.findings);
  const second = box.submit('U', ...input.findings);
  assert.notEqual(first.sha256, second.sha256);
  const replayed = ok(box.capture('T', input));
  assert.equal(replayed.disposition, 'replayed');
  assert.deepEqual(replayed.capture, first);
  const firstProcess = box.kbParallel('merge', ['--card', box.cardPath]);
  const secondProcess = box.kbParallel('merge', ['--card', box.cardPath]);
  const copies = await Promise.all([firstProcess, secondProcess]);
  assert.ok(copies.some((result) => result.exit === 0), copies.map(({ diagnostic }) => diagnostic).join('\n'));
  for (const result of copies) {
    if (result.exit !== 0) issue(result, 'BUSY', 3);
  }
  ok(box.command('merge'));
  const check = ok(box.command('check'));
  assert.equal(check.knowledge.T.status, 'applied');
  assert.equal(check.knowledge.U.status, 'applied');
  const metadata = projectMetadata(box);
  assert.equal(new Set(metadata.map(({ id }) => id)).size, 1);
  const latest = metadata.sort((a, b) => b.revision - a.revision)[0];
  assert.equal(latest.receiptRefs.length, 2);
  assert.notDeepEqual(latest.receiptRefs[0], latest.receiptRefs[1]);
  const library = path.join(box.knowledge, 'library');
  const before = manifest(library);
  ok(box.command('reconcile'));
  assert.deepEqual(manifest(library), before);
});

test('AC-06 锁在有效进程名下时补差返回 BUSY 且不改原锁', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  box.submit('T', box.finding());
  const lock = writeJson(path.join(box.knowledge, '.write-lock'), { pid: process.pid, token: 'fixture-live-lock' });
  issue(box.command('reconcile'), 'BUSY', 3);
  assert.deepEqual(ref(lock.path), lock);
  assert.deepEqual(projectMetadata(box), []);
  fs.unlinkSync(lock.path);
  ok(box.command('reconcile'));
  assert.equal(projectMetadata(box).length, 1);
});

test('AC-06 相斥报告保留出处，核实后的替代修订从当前搜索移除旧结论', (t) => {
  const box = makeTask(t);
  box.withEntry();
  ok(box.index());
  const old = projectMetadata(box).find(({ state }) => state === 'verified');
  assert.ok(old);
  box.addPackage('U');
  const opposed = box.finding({ summary: '同样的顺序队列中首个拒绝完全不影响后续确认。' });
  const conflictRef = box.submit('U', opposed);
  const conflict = box.command('merge');
  issue(conflict, 'CONFLICT', 3);
  const afterConflict = box.command('check');
  assert.equal(afterConflict.data.knowledge.U.status, 'conflict', afterConflict.diagnostic);
  assert.deepEqual(ref(conflictRef.path), conflictRef);
  excludes(currentMatches(box.query(queueQuery)), opposed.summary);

  const revision = '进一步核实：先复读首个被拒确认，再核对两个客户端接收版本。';
  box.addPackage('U', { number: 2 });
  box.submit('U', box.finding({ summary: revision, supersedes: { id: old.id, revision: old.revision } }));
  ok(box.command('merge'));
  ok(box.index());
  contains(ok(box.query(queueQuery)).matches, revision);
  excludes(ok(box.query(queueQuery)).matches, queueSummary, opposed.summary);
  const history = projectMetadata(box).find(({ id, revision }) => id === old.id && revision === old.revision);
  assert.ok(history, 'original revision and its provenance remain available');
  assert.deepEqual(history.sources, old.sources);
});

for (const phase of ['after-body', 'after-publish']) {
  test(`AC-06/08 在 ${phase} 注入真实 merge 中断，reconcile 续办且正文和回执完整`, (t) => {
    const box = makeTask(t);
    box.register();
    box.addPackage('T');
    const captureRef = box.submit('T', box.finding());
    ok(box.index());
    const originalTask = manifest(box.taskDir);
    const aborted = box.command('merge', { extraEnv: { KB_TEST_FAIL_AT: phase } });
    issue(aborted, 'UNFINISHED_WRITE', 3);
    const partial = projectMetadata(box);
    const queryDuringFailure = currentMatches(box.query(queueQuery));
    if (phase === 'after-body') {
      assert.deepEqual(partial, []);
      assert.deepEqual(queryDuringFailure, []);
    } else {
      assert.equal(partial.length, 1);
      contains(queryDuringFailure, queueSummary);
    }
    const recovered = ok(box.command('reconcile'));
    assert.equal(recovered.remaining.length, 0);
    assert.equal(ok(box.command('check')).knowledge.T.status, 'applied');
    const revisions = projectMetadata(box);
    assert.equal(revisions.length, 1);
    const [metadata] = revisions;
    const body = path.join(box.knowledge, 'library', 'projects', projectId, metadata.id, `${metadata.revision}.md`);
    assert.equal(ref(body).sha256, metadata.bodySha256);
    assert.equal(metadata.receiptRefs.length, 1);
    assert.deepEqual(ref(captureRef.path), captureRef);
    assert.deepEqual(manifest(box.taskDir), originalTask);
    const records = path.join(box.knowledge, 'receipts', projectId);
    const published = manifest(records);
    assert.ok(Object.keys(published).some((file) => !file.startsWith(`intents${path.sep}`)), 'processing record was published');
    ok(box.command('reconcile'));
    assert.deepEqual(manifest(records), published);
    assert.deepEqual(projectMetadata(box), revisions);
  });
}

test('AC-07 两仓原卡按任务 ID 和原路径恢复同一监工、工作包和被验提交，check 只读', (t) => {
  const box = makeTask(t);
  box.withEntry();
  ok(box.index());
  const original = manifest(box.taskDir);
  const before = manifest(box.knowledge);
  const linked = path.join(box.root, '重开 业务工作树');
  box.git(box.collector, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  const fromTask = ok(box.prepare(['--task', taskId], linked)).handoff;
  const fromCard = ok(box.prepare(['--card', box.cardPath], linked)).handoff;
  assert.deepEqual(fromCard, fromTask);
  assert.equal(fromTask.taskId, taskId);
  assert.equal(fromTask.projectId, projectId);
  assert.equal(fromTask.card, box.cardPath);
  assert.deepEqual(fromTask.supervisor, box.supervisor);
  contains(fromTask.packages, 'demo-chat-T-1', 'demo-turn-T-1');
  contains(fromTask.components, ...Object.values(box.basis.commits));
  assert.ok(Object.hasOwn(fromTask, 'firstPendingStage'), JSON.stringify(fromTask));
  contains(fromTask.business, 'pending');
  ok(box.prepare(['--task', taskId, '--package', 'T', '--attempt', '1'], linked, 'offline-test'));
  issue(box.prepare(['--task', taskId, '--package', 'T', '--attempt', '1'], linked, 'implementation'), 'SCOPE_DENIED');
  ok(box.command('check'));
  assert.deepEqual(manifest(box.taskDir), original);
  assert.deepEqual(manifest(box.knowledge), before);
  assert.equal(box.git(box.collector, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('AC-07 缺原签回、旧卡、产物摘要不符和返工尝试都可独立识别', (t) => {
  const box = makeTask(t);
  box.register();
  const old = box.addPackage('T');
  ok(box.index());
  // Removing the original file exercises a missing signing receipt, independent of the card shape.
  const oldReceipt = fs.readFileSync(old.receipt.file.path);
  fs.rmSync(old.receipt.file.path);
  issue(box.command('check'), 'MISSING_RECEIPT', 3);
  issue(box.capture('T', noNew), 'MISSING_RECEIPT', 3);
  write(old.receipt.file.path, oldReceipt);
  ok(box.capture('T', noNew));
  const newAttempt = box.addPackage('T', { number: 2 });
  assert.deepEqual(ref(old.receipt.file.path), old.receipt.file);
  assert.notEqual(old.threadId, newAttempt.threadId);
  const resumed = box.prepare(['--task', taskId, '--package', 'T', '--attempt', '2'], box.collector, 'offline-test');
  contains(resumed.data.handoff.packages, 'demo-chat-T-2');

  const docs = box.card.knowledge.versions.docs.files[0];
  const oldDocs = fs.readFileSync(docs.path);
  fs.appendFileSync(docs.path, '\n更新后的合成接口。\n');
  const stale = box.prepare(['--task', taskId]);
  issue(stale, 'VERSION_MISMATCH', 3);
  assert.ok(stale.data.handoff.rollbackReasons.length, stale.diagnostic);
  write(docs.path, oldDocs);
  const knowledge = box.card.knowledge;
  delete box.card.knowledge;
  box.save();
  issue(box.command('check'), 'LEGACY_CARD', 3);
  issue(box.capture('T', noNew, 2), 'LEGACY_CARD', 3);
  box.card.knowledge = knowledge;
  box.save();
  assert.equal(box.card.knowledge.packages.T.activeAttempt, 2);
});

test('AC-08/09 漏 capture、漏登记及无新增补录按原包推进，坏索引可离线重建', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const originalStage = structuredClone(box.card.knowledge.stage);
  const missing = box.command('check');
  assert.equal(missing.data.knowledge.T.status, 'missing_capture', missing.diagnostic);
  const first = ok(box.capture('T', noNew));
  const unregistered = box.command('check');
  issue(unregistered, 'UNREGISTERED_CAPTURE', 3);
  assert.equal(unregistered.data.knowledge.T.status, 'unregistered_capture');
  contains(unregistered.data.knowledge.T, first.capture.sha256);
  const reconciliation = box.command('reconcile');
  contains(reconciliation.data.remaining, 'T');
  assert.equal(box.card.knowledge.packages.T.attempts[1].activeCapture, undefined);
  box.confirm('T', first.capture);
  ok(box.command('merge'));
  assert.equal(ok(box.command('check')).knowledge.T.status, 'no_new');
  assert.deepEqual(projectMetadata(box), []);
  const next = ok(box.capture('T', { kind: 'findings', used: [], findings: [box.finding()] }));
  const pending = box.command('check');
  issue(pending, 'UNREGISTERED_CAPTURE', 3);
  contains(pending.data.knowledge.T, first.capture.sha256, next.capture.sha256);
  assert.equal(box.confirm('T', next.capture).replaces, first.capture.sha256);
  assert.equal(box.command('check').data.knowledge.T.status, 'pending');
  ok(box.command('reconcile'));
  assert.equal(ok(box.command('check')).knowledge.T.status, 'applied');
  const index = path.join(box.knowledge, 'index', `${projectId}.json`);
  write(index, 'intentionally truncated {');
  const before = manifest(box.knowledge);
  const degraded = box.query(queueQuery);
  issue(degraded, 'INDEX_STALE');
  contains(currentMatches(degraded), queueSummary);
  assert.deepEqual(manifest(box.knowledge), before);
  ok(box.index());
  contains(ok(box.query(queueQuery)).matches, queueSummary);
  assert.deepEqual(readJson(box.cardPath).knowledge.stage, originalStage);
  assert.deepEqual(ref(first.capture.path), first.capture);
  assert.deepEqual(ref(next.capture.path), next.capture);
});

test('AC-08 单阶段获准增量仅留候选，重跑不升级为已确认个人规则', (t) => {
  const box = makeTask(t);
  box.register();
  const attempt = box.addPackage('T');
  box.card.knowledge.mode = 'single';
  box.card.knowledge.supervisor = null;
  box.card.knowledge.stage.current = null;
  attempt.hostId = null;
  attempt.threadId = null;
  box.card.packages.T.hostId = null;
  box.card.packages.T.threadId = null;
  box.save();
  const candidate = '未获个人规则授权的合成偏好。';
  const found = ok(box.capture('T', { kind: 'findings', used: [], findings: [box.finding({
    summary: candidate, proposedVisibility: 'personal',
  })] }));
  box.confirm('T', found.capture, { scopeReview: false });
  for (let times = 0; times < 2; times += 1) {
    const result = box.command('reconcile');
    assert.ok([0, 3].includes(result.exit), result.diagnostic);
  }
  assert.ok(files(path.join(box.knowledge, 'pending', projectId)).some((file) => fs.readFileSync(file, 'utf8').includes(candidate)));
  assert.deepEqual(projectMetadata(box), []);
  assert.deepEqual(files(path.join(box.knowledge, 'library', 'personal')), []);
  ok(box.index());
  const visible = ok(box.query(queueQuery));
  excludes(visible.matches, candidate);
  excludes(visible.rules, candidate);
});

test('AC-05 本地保存的企业授权声明无法证明当前许可，企业指针和摘要不外显', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const summary = '企业范围内的合成机密结论。';
  const pointer = 'https://enterprise.example.invalid/restricted-demo';
  const external = box.finding({
    topic: '企业权限示例', keywords: ['企业权限示例'], summary,
    sources: [{ type: 'external_ref', locator: { pointer, status: 'verified' }, checkedAt: '2026-01-02T03:04:05Z' }],
  });
  box.submit('T', external, box.finding());
  const merged = box.command('merge');
  assert.ok([0, 3].includes(merged.exit), merged.diagnostic);
  ok(box.index());
  const inaccessible = box.query('企业权限示例');
  assert.deepEqual(currentMatches(inaccessible), []);
  excludes(inaccessible.data, summary, pointer);
  excludes(inaccessible.issues, summary, pointer);
  excludes(readJson(path.join(box.knowledge, 'index', `${projectId}.json`)), summary, pointer);
  contains(ok(box.query(queueQuery)).matches, queueSummary);
});

test('AC-06 摘要被改或确认来自其他负责人时拒绝发布，原文件仍可回查', (t) => {
  const box = makeTask(t);
  box.register();
  const attempt = box.addPackage('T');
  const input = { kind: 'findings', used: [], findings: [box.finding()] };
  const captured = ok(box.capture('T', input)).capture;
  const declaration = box.confirm('T', captured);
  declaration.confirmation.file = writeJson(declaration.confirmation.file.path, {
    packageId: 'T', attempt: 1, captureSha256: captured.sha256,
    hostId: attempt.hostId, threadId: 'demo-chat-other-owner',
  });
  box.save();
  issue(box.command('check'), 'CONFIRMATION_REQUIRED', 3);
  const merge = box.command('merge');
  assert.ok([0, 3].includes(merge.exit), merge.diagnostic);
  assert.deepEqual(projectMetadata(box), []);
  assert.deepEqual(ref(captured.path), captured);
  fs.appendFileSync(attempt.receipt.file.path, '\nChanged after signoff\n');
  issue(box.capture('T', input), 'VERSION_MISMATCH', 3);
  assert.deepEqual(ref(captured.path), captured);
});

test('AC-07 已推送阶段仅接受同一已验提交的本地远端核对回执', (t) => {
  const box = makeTask(t);
  box.withEntry();
  ok(box.index());
  const checked = box.basis.commits.workflow;
  const proofPath = path.join(box.taskDir, 'remote-proof.json');
  const proof = {
    localCommit: checked, verifiedCommit: checked, remoteCommit: box.basis.commits.collector,
    remoteRef: 'refs/heads/synthetic-task', remote: 'fixture-origin', checkedAt: '2026-01-02T03:04:05Z',
  };
  const stage = box.card.knowledge.stage;
  stage.current = 6;
  stage.outcome = '已推送，待部署';
  stage.basis = [writeJson(proofPath, proof)];
  box.save();
  const wrong = box.prepare(['--task', taskId]);
  issue(wrong, 'VERSION_MISMATCH', 3);
  assert.ok(wrong.data.handoff.rollbackReasons.length, wrong.diagnostic);
  stage.basis = [writeJson(proofPath, { ...proof, remoteCommit: checked })];
  box.save();
  const restored = ok(box.prepare(['--task', taskId])).handoff;
  contains(restored.business, '已推送，待部署');
  assert.equal(restored.firstPendingStage, 7);
});

test('AC-05/08 原卡、增量输入和知识根都拒绝越界，普通咨询只读', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const forged = writeJson(path.join(box.root, 'outside-card.json'), box.card);
  issue(box.prepare(['--card', forged.path]), 'SCOPE_DENIED', 1);
  const input = writeJson(path.join(box.root, 'outside-input.json'), noNew);
  issue(box.kb('capture', ['--card', box.cardPath, '--package', 'T', '--attempt', '1', '--input', input.path]), 'SCOPE_DENIED', 1);
  const parentRoot = path.join(box.collector, '.tmp', 'knowledge');
  issue(box.kb('register', scope(box.collector), { rootOverride: parentRoot }), 'SCOPE_DENIED', 1);
  assert.equal(fs.existsSync(parentRoot), false);
  if (process.platform !== 'win32') {
    const linkedInput = path.join(box.taskDir, 'outside-link.json');
    fs.symlinkSync(input.path, linkedInput);
    issue(box.kb('capture', ['--card', box.cardPath, '--package', 'T', '--attempt', '1', '--input', linkedInput]), 'SCOPE_DENIED', 1);
    assert.deepEqual(ref(input.path), input);
  }
  const plain = path.join(box.root, '未登记 咨询');
  fs.mkdirSync(plain);
  const previous = manifest(box.knowledge);
  const unknown = box.kb('prepare', [...scope(plain, 'anonymous'), '--role', 'offline-test', '--query', queueQuery]);
  assert.equal(unknown.data.search, 'degraded', unknown.diagnostic);
  assert.deepEqual(unknown.data.matches, []);
  assert.deepEqual(manifest(box.knowledge), previous);
});

test('AC-05 查询限制只适用于相关条目，已确认且适用的必守规则全量返回', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  box.submit('T', ...Array.from({ length: 4 }, (_, position) => box.finding({
    topic: `合成队列排查 ${position + 1}`,
    summary: `${queueSummary} 合成排查记录 ${position + 1}。`,
  })));
  ok(box.command('merge'));
  const registry = path.join(box.knowledge, 'registry');
  const expected = [];
  const rules = Array.from({ length: 8 }, (_, position) => {
    const id = `fixture-rule-${position + 1}`;
    const summary = `合成必守规则 ${position + 1}：先核对当前授权。\n`;
    const instruction = write(path.join(registry, 'instructions', `${id}.md`), summary);
    if (position < 6) expected.push({ id, summary, source: instruction });
    const authorization = writeJson(path.join(registry, 'rule-approvals', `${id}.json`), {
      ruleId: id, confirmed: position !== 6, instruction,
      projects: [projectId], roles: [position === 7 ? 'implementation' : 'offline-test'],
    });
    return { id, active: true, authorization };
  });
  writeJson(path.join(registry, 'personal.json'), { rules });
  ok(box.index());
  const result = ok(box.query(queueQuery, { flags: ['--limit', '3'] }));
  assert.equal(result.matches.length, 3);
  assert.equal(ok(box.query(queueQuery)).matches.length, 4);
  assert.deepEqual(result.rules.map(({ id, summary, source }) => ({ id, summary, source })), expected);
});
