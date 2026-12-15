import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { files, issue, manifest, noNew, ok, projectId, readJson, ref, scope, taskId, write, writeJson } from './sandbox.mjs';
import { makeTask, queueQuery, queueSummary } from './task.mjs';

const sampleCode = 'test/sample-replay.txt';
const checkedAt = '2026-01-02T03:04:05Z';

function assertUnverifiable(result) {
  assert.ok(result.issues.some(({ code }) => code === 'EVIDENCE_UNAVAILABLE' || code === 'VERSION_MISMATCH'), result.diagnostic);
}

function assertNoMatch(result, ...summaries) {
  assert.ok(Array.isArray(result.data?.matches), result.diagnostic);
  assert.ok(result.data.matches.every(({ summary }) => !summaries.includes(summary)), result.diagnostic);
}

function noNewReceipt(box, id, role) {
  const attempt = box.addPackage(id, { role });
  box.confirm(id, ok(box.capture(id, noNew)).capture);
  ok(box.command('merge'));
  return attempt.receipt.file;
}

test('CR-01 远端核对、已部署待现场验收和现场完成分别定位下一阶段', (t) => {
  const box = makeTask(t);
  box.register();
  noNewReceipt(box, 'OT', 'offline-test');
  const commit = box.basis.commits.workflow;
  const proof = writeJson(path.join(box.taskDir, 'remote-proof.json'), {
    component: 'workflow', localCommit: commit, verifiedCommit: commit, remoteCommit: commit,
    remoteRef: 'refs/heads/synthetic-task', remote: 'fixture-origin', checkedAt,
  });
  const stage = box.card.knowledge.stage;
  function resume(current, outcome, basis) {
    Object.assign(stage, { current, outcome, basis: [basis] });
    box.save();
    const handoff = ok(box.prepare(['--task', taskId])).handoff;
    assert.equal(handoff.business.stage.outcome, outcome);
    return handoff.firstPendingStage;
  }
  const pendingDeployment = resume(6, '已推送，待部署', proof);
  const deployment = noNewReceipt(box, 'DEP', 'deployment');
  const pendingField = resume(7, '已部署，待现场验收', deployment);
  const field = noNewReceipt(box, 'IT', 'integration');
  const done = resume(7, '已完成', field);
  assert.deepEqual({ pendingDeployment, pendingField, done }, { pendingDeployment: 7, pendingField: 7, done: null });
});

test('CR-02 完整流程从原派单包逐回合核对签回，单阶段仍支持最小卡', (t) => {
  const box = makeTask(t);
  box.register();
  const attempt = box.addPackage('T');
  const original = structuredClone(box.card.packages.T);
  const currentTurn = attempt.receipt.turnId;
  const matchingText = fs.readFileSync(attempt.receipt.file.path, 'utf8');
  const attemptDir = path.dirname(attempt.receipt.file.path);
  const observations = [];
  for (const [label, raw] of [
    ['missing package', undefined],
    ['missing receipt map', { ...original, receipts: undefined }],
    ['missing current turn', { ...original, receipts: { 'prior-turn': matchingText } }],
    ['mismatched original text', { ...original, receipts: { [currentTurn]: matchingText.trimEnd() } }],
  ]) {
    if (raw) box.card.packages.T = raw;
    else delete box.card.packages.T;
    box.save();
    const before = manifest(attemptDir);
    const check = box.command('check');
    const capture = box.capture('T', noNew);
    observations.push({
      label,
      checkIssue: check.issues[0]?.code,
      captureIssue: capture.issues[0]?.code,
      references: check.data?.business.references.length,
      written: JSON.stringify(manifest(attemptDir)) !== JSON.stringify(before),
    });
  }
  box.card.packages.T = { ...original, receipts: { [currentTurn]: matchingText } };
  box.save();
  assert.equal(box.command('check').data.business.references[0].receipt.turnId, currentTurn);
  assert.ok(ok(box.capture('T', noNew)).capture.path);

  const single = box.card.knowledge;
  Object.assign(single, { mode: 'single', supervisor: null });
  single.stage.current = null;
  attempt.hostId = null;
  attempt.threadId = null;
  delete box.card.packages.T;
  box.save();
  assert.ok(ok(box.capture('T', noNew)).capture.path);

  assert.deepEqual(observations, [
    'missing package', 'missing receipt map', 'missing current turn', 'mismatched original text',
  ].map((label, index) => {
    const code = index === 3 ? 'VERSION_MISMATCH' : 'MISSING_RECEIPT';
    return { label, checkIssue: code, captureIssue: code, references: 0, written: false };
  }));
});

test('CR2-02 单阶段最小卡仍可用，已有原回合时拒绝不一致的业务签回副本', (t) => {
  const box = makeTask(t);
  box.register();
  const attempt = box.addPackage('T');
  const original = box.card.packages.T;
  const turn = attempt.receipt.turnId;
  const matchingText = fs.readFileSync(attempt.receipt.file.path, 'utf8');
  box.card.knowledge.mode = 'single';
  box.card.knowledge.supervisor = null;
  box.card.knowledge.stage.current = null;
  original.receipts[turn] = '原负责人已更新签回，旧副本失效。\n';
  box.save();

  const dir = path.dirname(attempt.receipt.file.path);
  const before = manifest(dir);
  const mismatch = box.command('check');
  const rejected = box.capture('T', noNew);
  const after = manifest(dir);

  original.receipts[turn] = matchingText;
  box.save();
  const aligned = box.command('check');
  assert.deepEqual(aligned.data.business.references.map(({ receipt }) => receipt), [attempt.receipt]);
  assert.ok(ok(box.capture('T', noNew)).capture.path);

  delete box.card.packages.T;
  attempt.hostId = null;
  attempt.threadId = null;
  box.save();
  assert.ok(ok(box.capture('T', noNew)).capture.path);

  issue(mismatch, 'VERSION_MISMATCH', 3);
  assert.deepEqual(mismatch.data.business.references, []);
  assert.ok(mismatch.issues.some(({ code, ref }) => code === 'VERSION_MISMATCH' && ref === 'T'), mismatch.diagnostic);
  issue(rejected, 'VERSION_MISMATCH', 3);
  assert.deepEqual(after, before);
});

test('CR-03 查询使用实际链接工作树的源码，独立历史事实仍按原提交可见', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const current = box.finding({ sources: [box.gitSource('code', 'sample_callbacks', sampleCode)] });
  const history = box.finding({ topic: '历史队列观察', summary: '合成历史样例记录当时的队列边界。',
    sources: [box.gitSource('historical_field', 'sample_callbacks', sampleCode)] });
  box.submit('T', current, history);
  ok(box.command('merge'));
  const linked = path.join(box.root, '另一个 工作树');
  box.git(box.collector, 'worktree', 'add', '--detach', '-q', linked, 'HEAD');
  box.git(linked, 'commit', '--allow-empty', '-qm', 'Unrelated synthetic revision');
  const unchanged = ok(box.query(queueQuery, { tree: linked }));
  assert.ok(unchanged.matches.some(({ summary }) => summary === current.summary));
  write(path.join(linked, sampleCode), 'replacement implementation\n');
  box.git(linked, 'commit', '-qam', 'Replace relevant code and anchor');
  const stale = box.query(queueQuery, { tree: linked });
  const historic = stale.data?.matches.find(({ summary }) => summary === history.summary);
  assert.equal(historic?.sources[0].locator.commit, box.basis.commits.collector, stale.diagnostic);
  assert.ok(ok(box.query(queueQuery)).matches.some(({ summary }) => summary === current.summary));
  assertNoMatch(stale, current.summary);
  assertUnverifiable(stale);
});

test('CR-04 复合发现缺验收证据时隐藏完整结论，重建索引也只保留独立代码事实', (t) => {
  const box = makeTask(t);
  box.register();
  box.addPackage('T');
  const receipt = write(path.join(box.taskDir, 'field-acceptance.txt'), 'Indicator B confirmed in synthetic field acceptance\n');
  const code = box.gitSource('code', 'sample_callbacks', sampleCode);
  const codeFact = box.finding({ topic: '回放入口代码', summary: '合成回放入口存在。', sources: [code] });
  const combined = box.finding({ topic: '合成验收结果', summary: '回放入口存在，验收指示灯 B 已确认。', sources: [code,
    { type: 'field_acceptance', checkedAt, locator: receipt }] });
  box.submit('T', codeFact, combined);
  ok(box.command('merge'));
  assert.ok(ok(box.query(queueQuery)).matches.some(({ summary }) => summary === combined.summary));
  fs.unlinkSync(receipt.path);
  const before = box.query(queueQuery);
  ok(box.index());
  const after = box.query(queueQuery);
  for (const result of [before, after]) {
    assert.ok(result.data?.matches.some(({ summary }) => summary === codeFact.summary), result.diagnostic);
    assertNoMatch(result, combined.summary);
  }
  assertUnverifiable(after);

  box.addPackage('U');
  const secondReceipt = write(path.join(box.taskDir, 'field-acceptance-c.txt'), 'Indicator C confirmed in synthetic field acceptance\n');
  const missingAtMerge = { ...combined, topic: '从未核实的待验结论', summary: '合成验收指示灯 C 已确认。',
    sources: [code, { type: 'field_acceptance', checkedAt, locator: secondReceipt }] };
  box.submit('U', missingAtMerge);
  fs.unlinkSync(secondReceipt.path);
  const merge = box.command('merge');
  assert.equal(merge.exit, 3, merge.diagnostic);
  assert.ok(merge.data?.records.some(({ disposition }) => ['candidate', 'deferred'].includes(disposition)), merge.diagnostic);
  const result = box.query(queueQuery);
  assertNoMatch(result, combined.summary, missingAtMerge.summary);
});

test('CR-06 旧尝试遗留事务只阻断冲突目标，独立工作包可补差且重跑不重复', (t) => {
  const box = makeTask(t);
  box.register();
  const first = box.addPackage('T');
  const expected = box.finding();
  const firstCapture = box.submit('T', expected);
  issue(box.command('merge', { extraEnv: { KB_TEST_FAIL_AT: 'after-body' } }), 'UNFINISHED_WRITE', 3);
  const ledger = path.join(box.knowledge, 'receipts', projectId);
  const intentFiles = files(path.join(ledger, 'intents'));
  assert.equal(intentFiles.length, 1);
  const intent = readJson(intentFiles[0]);
  assert.equal(intent.packageId, 'T');
  assert.equal(intent.attempt, 1);
  const intentFile = ref(intentFiles[0]);
  const target = intent.targets.find(({ kind }) => kind === 'body');
  const partial = ref(path.join(box.knowledge, target.path));

  box.addPackage('T', { number: 2 });
  box.submit('T', expected);
  box.addPackage('U');
  const independent = box.finding({ topic: '独立样例手册', summary: '独立手册签回可读。' });
  box.submit('U', independent);
  const recovered = box.command('reconcile');
  const check = box.command('check');
  const after = box.query(queueQuery);
  assert.deepEqual(ref(first.receipt.file.path), first.receipt.file);
  assert.deepEqual(ref(firstCapture.path), firstCapture);
  assert.deepEqual(ref(intentFile.path), intentFile);
  assert.deepEqual(ref(partial.path), partial);
  assertNoMatch(after, expected.summary);
  assert.equal(check.data?.knowledge.U.status, 'applied', recovered.diagnostic);
  issue(recovered, 'UNFINISHED_WRITE', 3);
  assert.ok(after.data?.matches.some(({ summary }) => summary === independent.summary), after.diagnostic);
  assert.notEqual(check.data?.knowledge.T.status, 'applied', check.diagnostic);
  assert.ok(recovered.data.remaining.some((entry) => entry.packageId === 'T' && entry.attempt === 1 &&
    JSON.stringify(entry).includes(intent.key) && typeof (entry.action ?? entry.reason ?? entry.ref) === 'string'), recovered.diagnostic);
  const published = manifest(path.join(ledger, 'records'));
  const library = manifest(path.join(box.knowledge, 'library', 'projects', projectId));
  issue(box.command('reconcile'), 'UNFINISHED_WRITE', 3);
  assert.deepEqual(manifest(path.join(ledger, 'records')), published);
  assert.deepEqual(manifest(path.join(box.knowledge, 'library', 'projects', projectId)), library);
});

function makeSharedReview(t, topic, visibility) {
  const box = makeTask(t);
  box.register();
  const consumerId = 'consumer';
  const consumer = box.gitRepo(path.join(box.root, '独立 订阅项目'));
  ok(box.kb('register', scope(consumer, consumerId)));
  const registry = path.join(box.knowledge, 'registry');
  function grant(subject, permission) {
    return writeJson(path.join(registry, 'grants', `${subject}-${permission}.json`), {
      projectId: subject, topic, active: true, approved: true, [permission]: true,
    });
  }
  writeJson(path.join(registry, 'shared', `${topic}.json`), { topic, active: true, authorization: grant(projectId, 'publish') });
  const audiences = [[box.collector, projectId], [consumer, consumerId]];
  for (const [, id] of audiences) {
    const file = path.join(registry, 'projects', `${id}.json`);
    const registration = readJson(file);
    registration.subscriptions.push({ topic, active: true, authorization: grant(id, 'subscribe') });
    writeJson(file, registration);
  }
  const conditions = ['固定队列'], counterexamples = ['独立任务'];
  function publish(id, summary, { supersedes, projection = summary } = {}) {
    const finding = box.finding({ topic, summary, conditions, counterexamples, proposedVisibility: 'shared', supersedes });
    const captured = ok(box.capture(id, { kind: 'findings', used: [], findings: [finding] })).capture;
    box.confirm(id, captured, {
      visibility, projections: [{ topic, summary: projection, conditions, counterexamples, keywords: [queueQuery] }],
    });
    return { captured, merge: box.command('merge') };
  }
  function query([tree, id]) {
    return box.kb('prepare', [...scope(tree, id), '--role', 'offline-test', '--query', queueQuery]);
  }
  function rebuiltCount([tree, id]) {
    const rebuilt = box.kb('index', scope(tree, id));
    assert.ok([0, 3].includes(rebuilt.exit), rebuilt.diagnostic);
    return rebuilt.data?.count;
  }
  return { box, audiences, query, rebuiltCount, publish };
}

test('CR-07 相斥共享投影从发布方与订阅方检索和索引撤下，核实替代后只见新修订', (t) => {
  const { box, audiences, query, rebuiltCount, publish } = makeSharedReview(t, 'demo-reviewed-projection', ['shared']);
  const [, consumer] = audiences;
  const firstSummary = '正常回放需要顺序确认。';
  const opposingSummary = '正常回放无需顺序确认。';
  const replacement = '核对后的回放顺序只约束同一队列。';
  box.addPackage('T');
  const first = publish('T', firstSummary);
  ok(first.merge);
  assert.equal(rebuiltCount(consumer), 1);
  const [published] = ok(query(consumer)).matches;
  assert.equal(published?.summary, firstSummary);
  box.addPackage('U');
  const opposed = publish('U', opposingSummary);
  const conflictSearches = audiences.map((audience) => [query(audience), rebuiltCount(audience), query(audience)]);
  assert.deepEqual(ref(first.captured.path), first.captured);
  assert.deepEqual(ref(opposed.captured.path), opposed.captured);
  for (const [before, count, after] of conflictSearches) {
    assertNoMatch(before, firstSummary, opposingSummary);
    assert.equal(count, 0, after.diagnostic);
    assertNoMatch(after, firstSummary, opposingSummary);
    issue(after, 'CONFLICT', 3);
  }
  issue(opposed.merge, 'CONFLICT', 3);
  assert.equal(box.command('check').data.knowledge.U.status, 'conflict');

  box.addPackage('U', { number: 2 });
  ok(publish('U', replacement, { supersedes: { id: published.id, revision: published.revision } }).merge);
  for (const audience of audiences) {
    assert.equal(rebuiltCount(audience), 1);
    const visible = ok(query(audience)).matches;
    assert.deepEqual(visible.map(({ summary }) => summary), [replacement]);
    assert.equal(visible[0].revision, published.revision + 1);
  }
});

test('CR2-07 项目和共享均批准时分别处理冲突及核证替代', async (t) => {
  await t.test('两种可见范围都相斥时，双方查询和重建索引均撤下争议修订', (scenario) => {
    const { box, audiences, query, rebuiltCount, publish } = makeSharedReview(scenario, 'demo-dual-dispute', ['project', 'shared']);
    const [publisher, consumer] = audiences;
    const accepted = '必须顺序确认。';
    const disputed = '不必顺序确认。';
    box.addPackage('T');
    const first = publish('T', accepted);
    ok(first.merge);
    assert.equal(rebuiltCount(publisher), 2);
    const originalProject = ok(query(publisher)).matches.find(({ visibility }) => visibility === 'project');
    assert.equal(originalProject?.summary, accepted);
    assert.equal(rebuiltCount(consumer), 1);
    const [originalShared] = ok(query(consumer)).matches;
    assert.equal(originalShared?.summary, accepted);
    assert.notEqual(originalProject.id, originalShared.id);

    box.addPackage('U');
    const opposite = publish('U', disputed);
    issue(opposite.merge, 'CONFLICT', 3);
    assert.deepEqual(ref(first.captured.path), first.captured);
    assert.deepEqual(ref(opposite.captured.path), opposite.captured);
    const results = [consumer, publisher].map((audience) => ({
      before: query(audience), count: rebuiltCount(audience), after: query(audience),
    }));
    for (const { before, count, after } of results) {
      for (const found of [before, after]) {
        assert.deepEqual(found.data?.matches, [], found.diagnostic);
        issue(found, 'CONFLICT', 3);
      }
      assert.equal(count, 0, after.diagnostic);
    }

    const corrected = '复核确认同一队列的回放需顺序确认。';
    box.addPackage('U', { number: 2 });
    ok(publish('U', corrected, { supersedes: { id: originalProject.id, revision: originalProject.revision } }).merge);
    assert.equal(rebuiltCount(publisher), 2);
    assert.equal(rebuiltCount(consumer), 1);
    const expected = [originalProject, originalShared].map(({ id, revision, visibility }) => ({
      id, revision: revision + 1, visibility, summary: corrected,
    }));
    const identities = ({ matches }) => matches.map(({ id, revision, visibility, summary }) => ({ id, revision, visibility, summary }));
    assert.deepEqual(identities(ok(query(publisher))).sort((a, b) => a.visibility.localeCompare(b.visibility)), expected);
    assert.deepEqual(identities(ok(query(consumer))), [expected[1]]);
  });

  await t.test('只有项目结论相斥且共享文字一致时，订阅方仍可使用投影', (scenario) => {
    const { box, audiences, query, rebuiltCount, publish } = makeSharedReview(scenario, 'demo-independent-projection', ['project', 'shared']);
    const [publisher, consumer] = audiences;
    const projection = '核对事件序号与回放顺序。';
    box.addPackage('T');
    ok(publish('T', '必须顺序确认。', { projection }).merge);
    box.addPackage('U');
    issue(publish('U', '不必顺序确认。', { projection }).merge, 'CONFLICT', 3);
    assert.equal(rebuiltCount(publisher), 1);
    assert.equal(rebuiltCount(consumer), 1);
    const published = query(publisher);
    issue(published, 'CONFLICT', 3);
    for (const result of [published.data, ok(query(consumer))]) {
      assert.deepEqual(result.matches.map(({ summary, visibility }) => ({ summary, visibility })), [{ summary: projection, visibility: 'shared' }]);
    }
  });
});

test('CR-08 发布前可读旧修订，已发布新修订字节损坏后不能回退旧结论', (t) => {
  const box = makeTask(t);
  const [old] = box.withEntry().records;
  const updated = '复读新版后，回放确认只影响同一队列。';
  box.addPackage('U');
  box.submit('U', box.finding({ summary: updated, supersedes: { id: old.id, revision: old.revision } }));
  issue(box.command('merge', { extraEnv: { KB_TEST_FAIL_AT: 'after-body' } }), 'UNFINISHED_WRITE', 3);
  const inFlight = box.query(queueQuery);
  assert.deepEqual(inFlight.data?.matches.map(({ revision }) => revision), [old.revision], inFlight.diagnostic);
  ok(box.command('reconcile'));
  const published = ok(box.query(queueQuery)).matches[0];
  assert.equal(published.summary, updated);
  assert.equal(published.revision, old.revision + 1);
  const library = path.join(box.knowledge, 'library');
  const revisionPath = `projects/${projectId}/${published.id}/${published.revision}.md`;
  const revision = path.join(library, revisionPath);
  const publishedRef = ref(revision);
  const verifiedCommit = box.git(library, 'rev-parse', 'HEAD');
  const verifiedGitBytes = box.run('git', ['show', `${verifiedCommit}:${revisionPath}`], { cwd: library });
  assert.equal(verifiedGitBytes.status, 0, verifiedGitBytes.stderr);
  assert.equal(verifiedGitBytes.stdout, fs.readFileSync(revision, 'utf8'));
  write(revision, 'corrupted replacement body\n');
  const corrupt = box.query(queueQuery);
  assertNoMatch(corrupt, queueSummary, updated);
  issue(corrupt, 'UNFINISHED_WRITE', 3);
  assert.equal(box.git(library, 'rev-parse', 'HEAD'), verifiedCommit);
  write(revision, verifiedGitBytes.stdout);
  assert.deepEqual(ref(revision), publishedRef);
  ok(box.index());
  assert.deepEqual(ok(box.query(queueQuery)).matches.map(({ summary }) => summary), [updated]);
});

test('CR-09 有独立留存授权和稳定来源的项目知识可跨原卡归档，留存撤权后消失', (t) => {
  const box = makeTask(t);
  box.register();
  const attempt = box.addPackage('T');
  const allowed = path.join(box.collector, 'local-retention');
  const copy = (name, file) => write(path.join(allowed, name), fs.readFileSync(file.path));
  const business = copy('business.md', attempt.receipt.file);
  attempt.receipt.file = business;
  box.card.packages.T.receipts[attempt.receipt.turnId] = business;
  box.save();
  const source = box.gitSource('code', 'sample_callbacks', sampleCode);
  const fact = box.finding({ sources: [source] });
  const captured = ok(box.capture('T', { kind: 'findings', used: [], findings: [fact] })).capture;
  const declaration = box.confirm('T', captured);
  declaration.confirmation.file = copy('confirmation.json', declaration.confirmation.file);
  declaration.scopeReview = copy('retention-scope.json', declaration.scopeReview);
  const retained = [business, copy('capture.json', captured), declaration.confirmation.file, declaration.scopeReview];
  box.save();
  ok(box.command('merge'));
  const [published] = ok(box.query(queueQuery)).matches;
  assert.equal(published?.summary, fact.summary);
  const scopeReview = readJson(declaration.scopeReview.path);
  assert.deepEqual(scopeReview.visibility, ['project']);
  fs.renameSync(box.cardPath, path.join(box.taskDir, 'archived-original.json'));
  issue(box.command('check'), 'EVIDENCE_UNAVAILABLE', 3);
  issue(box.prepare(['--task', taskId]), 'EVIDENCE_UNAVAILABLE', 3);
  const archived = box.query(queueQuery);
  const archivedCount = ok(box.index()).count;
  const rebuilt = box.query(queueQuery);
  for (const reference of [...retained, scopeReview.authorization]) assert.deepEqual(ref(reference.path), reference);
  assert.match(box.git(box.collector, 'show', `${source.locator.commit}:${source.locator.path}`), /sample_callbacks/);
  writeJson(declaration.scopeReview.path, { ...scopeReview, visibility: [], reason: '模拟撤回原留存授权' });
  const revoked = box.query(queueQuery);
  assertNoMatch(revoked, fact.summary);
  assert.equal(ok(box.index()).count, 0);
  assertNoMatch(box.query(queueQuery), fact.summary);
  assert.deepEqual(archived.data?.matches.map(({ id, revision, summary }) => ({ id, revision, summary })),
    [{ id: published.id, revision: published.revision, summary: fact.summary }], archived.diagnostic);
  assert.equal(archivedCount, 1);
  assert.deepEqual(ok(rebuilt).matches.map(({ summary }) => summary), [fact.summary]);
});

test('CR2-09 长期本机 FileRef 可跨原卡归档，失效摘要、撤权和消失的临时来源不可见', (t) => {
  const box = makeTask(t);
  box.register();
  const attempt = box.addPackage('T');
  const durable = path.join(box.collector, 'local-retention');
  const retainedCopy = (name, file) => write(path.join(durable, name), fs.readFileSync(file.path));
  const business = retainedCopy('business.md', attempt.receipt.file);
  attempt.receipt.file = business;
  box.card.packages.T.receipts[attempt.receipt.turnId] = business;
  box.save();

  const decision = '获准长期保存的合成决定。\n';
  const source = write(path.join(durable, 'signed-decision.txt'), decision);
  const temporary = write(path.join(box.taskDir, 'temporary-sample.txt'), '仅供本次任务的临时样本。\n');
  const persistentFact = box.finding({ topic: '持久本机决定', summary: decision.trimEnd(),
    sources: [{ type: 'decision', checkedAt, locator: source }] });
  const temporaryFact = box.finding({ topic: '临时本机样本', summary: '临时样本记录一次观测。',
    sources: [{ type: 'isolated_sample', checkedAt, locator: temporary }] });
  const captured = ok(box.capture('T', { kind: 'findings', used: [], findings: [persistentFact, temporaryFact] })).capture;
  const declaration = box.confirm('T', captured);
  declaration.confirmation.file = retainedCopy('confirmation.json', declaration.confirmation.file);
  declaration.scopeReview = retainedCopy('retention-scope.json', declaration.scopeReview);
  box.save();
  const approval = readJson(declaration.scopeReview.path);
  assert.deepEqual(approval.visibility, ['project']);
  ok(box.command('merge'));
  assert.equal(ok(box.index()).count, 2);
  const before = ok(box.query(queueQuery)).matches;
  assert.ok(before.some(({ summary }) => summary === temporaryFact.summary));
  const stable = before.find(({ summary }) => summary === persistentFact.summary);
  assert.equal(stable?.sources.length, 1);
  assert.equal(stable.sources[0].type, 'decision');

  fs.renameSync(box.cardPath, path.join(box.taskDir, 'archived-original.json'));
  fs.unlinkSync(temporary.path);
  issue(box.command('check'), 'EVIDENCE_UNAVAILABLE', 3);
  issue(box.prepare(['--task', taskId]), 'EVIDENCE_UNAVAILABLE', 3);
  for (const reference of [business, captured, declaration.confirmation.file, declaration.scopeReview, approval.authorization, source]) {
    assert.deepEqual(ref(reference.path), reference);
  }
  const visible = (result) => {
    assert.deepEqual(result.data?.matches.map(({ id, revision, summary }) => ({ id, revision, summary })),
      [{ id: stable.id, revision: stable.revision, summary: persistentFact.summary }], result.diagnostic);
  };
  visible(box.query(queueQuery));
  assert.equal(ok(box.index()).count, 1);
  visible(box.query(queueQuery));

  write(source.path, '变更后的同路径文件，原摘要已失效。\n');
  const mismatch = box.query(queueQuery);
  assertUnverifiable(mismatch);
  assert.deepEqual(mismatch.data.matches, []);
  assert.equal(ok(box.index()).count, 0);
  write(source.path, decision);
  assert.deepEqual(ref(source.path), source);
  assert.equal(ok(box.index()).count, 1);
  visible(box.query(queueQuery));

  writeJson(declaration.scopeReview.path, { ...approval, visibility: [], reason: '模拟撤回原留存授权' });
  assert.equal(ok(box.index()).count, 0);
  const revoked = box.query(queueQuery);
  assertUnverifiable(revoked);
  assert.deepEqual(revoked.data.matches, []);
});

test('CR-10 长期 Git 实际 blob 排除受限锚点、路径和修订说明，合法定位保留', (t) => {
  const box = makeTask(t);
  const sourceFile = 'test/fixture-sensitive-lines.md';
  const restrictedPath = 'test/example-192.0.2.75-evidence.md';
  const restrictedAnchor = '合成连接标记 https://anchor-demo.example.invalid/shadow';
  const restrictedReason = '替代原因取自 https://reason-demo.example.invalid/example';
  write(path.join(box.collector, sourceFile), `allowed_symbol\n${restrictedAnchor}\n`);
  write(path.join(box.collector, restrictedPath), 'safe_under_restricted_path\n');
  box.git(box.collector, 'add', '--', sourceFile, restrictedPath);
  box.git(box.collector, 'commit', '-qm', 'Synthetic source locator classifications');
  const commit = box.git(box.collector, 'rev-parse', 'HEAD');
  box.basis.commits.collector = commit;
  box.components[1].commit = commit;
  box.register();
  box.addPackage('T');
  const symbol = box.finding({ topic: '合法符号定位', summary: '合成符号定位有效。',
    sources: [box.gitSource('code', 'allowed_symbol', sourceFile)] });
  const line = box.finding({ topic: '合法行号定位', summary: '合成行号定位有效。',
    sources: [box.gitSource('code', 1, sourceFile)] });
  box.submit('T', symbol, line);
  ok(box.command('merge'));
  const positives = ok(box.query(queueQuery)).matches;
  const old = positives.find(({ summary }) => summary === symbol.summary);
  assert.equal(old?.sources[0].locator.anchor, 'allowed_symbol');
  assert.equal(positives.find(({ summary }) => summary === line.summary)?.sources[0].locator.anchor, 1);
  box.addPackage('U');
  box.submit('U',
    box.finding({ topic: '含受限文本的锚点', summary: '合成代码定位可复读。',
      sources: [box.gitSource('code', restrictedAnchor, sourceFile)] }),
    box.finding({ topic: '含受限文本的路径', summary: '另一个合成源码定位可复读。',
      sources: [box.gitSource('code', 'safe_under_restricted_path', restrictedPath)] }),
  );
  const locatorMerge = box.command('merge');
  assert.ok([0, 3].includes(locatorMerge.exit), locatorMerge.diagnostic);
  const checkedLocators = box.command('check');
  assert.equal(checkedLocators.data?.knowledge.U.records?.length, 2, checkedLocators.diagnostic);

  box.addPackage('V');
  const revised = { ...symbol, summary: '经过替代复核的合成符号。', supersedes: { id: old.id, revision: old.revision } };
  const capture = ok(box.capture('V', { kind: 'findings', used: [], findings: [revised] })).capture;
  const declared = box.confirm('V', capture);
  declared.scopeReview = writeJson(declared.scopeReview.path, { ...readJson(declared.scopeReview.path), reason: restrictedReason });
  box.save();
  const published = box.command('merge');
  assert.ok([0, 3].includes(published.exit), published.diagnostic);
  const library = path.join(box.knowledge, 'library');
  const gitPaths = box.git(library, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
  const gitBlobs = gitPaths.map((file) => box.git(library, 'show', `HEAD:${file}`)).join('\n');
  assert.match(gitBlobs, /"anchor": "allowed_symbol"/);
  assert.match(gitBlobs, /"anchor": 1/);
  const forbidden = ['anchor-demo.example.invalid', '192.0.2.75', 'reason-demo.example.invalid'];
  assert.deepEqual(forbidden.filter((marker) => gitBlobs.includes(marker) || gitPaths.some((file) => file.includes(marker))), [],
    'Restricted locator or revision description leaked into the actual local Git tree');
});

test('CR3-项目名 task 范围写入独立于项目 ID，知识只在原任务中可查', async (t) => {
  for (const project of ['collector', 'projects']) {
    await t.test(`任务范围，项目 ${project}`, (scenario) => {
      const box = makeTask(scenario, { project });
      box.register();
      box.addPackage('T');
      const note = box.finding({ proposedVisibility: 'task' });
      const result = ok(box.capture('T', { kind: 'findings', used: [], findings: [note] }));
      box.confirm('T', result.capture, { visibility: ['task'] });

      const { records } = ok(box.command('merge'));
      assert.deepEqual(records.map(({ disposition }) => disposition), ['applied']);
      assert.equal(ok(box.command('check')).knowledge.T.status, 'applied');
      assert.equal(ok(box.index()).count, 0);
      assert.deepEqual(ok(box.query(queueQuery)).matches, []);
      const inTask = ok(box.prepare(['--task', taskId, '--query', queueQuery]));
      assert.equal(inTask.handoff.projectId, project);
      assert.deepEqual(inTask.matches.map(({ summary, visibility }) => ({ summary, visibility })),
        [{ summary: note.summary, visibility: 'task' }]);
    });
  }
});
