import assert from 'node:assert/strict';
import path from 'node:path';
import { makeSandbox, ok, projectId, readJson, ref, scope, sha, taskId, write, writeJson } from './sandbox.mjs';

export const queueSummary = '先对齐事件序号，再核对首条被拒响应与接收端运行版本。';
export const queueQuery = '保存完成却还卡在保存中';
export const queueTopic = '样例队列确认';
const checkedAt = '2026-01-02T03:04:05Z';
const evidencePath = 'docs/sample-guide.md';
const replayPath = 'test/sample-replay.txt';
const replayProgram = 'test/sample-replay.mjs';
const syntheticGuide = `# 合成交接\n\n## 前序拒绝\n首个占位事件被拒时，后续保存确认等待。\n\n## 链路恢复\n通信恢复后软件可自愈，硬件断链仍需在场核验。\n\n## 手册范围\n手册适用试样版 demo-release-aug，补充仅适用模拟安全步骤。\n`;
const syntheticReplay = `import assert from 'node:assert/strict';
const queue = ['demo_completed', 'saved'];
assert.equal(queue[0], 'demo_completed');
queue.shift();
assert.deepEqual(queue, ['saved']);
console.log('replay_final_confirmation: saved follows the accepted demo event');
`;

export function makeTask(t, { project = projectId } = {}) {
  const box = makeSandbox(t);
  const collector = box.gitRepo(path.join(box.root, '业务', '同名 仓库'), {
    [evidencePath]: syntheticGuide,
    [replayPath]: 'sample_callbacks: demo_completed and demo_failed\nreplay_final_confirmation\n',
    [replayProgram]: syntheticReplay,
  });
  const workflow = box.gitRepo(path.join(box.root, '流程', '同名 仓库'), { 'README.md': '# Synthetic workflow host\n' });
  const taskDir = path.join(workflow, '.tmp', taskId);
  const cardPath = path.join(taskDir, 'dispatch.json');
  const registryPath = path.join(box.knowledge, 'registry', 'projects', `${project}.json`);
  const components = [
    { id: 'workflow', worktree: workflow },
    { id: 'collector', worktree: collector },
  ].map((component) => ({
    ...component,
    gitCommonDir: path.resolve(component.worktree, box.git(component.worktree, 'rev-parse', '--git-common-dir')),
    commit: box.git(component.worktree, 'rev-parse', 'HEAD'),
  }));
  const basis = {
    versions: { requirements: 'R1', docs: 'D2', plan: 'P1' },
    commits: Object.fromEntries(components.map(({ id, commit }) => [id, commit])),
  };
  const supervisor = { hostId: 'demo-host', threadId: 'original-supervisor-chat' };
  const requirements = write(path.join(taskDir, 'requirements.md'), '# Synthetic acceptance requirements\n');
  const docs = write(path.join(taskDir, 'docs.md'), '# Synthetic contract\n');
  const plan = write(path.join(taskDir, 'plan.md'), '# Synthetic implementation plan\n');
  const card = {
    task: taskId,
    root: workflow,
    projectId: 'demo-host-project',
    packages: {},
    requirements: 'R1',
    knowledge: {
      schema: 1,
      mode: 'workflow',
      taskId,
      projectId: project,
      cardRoot: workflow,
      components,
      versions: {
        requirements: { id: 'R1', files: [requirements] },
        docs: { id: 'D2', files: [docs] },
        plan: { id: 'P1', files: [plan] },
        acceptanceIds: ['AC-DEMO'],
      },
      stage: { current: 6, outcome: 'pending', basis: [plan] },
      supervisor,
      packages: {},
    },
  };
  const taskAuthorization = writeJson(path.join(taskDir, 'task-authorization.json'), {
    projectId: project, taskId, card: cardPath, cardRoot: workflow,
    roots: [workflow, collector],
    evidenceRoots: [taskDir, collector],
    capture: true,
    candidate: true,
  });
  box.git(workflow, 'check-ignore', '-q', '--', cardPath);

  function save() {
    return writeJson(cardPath, card);
  }

  function register() {
    const data = ok(box.kb('register', scope(collector, project)));
    assert.equal(data.projectId, project);
    assert.equal(data.gitCommonDir, components[1].gitCommonDir);
    const registration = readJson(registryPath);
    registration.tasks.push({ taskId, card: cardPath, cardRoot: workflow, versions: basis.versions, authorization: taskAuthorization });
    writeJson(registryPath, registration);
    save();
  }

  function addPackage(id, { number = 1, role = 'offline-test', hasReceipt = true } = {}) {
    const pkg = card.knowledge.packages[id] ??= { role, activeAttempt: number, attempts: {} };
    const current = {
      hostId: 'demo-host', threadId: `demo-chat-${id}-${number}`, basis: structuredClone(basis),
    };
    if (hasReceipt) {
      const file = write(path.join(taskDir, 'kb', id, String(number), 'business.md'),
        `${id}/${number}: 合成离线结果已签回。\n`);
      current.receipt = { turnId: `demo-turn-${id}-${number}`, file };
    }
    pkg.activeAttempt = number;
    pkg.attempts[number] = current;
    card.packages[id] = { ...card.packages[id], hostId: current.hostId, threadId: current.threadId, attempt: number };
    if (current.receipt) {
      card.packages[id].receipts ??= {};
      card.packages[id].receipts[current.receipt.turnId] = current.receipt.file;
    }
    save();
    return current;
  }

  function capture(id, input, number = card.knowledge.packages[id].activeAttempt) {
    // Per-input suffix avoids replacing a prior source file during a replay or correction.
    const source = writeJson(path.join(taskDir, 'inputs', `${id}-${number}-${sha(JSON.stringify(input))}.json`), input);
    return box.kb('capture', ['--card', cardPath, '--package', id, '--attempt', String(number), '--input', source.path]);
  }

  function confirm(id, captureRef, {
    number = card.knowledge.packages[id].activeAttempt, scopeReview = true, visibility = ['project'], projections,
  } = {}) {
    const attempt = card.knowledge.packages[id].attempts[number];
    const confirmation = {
      turnId: `demo-confirm-${id}-${number}`,
      file: writeJson(path.join(taskDir, 'confirmations', `${captureRef.sha256}.json`), {
        packageId: id, attempt: number, captureSha256: captureRef.sha256,
        hostId: attempt.hostId, threadId: attempt.threadId,
      }),
    };
    const record = { file: captureRef, confirmation };
    if (attempt.activeCapture) record.replaces = attempt.activeCapture;
    if (scopeReview) {
      record.scopeReview = writeJson(path.join(taskDir, 'reviews', `${captureRef.sha256}.json`), {
        captureSha256: captureRef.sha256, authorization: taskAuthorization, visibility, redacted: true, projections,
        reason: '批准样例中核实来源和脱敏范围。',
      });
    }
    (attempt.captures ??= []).push(record);
    attempt.activeCapture = captureRef.sha256;
    save();
    return record;
  }

  function command(action, options) {
    return box.kb(action, ['--card', cardPath], options);
  }

  function prepare(args, tree = collector, role = 'dispatch') {
    return box.kb('prepare', [...scope(tree, project), '--role', role, ...args]);
  }

  function query(text, options = {}) {
    return prepare(['--query', text, ...(options.flags ?? [])], options.tree, options.role ?? 'offline-test');
  }

  function gitSource(type, anchor, file = evidencePath) {
    return { type, checkedAt, locator: { component: 'collector', commit: basis.commits.collector, path: file, anchor } };
  }

  let replayReceipt;
  function offlineReplaySource() {
    if (!replayReceipt) {
      const replay = box.run(process.execPath, [path.join(collector, replayProgram)], { cwd: collector });
      assert.equal(replay.status, 0, replay.stderr);
      assert.match(replay.stdout, /^replay_final_confirmation:/m);
      replayReceipt = write(path.join(taskDir, 'offline-replay-receipt.txt'), replay.stdout);
    }
    return { type: 'offline_test', checkedAt, locator: { file: replayReceipt, anchor: 'replay_final_confirmation' } };
  }

  function finding(overrides = {}) {
    return {
      topic: queueTopic,
      summary: queueSummary,
      keywords: [queueTopic, queueQuery, 'HTTP 400', 'demo_callbacks'],
      conditions: ['同一顺序队列中首条被拒，后续确认等前序接受'],
      counterexamples: ['队列为空或首条已被接受时，转查接收状态'],
      invalidWhen: ['队列可跳过失败项'],
      acceptanceIds: ['AC-DEMO'],
      appliesTo: {
        versions: [basis.commits.collector], environment: '离线合成样例',
        runtimeCheck: '现场另核对事件序号、拒绝响应与接收端版本',
      },
      sources: overrides.sources ?? [gitSource('historical_field', '前序拒绝'),
        gitSource('code', 'sample_callbacks', replayPath), offlineReplaySource()],
      proposedVisibility: 'project',
      ...overrides,
    };
  }

  function submit(id, ...findings) {
    const input = { kind: 'findings', used: [], findings };
    const { capture: captureRef, disposition } = ok(capture(id, input));
    assert.equal(disposition, 'created');
    const number = card.knowledge.packages[id].activeAttempt;
    assert.equal(captureRef.path, path.join(taskDir, 'kb', id, String(number), `${captureRef.sha256}.json`));
    assert.deepEqual(ref(captureRef.path), captureRef);
    confirm(id, captureRef);
    return captureRef;
  }

  function index() {
    return box.kb('index', scope(collector, project));
  }

  function withEntry() {
    register();
    addPackage('T');
    const captureRef = submit('T', finding());
    const records = ok(command('merge')).records;
    assert.equal(records.length, 1);
    return { captureRef, records };
  }

  return { ...box, collector, workflow, card, taskDir, cardPath, registryPath, components, supervisor, basis,
    register, save, addPackage, capture, confirm, command, prepare, query, gitSource, finding, submit, index, withEntry };
}
