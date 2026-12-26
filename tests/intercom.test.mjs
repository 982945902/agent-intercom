import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runDevelopment } from '../dist/apps/daemon/development.js';
import { Store } from '../dist/apps/daemon/store.js';
import { Workers } from '../dist/apps/daemon/workers.js';
import { advanceWorkflows, changeWorkflow } from '../dist/apps/daemon/workflows.js';
import intercomExtension from '../dist/packages/adapters/omp/index.js';
import { createLocalControlSdk, openLocalSession, readServiceToken } from '../dist/packages/sdk/node.js';

const daemon = fileURLToPath(new URL('../dist/apps/daemon/index.js', import.meta.url));
const cli = fileURLToPath(new URL('../dist/apps/cli/index.js', import.meta.url));
const run = promisify(execFile);

async function eventually(work) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await work();
    if (result) return result;
    await delay(25);
  }
  assert.fail('Condition did not resolve before deadline');
}

async function startDaemon(directory, overrides = {}) {
  const env = { ...process.env, INTERCOM_RUNTIME_DIR: directory, INTERCOM_HTTP_PORT: '0', INTERCOM_WORKERS_FILE: '',
    INTERCOM_TELEMETRY_SDK: '', ...overrides };
  const child = spawn(process.execPath, [daemon], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  const exited = once(child, 'exit');
  async function close() {
    child.kill('SIGTERM');
    const [code] = await exited;
    assert.equal(code, 0, diagnostic);
  }
  try {
    await eventually(async () => {
      if (child.exitCode !== null) assert.fail(`Daemon exited: ${diagnostic}`);
      try { return await createLocalControlSdk(directory).status(); }
      catch (error) { if (error.code === 'UNAVAILABLE') return null; throw error; }
    });
  } catch (error) { await close(); throw error; }
  return { child, env, close };
}

async function connect(directory, adapterKind, name, received) {
  return openLocalSession({ adapterKind, hostInstanceId: 'test', nativeSessionId: name, name }, async (event, sdk) => {
    await sdk.receipt({ deliveryId: event.delivery.id, state: 'host_accepted', source: adapterKind });
    received.push(event.message);
  }, { directory });
}

test('Dashboard dispatch reserves named slots atomically and cannot manage agent-owned work', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, writer, checker, outside;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    writer = await connect(directory, 'omp', 'writer', []);
    checker = await connect(directory, 'agy', 'checker', []);
    outside = await connect(directory, 'codex', 'outside', []);
    const a = await writer.sdk.setCapabilities({ skills: ['docs'], capacity: 1 });
    const b = await checker.sdk.setCapabilities({ skills: ['docs'], capacity: 1 });
    const c = await outside.sdk.setCapabilities({ skills: ['docs'] });
    const { group: { id: groupId } } = await control.createGroup({ name: 'Guides', sessionIds: [a.id, b.id] });
    const base = { groupId, goal: 'Prepare a guide', clientRequestId: 'guide' };
    const named = { title: 'Example', requiredSkills: ['docs'], assigneeId: a.id };
    const request = { ...base, assignments: [{ title: 'Introduction' }, named] };
    await assert.rejects(control.dispatchWorkflow({ ...request, groupId: 'system' }), { code: 'CROSS_GROUP' });
    for (const assigneeId of [a.id, c.id]) {
      await assert.rejects(control.dispatchWorkflow({ ...base, assignments: [named, { ...named, assigneeId }] }),
        { code: 'NO_ELIGIBLE_PEER' });
    }
    assert.deepEqual((await control.listWorkflows({ groupId })).workflows, []);
    assert.deepEqual((await control.listTasks({ groupId })).tasks, []);
    assert.deepEqual((await control.listMessages({ groupId })).records, []);
    const flow = await control.dispatchWorkflow(request);
    assert.equal((await control.dispatchWorkflow(request)).id, flow.id);
    await assert.rejects(control.dispatchWorkflow({ ...request, goal: 'Changed' }), { code: 'OPERATION_CONFLICT' });
    assert.deepEqual(flow.steps.map(step => step.assigneeId), [b.id, a.id]);
    assert.deepEqual((await control.listSessions({ groupId })).map(s => s.id).sort(), [a.id, b.id].sort());
    assert.deepEqual((await outside.sdk.workflows({ workflowId: flow.id })).workflows, []);
    await assert.rejects(writer.sdk.cancelWorkflow({ workflowId: flow.id }), { code: 'WORKFLOW_FORBIDDEN' });
    const stop = { workflowId: flow.id, clientRequestId: 'stop' };
    assert.equal((await control.stopWorkflow(stop)).state, 'cancelled');
    assert.deepEqual((await control.stopWorkflow(stop)).steps.map(step => step.state), ['cancelled', 'cancelled']);
    const peer = await writer.sdk.createWorkflow({ groupId, goal: 'Peer plan', steps: [{ key: 'draft', title: 'Write', review: {} }] });
    const [{ taskId, taskVersion }] = peer.steps;
    const claim = await checker.sdk.updateTask({ taskId, version: taskVersion, action: 'claim' });
    const draft = await checker.sdk.updateTask({ taskId, version: claim.version, action: 'submit', result: 'Draft' });
    await assert.rejects(control.reviewWorkflowStep({ taskId, version: draft.version, action: 'accept', clientRequestId: 'review-peer' }),
      { code: 'TASK_FORBIDDEN' });
    await assert.rejects(control.stopWorkflow({ workflowId: peer.id, clientRequestId: 'stop-peer' }), { code: 'WORKFLOW_FORBIDDEN' });
  } finally {
    writer?.close(); checker?.close(); outside?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Dashboard handoff keeps checkpoints, returns feedback once and approves after restart', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, writer, backup;
  try {
    server = await startDaemon(directory);
    let control = createLocalControlSdk(directory);
    const messages = [];
    writer = await connect(directory, 'omp', 'writer', []);
    backup = await connect(directory, 'agy', 'editor', messages);
    const a = await writer.sdk.setCapabilities({ skills: ['docs'] });
    const b = await backup.sdk.sessionStatus();
    const { id: workflowId, revision, steps: [first] } = await control.dispatchWorkflow({ groupId: 'default', goal: 'Write a guide',
      assignments: [{ title: 'Instructions', requiredSkills: ['docs'], assigneeId: a.id }], clientRequestId: 'dispatch' });
    const read = async () => (await control.listWorkflows({ workflowId })).workflows[0];
    const claim = await writer.sdk.updateTask({ taskId: first.taskId, version: first.taskVersion, action: 'claim' });
    const progress = await writer.sdk.updateTask({ taskId: claim.id, version: claim.version, action: 'progress', progress: 60,
      checkpoint: 'Intro written' });
    const handoff = { workflowId, revision, reassign: { stepKey: first.key, attempt: 1, assigneeId: b.id }, clientRequestId: 'handoff' };
    await assert.rejects(control.reassignWorkflowStep(handoff), { code: 'NO_ELIGIBLE_PEER' });
    assert.equal((await read()).steps[0].taskVersion, progress.version);
    await backup.sdk.setCapabilities({ skills: ['docs'] });
    const { steps: [second] } = await control.reassignWorkflowStep(handoff);
    assert.equal(second.assigneeId, b.id);
    assert.equal(second.checkpoint, progress.checkpoint);
    assert.equal((await control.reassignWorkflowStep(handoff)).revision, revision + 1);
    await assert.rejects(control.reassignWorkflowStep({ ...handoff, clientRequestId: 'stale' }), { code: 'REVISION_CONFLICT' });
    await assert.rejects(writer.sdk.updateTask({ taskId: claim.id, version: progress.version, action: 'submit', result: 'Late' }),
      { code: 'WORKFLOW_MANAGED' });
    async function submit(step, result, usage) {
      const { version } = await backup.sdk.updateTask({ taskId: step.taskId, version: step.taskVersion, action: 'claim' });
      return backup.sdk.updateTask({ taskId: step.taskId, version, action: 'submit', result, usage });
    }
    const draft = await submit(second, 'First draft');
    const verdict = { taskId: draft.id, version: draft.version, action: 'accept', clientRequestId: 'accept' };
    await assert.rejects(writer.sdk.updateTask(verdict), { code: 'TASK_FORBIDDEN' });
    await assert.rejects(control.reviewWorkflowStep({ ...verdict, version: draft.version - 1 }), { code: 'TASK_VERSION_CONFLICT' });
    assert.throws(() => control.reviewWorkflowStep({ ...verdict, action: 'return' }), { code: 'INVALID_REQUEST' });
    const changes = { ...verdict, action: 'return', note: 'Explain installation', clientRequestId: 'return' };
    const rejected = await control.reviewWorkflowStep(changes);
    assert.deepEqual(await control.reviewWorkflowStep(changes), rejected);
    await assert.rejects(control.reviewWorkflowStep(verdict), { code: 'WORKFLOW_MANAGED' });
    const [third] = (await read()).steps;
    assert.deepEqual(third.previousAttempts.map(a => a.state), ['reassigned', 'returned']);
    await eventually(() => messages.find(m => m.text.includes(third.taskId) && m.text.includes(draft.result) && m.text.includes(changes.note)));
    const usage = { modelCalls: 1, inputTokens: 10, outputTokens: 15, costUsd: 0.04 };
    const final = await submit(third, 'Install with npm ci', usage);
    writer.close(); backup.close();
    await server.close();
    server = await startDaemon(directory);
    control = createLocalControlSdk(directory);
    const [pending] = (await read()).steps;
    assert.equal(pending.state, 'review');
    assert.equal(pending.taskVersion, final.version);
    const approve = { ...verdict, taskId: final.id, version: pending.taskVersion };
    assert.equal((await control.reviewWorkflowStep(approve)).state, 'done');
    assert.equal((await control.reviewWorkflowStep(approve)).state, 'done');
    const complete = await read();
    assert.equal(complete.state, 'done');
    assert.deepEqual(complete.usage, { ...usage, unreported: 2 });
    assert.equal((await control.listMessages()).records.some(r => r.deliveries.some(d => d.toSessionId === complete.creatorId)), false);
  } finally {
    writer?.close(); backup?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Dashboard verdicts at the exact budget neither charge a call nor discard other pending reviews', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, worker;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    worker = await connect(directory, 'omp', 'worker', []);
    await worker.sdk.setCapabilities({ skills: ['docs'], capacity: 2 });
    const usage = { modelCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.02 };
    const { id: workflowId, steps } = await control.dispatchWorkflow({ groupId: 'default', goal: 'Review both',
      assignments: [{ title: 'Intro' }, { title: 'Example' }], budget: { maxModelCalls: 2, maxCostUsd: 0.04 }, clientRequestId: 'both' });
    const read = async () => (await control.listWorkflows({ workflowId })).workflows[0];
    for (const { taskId, taskVersion, title } of steps) {
      const { version } = await worker.sdk.updateTask({ taskId, version: taskVersion, action: 'claim' });
      await worker.sdk.updateTask({ taskId, version, action: 'submit', result: title, usage });
    }
    const [one, two] = (await read()).steps;
    assert.deepEqual([one.state, two.state], ['review', 'review']);
    await control.reviewWorkflowStep({ taskId: one.taskId, version: one.taskVersion, action: 'return', note: 'Incomplete', clientRequestId: 'no' });
    assert.deepEqual((await read()).steps.map(step => step.state), ['failed', 'review']);
    await control.reviewWorkflowStep({ taskId: two.taskId, version: two.taskVersion, action: 'accept', clientRequestId: 'yes' });
    const ended = await read();
    assert.equal(ended.state, 'failed');
    assert.deepEqual(ended.steps.map(step => step.state), ['failed', 'done']);
    assert.deepEqual(ended.usage, { modelCalls: 2, inputTokens: 20, outputTokens: 10, costUsd: 0.04, unreported: 0 });
  } finally {
    worker?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a goal requests a plan once, runs parallel steps and delivers the joined results to its owner', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, author, reviewer, outsider;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const reports = [], assignments = [];
    owner = await connect(directory, 'codex', 'planner', reports);
    author = await connect(directory, 'omp', 'author', assignments);
    reviewer = await connect(directory, 'agy', 'reviewer', []);
    outsider = await connect(directory, 'omp', 'other', []);
    const planner = await owner.sdk.sessionStatus();
    const writer = await author.sdk.setCapabilities({ skills: ['docs'] });
    const checker = await reviewer.sdk.setCapabilities({ skills: ['tests'] });
    await outsider.sdk.setCapabilities({ skills: ['tests', 'docs'], capacity: 8 });
    const { group: { id: groupId } } = await control.createGroup({ name: 'Release', sessionIds: [planner.id, writer.id, checker.id] });
    const request = { groupId, goal: 'Prepare a release', clientRequestId: 'release' };
    const { id: workflowId, state } = await owner.sdk.createWorkflow(request);
    assert.equal(state, 'planning');
    assert.equal((await owner.sdk.createWorkflow(request)).id, workflowId);
    const prompt = await eventually(() => reports.find(m => m.text.includes(workflowId)));
    assert.match(prompt.text, /intercom_plan_workflow/);
    assert.deepEqual((await owner.sdk.inbox()).messages.map(m => m.id), [prompt.id]);
    await owner.sdk.markRead({ messageIds: [prompt.id] });
    const steps = [
      { key: 'combine', title: 'Write final report', dependsOn: ['docs', 'check'], requiredSkills: ['docs'] },
      { key: 'docs', title: 'Review notes', requiredSkills: ['Docs'] },
      { key: 'check', title: 'Run checks', requiredSkills: ['tests'] },
    ];
    const plan = { workflowId, steps, clientRequestId: 'plan' };
    assert.deepEqual((await outsider.sdk.workflows({ workflowId })).workflows, []);
    await assert.rejects(outsider.sdk.workflows({ groupId }), { code: 'CROSS_GROUP' });
    await assert.rejects(outsider.sdk.planWorkflow(plan), { code: 'WORKFLOW_NOT_FOUND' });
    await assert.rejects(author.sdk.planWorkflow(plan), { code: 'WORKFLOW_FORBIDDEN' });
    await assert.rejects(author.sdk.cancelWorkflow({ workflowId }), { code: 'WORKFLOW_FORBIDDEN' });
    const running = await owner.sdk.planWorkflow(plan);
    assert.deepEqual(running.steps.map(s => [s.state, s.assigneeId]), [
      ['blocked', null], ['assigned', writer.id], ['assigned', checker.id],
    ]);
    assert.equal(running.steps[0].deadlineAt, null);
    assert.deepEqual(await owner.sdk.planWorkflow(plan), running);
    await assert.rejects(owner.sdk.planWorkflow({ workflowId, steps }), { code: 'INVALID_WORKFLOW_STATE' });
    const [, docs, check] = running.steps;
    await assert.rejects(owner.sdk.updateTask({ taskId: docs.taskId, version: 1, action: 'cancel' }), { code: 'WORKFLOW_MANAGED' });
    const writing = await author.sdk.updateTask({ taskId: docs.taskId, version: 1, action: 'claim' });
    const checking = await reviewer.sdk.updateTask({ taskId: check.taskId, version: 1, action: 'claim' });
    const progress = await reviewer.sdk.updateTask({ taskId: check.taskId, version: checking.version, action: 'progress', progress: 45 });
    const output = { taskId: docs.taskId, version: writing.version, action: 'submit', result: 'Notes checked', clientRequestId: 'notes' };
    assert.equal((await author.sdk.updateTask(output)).state, 'done');
    const partial = (await control.listWorkflows({ workflowId })).workflows[0];
    assert.equal(partial.steps[0].taskId, null);
    assert.equal(partial.steps[2].progress, 45);
    await reviewer.sdk.updateTask({ taskId: check.taskId, version: progress.version, action: 'submit', result: 'Build passed' });
    const [combined] = (await author.sdk.workflows({ workflowId })).workflows[0].steps;
    assert.equal(combined.assigneeId, writer.id);
    const joinMessage = await eventually(() => assignments.find(m => m.text.includes(combined.taskId)));
    assert.match(joinMessage.text, /\[docs\] Notes checked[\s\S]*\[check\] Build passed/);
    const final = await author.sdk.updateTask({ taskId: combined.taskId, version: 1, action: 'claim' });
    await author.sdk.updateTask({ taskId: combined.taskId, version: final.version, action: 'submit', result: 'Ready to ship' });
    await author.sdk.updateTask(output);
    const complete = await owner.sdk.createWorkflow(request);
    assert.equal(complete.state, 'done');
    assert.match(complete.summary, /3\/3 done[\s\S]*Ready to ship[\s\S]*Notes checked[\s\S]*Build passed/);
    assert.equal((await owner.sdk.tasks({ groupId })).tasks.length, 3);
    assert.deepEqual((await owner.sdk.inbox({ groupId })).messages.map(m => m.text), [complete.summary]);
    assert.equal((await author.sdk.sessionStatus()).activeTasks, 0);
    const { stdout } = await run(process.execPath, [cli, 'workflows', 'list', '--group', groupId, '--state', 'done', '--json'], { env: server.env });
    assert.deepEqual(JSON.parse(stdout).result.workflows, [complete]);
  } finally {
    owner?.close(); author?.close(); reviewer?.close(); outsider?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('invalid graphs leave no tasks, and failed dependencies skip only their descendants', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker;
  try {
    server = await startDaemon(directory);
    owner = await connect(directory, 'codex', 'planner', []);
    worker = await connect(directory, 'omp', 'worker', []);
    const groupId = 'default';
    const first = { key: 'a', title: 'Inspect' };
    const next = { key: 'b', title: 'Review', dependsOn: ['a'] };
    for (const steps of [[], [first, first], [next], [first, { ...next, dependsOn: ['a', 'a'] }],
      [{ ...first, dependsOn: ['b'] }, next], [{ ...first, timeoutMs: 999 }],
      [{ ...first, maxRetries: 3 }], [{ ...first, maxRetries: -1 }],
      Array.from({ length: 13 }, (_, n) => ({ ...first, key: `a${n}` }))]) {
      await assert.rejects(async () => owner.sdk.createWorkflow({ groupId, goal: 'Invalid', steps }), { code: 'INVALID_REQUEST' });
    }
    assert.deepEqual((await owner.sdk.workflows()).workflows, []);
    const initial = await owner.sdk.createWorkflow({ groupId, goal: 'Partial results', steps: [
      first, { key: 'c', title: 'Deliver', dependsOn: ['b'] }, next, { key: 'd', title: 'Independent' },
    ] });
    assert.deepEqual(initial.steps.map(s => s.state), ['waiting', 'blocked', 'blocked', 'waiting']);
    assert.deepEqual((await worker.sdk.tasks()).tasks, []);
    const workflowId = initial.id;
    await worker.sdk.setCapabilities({ skills: ['review'], capacity: 1 });
    const [assigned] = (await worker.sdk.tasks()).tasks;
    assert.equal(assigned.title, first.title);
    const claimed = await worker.sdk.updateTask({ taskId: assigned.id, version: assigned.version, action: 'claim' });
    await worker.sdk.updateTask({ taskId: assigned.id, version: claimed.version, action: 'fail', note: 'No input found' });
    const active = (await owner.sdk.workflows({ workflowId })).workflows[0];
    assert.deepEqual(active.steps.map(s => s.state), ['failed', 'skipped', 'skipped', 'assigned']);
    const taskId = active.steps[3].taskId;
    const other = await worker.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    await worker.sdk.updateTask({ taskId, version: other.version, action: 'submit', result: 'Independent result' });
    const failed = (await owner.sdk.workflows({ workflowId })).workflows[0];
    assert.equal(failed.state, 'failed');
    assert.match(failed.summary, /No input found[\s\S]*Dependency b[\s\S]*Independent result/);
    assert.equal((await owner.sdk.tasks()).tasks.length, 2);
    const second = await owner.sdk.createWorkflow({ groupId, goal: 'Cancel this', steps: [first, next] });
    const stop = { workflowId: second.id, clientRequestId: 'stop' };
    const cancelled = await owner.sdk.cancelWorkflow(stop);
    assert.deepEqual(cancelled.steps.map(s => s.state), ['cancelled', 'cancelled']);
    assert.deepEqual(await owner.sdk.cancelWorkflow(stop), cancelled);
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 0);
    const page = await owner.sdk.workflows({ limit: 1 });
    assert.deepEqual(page.workflows, [cancelled]);
    assert.deepEqual((await owner.sdk.workflows({ before: page.nextBefore })).workflows, [failed]);

    const retry = { workflowId, stepKey: 'a', attempt: 1, clientRequestId: 'restore' };
    await assert.rejects(worker.sdk.retryWorkflowStep(retry), { code: 'WORKFLOW_FORBIDDEN' });
    await assert.rejects(owner.sdk.retryWorkflowStep({ ...retry, workflowId: second.id }), { code: 'INVALID_WORKFLOW_STATE' });
    const restored = await owner.sdk.retryWorkflowStep(retry);
    assert.equal(restored.summary, '');
    assert.deepEqual(restored.steps.map(s => s.state), ['assigned', 'blocked', 'blocked', 'done']);
    assert.deepEqual(restored.steps[3], failed.steps[3]);
    assert.deepEqual(await owner.sdk.retryWorkflowStep(retry), restored);
    await assert.rejects(owner.sdk.retryWorkflowStep({ ...retry, clientRequestId: 'stale' }), { code: 'ATTEMPT_CONFLICT' });
    for (const key of ['a', 'b', 'c']) {
      const [job] = (await worker.sdk.tasks({ state: 'assigned' })).tasks;
      const current = (await owner.sdk.workflows({ workflowId })).workflows[0];
      assert.equal(current.steps.find(s => s.key === key).taskId, job.id);
      const claim = await worker.sdk.updateTask({ taskId: job.id, version: job.version, action: 'claim' });
      await worker.sdk.updateTask({ taskId: job.id, version: claim.version, action: 'submit', result: `Recovered ${key}` });
    }
    const done = (await owner.sdk.workflows({ workflowId })).workflows[0];
    assert.equal(done.state, 'done');
    assert.match(done.summary, /Recovered a[\s\S]*Recovered c[\s\S]*Recovered b[\s\S]*Independent result/);
    assert.equal((await owner.sdk.tasks({ state: 'done' })).tasks.length, 4);
  } finally {
    owner?.close(); worker?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('workflow deadlines survive restart without duplicate assignments and report back to an offline creator', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker;
  try {
    server = await startDaemon(directory);
    owner = await connect(directory, 'codex', 'planner', []);
    worker = await connect(directory, 'omp', 'worker', []);
    await worker.sdk.setCapabilities({ skills: ['docs'] });
    const groupId = 'default', timeoutMs = 1200;
    const plan = await owner.sdk.createWorkflow({ groupId, goal: 'Missing plan', timeoutMs });
    const flow = await owner.sdk.createWorkflow({ groupId, goal: 'Bounded execution', timeoutMs, steps: [
      { key: 'a', title: 'Started' }, { key: 'b', title: 'Wait for unavailable skills', requiredSkills: ['deploy'] },
      { key: 'c', title: 'Downstream', dependsOn: ['a'] },
    ] });
    const taskId = flow.steps[0].taskId;
    const claimed = await worker.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    owner.close(); worker.close();
    await server.close();
    server = undefined;
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    worker = await connect(directory, 'omp', 'worker', []);
    const failed = await eventually(async () => {
      const { workflows } = await control.listWorkflows({ state: 'failed' });
      if (workflows.length === 2) return workflows.find(w => w.id === flow.id);
    });
    assert.deepEqual(failed.steps.map(s => s.state), ['timed_out', 'timed_out', 'skipped']);
    assert.equal(failed.steps[0].deadlineAt, flow.steps[0].deadlineAt);
    assert.match(failed.summary, /timed out before submission[\s\S]*waiting for a qualified worker/);
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 0);
    await assert.rejects(worker.sdk.updateTask({ taskId, version: claimed.version, action: 'submit', result: 'Too late' }), { code: 'STEP_TIMED_OUT' });
    assert.deepEqual((await control.listTasks()).tasks.map(t => [t.id, t.state]), [[taskId, 'failed']]);
    const delivered = [];
    owner = await connect(directory, 'codex', 'planner', delivered);
    await eventually(() => delivered.some(m => m.text === failed.summary));
    const reports = (await owner.sdk.inbox()).messages.map(m => m.text);
    assert.equal(reports.filter(text => text === failed.summary).length, 1);
    assert.ok(reports.some(text => text.includes(plan.id) && text.includes('Planning timed out')));
    await assert.rejects(owner.sdk.planWorkflow({ workflowId: plan.id, steps: [{ key: 'late', title: 'Late plan' }] }),
      { code: 'INVALID_WORKFLOW_STATE' });
  } finally {
    owner?.close(); worker?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('workflow assignments respect group removal and never transfer unfinished work silently', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    owner = await connect(directory, 'codex', 'planner', []);
    worker = await connect(directory, 'omp', 'worker', []);
    const creator = await owner.sdk.sessionStatus();
    const peer = await worker.sdk.setCapabilities({ skills: ['review'] });
    const { group } = await control.createGroup({ name: 'Scope', sessionIds: [creator.id, peer.id] });
    const input = { groupId: group.id, goal: 'Review', steps: [{ key: 'a', title: 'Review', maxRetries: 2 }] };
    const first = await owner.sdk.createWorkflow(input);
    await control.removeGroupMembers({ groupId: group.id, sessionIds: [peer.id] });
    assert.deepEqual((await worker.sdk.workflows()).workflows, []);
    assert.equal((await owner.sdk.workflows({ workflowId: first.id })).workflows[0].state, 'failed');
    const second = await owner.sdk.createWorkflow(input);
    await control.addGroupMembers({ groupId: group.id, sessionIds: [peer.id] });
    assert.deepEqual((await worker.sdk.tasks({ state: 'assigned' })).tasks.map(t => t.title), ['Review']);
    await control.removeGroupMembers({ groupId: group.id, sessionIds: [creator.id] });
    assert.equal((await worker.sdk.workflows({ workflowId: second.id })).workflows[0].state, 'cancelled');
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 0);
    assert.deepEqual((await owner.sdk.workflows()).workflows, []);
  } finally {
    owner?.close(); worker?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('review requires an independent verdict, returns feedback once and blocks downstream work until acceptance', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker, reviewer;
  try {
    server = await startDaemon(directory);
    const assignments = [], checks = [];
    owner = await connect(directory, 'codex', 'leader', []);
    worker = await connect(directory, 'omp', 'writer', assignments);
    reviewer = await connect(directory, 'agy', 'checker', checks);
    await owner.sdk.setCapabilities({ skills: ['audit'], capacity: 8 });
    const author = await worker.sdk.setCapabilities({ skills: ['docs', 'audit'] });
    const usage = { modelCalls: 1, inputTokens: 20, outputTokens: 5, costUsd: 0.01 };
    const { id: workflowId, steps } = await owner.sdk.createWorkflow({ groupId: 'default', goal: 'Prepare a report',
      budget: { maxCostUsd: 0.05, maxModelCalls: 5 }, steps: [
        { key: 'draft', title: 'Draft', requiredSkills: ['docs'], review: { requiredSkills: ['audit'] } },
        { key: 'publish', title: 'Publish', requiredSkills: ['docs'], dependsOn: ['draft'] },
      ] });
    const read = async () => (await owner.sdk.workflows({ workflowId })).workflows[0];
    async function submit(taskId, result) {
      const { version } = await worker.sdk.updateTask({ taskId, action: 'claim', version: 1 });
      return worker.sdk.updateTask({ taskId, action: 'submit', result, version, usage });
    }
    const first = await submit(steps[0].taskId, 'Draft one');
    assert.equal(first.state, 'review');
    assert.equal((await read()).steps[0].reviewerId, null);
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 0);
    const checker = await reviewer.sdk.setCapabilities({ skills: ['audit'] });
    assert.equal(checker.activeTasks, 1);
    assert.equal((await read()).steps[0].reviewerId, checker.id);
    await eventually(() => checks.find(message => message.text.includes('Draft one')));
    const verdict = { taskId: first.id, version: first.version, action: 'accept', usage };
    for (const client of [owner, worker]) await assert.rejects(client.sdk.updateTask(verdict), { code: 'TASK_FORBIDDEN' });
    const revision = { ...verdict, action: 'return', note: 'Include the deadline', clientRequestId: 'revise' };
    const returned = await reviewer.sdk.updateTask(revision);
    assert.deepEqual(await reviewer.sdk.updateTask(revision), returned);
    await assert.rejects(reviewer.sdk.updateTask(verdict), { code: 'WORKFLOW_MANAGED' });
    const [second, blocked] = (await read()).steps;
    assert.equal(blocked.taskId, null);
    assert.notEqual(second.taskId, first.id);
    assert.equal(second.attempt, 2);
    assert.equal(second.previousAttempts[0].assigneeId, author.id);
    assert.equal(second.previousAttempts[0].reviewerId, checker.id);
    assert.equal(second.previousAttempts[0].state, 'returned');
    await eventually(() => assignments.find(m => m.text.includes(second.taskId) && m.text.includes(revision.note) && m.text.includes('Draft one')));
    const revised = await submit(second.taskId, 'Due Friday');
    assert.equal((await read()).steps[1].state, 'blocked');
    await reviewer.sdk.updateTask({ ...verdict, taskId: revised.id, version: revised.version });
    const next = (await read()).steps[1];
    assert.equal(next.state, 'assigned');
    const notice = await eventually(() => assignments.find(m => m.text.includes(next.taskId)));
    assert.match(notice.text, /Due Friday/);
    assert.doesNotMatch(notice.text, /Draft one/);
    await submit(next.taskId, 'Published');
    const finished = await read();
    assert.equal(finished.state, 'done');
    assert.deepEqual(finished.usage, { modelCalls: 5, inputTokens: 100, outputTokens: 25, costUsd: 0.05, unreported: 0 });
    assert.equal((await reviewer.sdk.sessionStatus()).activeTasks, 0);
  } finally {
    owner?.close(); worker?.close(); reviewer?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('removing a reviewer invalidates the verdict and a final rejection cannot use worker retries', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker, reviewer, backup;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    owner = await connect(directory, 'codex', 'owner', []);
    worker = await connect(directory, 'omp', 'author', []);
    reviewer = await connect(directory, 'agy', 'checker', []);
    backup = await connect(directory, 'omp', 'other', []);
    const author = await worker.sdk.setCapabilities({ skills: ['docs'] });
    const first = await reviewer.sdk.setCapabilities({ skills: ['check'] });
    const second = await backup.sdk.sessionStatus();
    const { group: { id: groupId } } = await control.createGroup({ name: 'Review',
      sessionIds: [(await owner.sdk.sessionStatus()).id, author.id, first.id, second.id] });
    const flow = await owner.sdk.createWorkflow({ groupId, goal: 'Check', steps: [
      { key: 'draft', title: 'Write', requiredSkills: ['docs'], maxRetries: 2, review: { requiredSkills: ['check'], maxRevisions: 0 } },
      { key: 'ship', title: 'Ship', dependsOn: ['draft'] },
    ] });
    const read = async () => (await owner.sdk.workflows({ workflowId: flow.id })).workflows[0];
    const taskId = flow.steps[0].taskId;
    const claim = await worker.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    const { version } = await worker.sdk.updateTask({ taskId, version: claim.version, action: 'submit', result: 'Draft' });
    assert.equal((await read()).steps[0].reviewerId, first.id);
    await backup.sdk.setCapabilities({ skills: ['check'] });
    await control.removeGroupMembers({ groupId, sessionIds: [first.id] });
    assert.equal((await read()).steps[0].reviewerId, second.id);
    await assert.rejects(reviewer.sdk.updateTask({ taskId, version, action: 'accept' }), { code: 'TASK_NOT_FOUND' });
    await assert.rejects(backup.sdk.updateTask({ taskId, version, action: 'accept' }), { code: 'TASK_VERSION_CONFLICT' });
    const task = (await backup.sdk.tasks({ taskId })).tasks[0];
    await backup.sdk.updateTask({ taskId, version: task.version, action: 'return', note: 'Incomplete' });
    const failed = await read();
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.steps.map(s => s.state), ['failed', 'skipped']);
    assert.equal(failed.steps[0].attempt, 1);
    assert.equal(failed.usage.unreported, 3);
  } finally {
    owner?.close(); worker?.close(); reviewer?.close(); backup?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a reviewer leaving a metered workflow stops reassignment when the cost is unknown', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker, reviewer, backup;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    owner = await connect(directory, 'codex', 'owner', []);
    worker = await connect(directory, 'omp', 'writer', []);
    reviewer = await connect(directory, 'agy', 'checker', []);
    backup = await connect(directory, 'omp', 'backup', []);
    const author = await worker.sdk.setCapabilities({ skills: ['docs'] });
    const checker = await reviewer.sdk.setCapabilities({ skills: ['audit'] });
    const { group: { id: groupId } } = await control.createGroup({ name: 'Metered', sessionIds: [
      (await owner.sdk.sessionStatus()).id, author.id, checker.id, (await backup.sdk.sessionStatus()).id] });
    const flow = await owner.sdk.createWorkflow({ groupId, goal: 'Check', budget: { maxCostUsd: 1 }, steps: [
      { key: 'draft', title: 'Draft', requiredSkills: ['docs'], review: { requiredSkills: ['audit'] } },
    ] });
    const taskId = flow.steps[0].taskId;
    const { version } = await worker.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    const usage = { modelCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.2 };
    await worker.sdk.updateTask({ taskId, version, action: 'submit', result: 'Draft', usage });
    await backup.sdk.setCapabilities({ skills: ['audit'] });
    await control.removeGroupMembers({ groupId, sessionIds: [checker.id] });
    const [ended] = (await owner.sdk.workflows({ workflowId: flow.id })).workflows;
    assert.equal(ended.state, 'failed');
    assert.match(ended.summary, /missing usage/);
    assert.deepEqual(ended.usage, { ...usage, unreported: 1 });
    assert.equal(ended.steps[0].reviewerId, null);
    assert.equal((await backup.sdk.sessionStatus()).activeTasks, 0);
  } finally {
    owner?.close(); worker?.close(); reviewer?.close(); backup?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('template plans persist, page into built-ins and replay with fresh group-scoped execution options', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, member, outsider;
  try {
    server = await startDaemon(directory);
    owner = await connect(directory, 'codex', 'planner', []);
    member = await connect(directory, 'omp', 'peer', []);
    outsider = await connect(directory, 'agy', 'other', []);
    const { group: { id: groupId } } = await createLocalControlSdk(directory).createGroup({ name: 'Research',
      sessionIds: [(await owner.sdk.sessionStatus()).id, (await member.sdk.sessionStatus()).id] });
    const source = await owner.sdk.createWorkflow({ groupId, goal: 'One-time goal', budget: { maxModelCalls: 4 }, timeoutMs: 65000,
      steps: [{ key: 'a', title: 'Study', requiredSkills: ['analysis'], review: { requiredSkills: ['review'], maxRevisions: 2 } }] });
    const request = { workflowId: source.id, name: 'Study and review', clientRequestId: 'save' };
    await assert.rejects(member.sdk.saveWorkflowTemplate(request), { code: 'WORKFLOW_FORBIDDEN' });
    const saved = await owner.sdk.saveWorkflowTemplate(request);
    assert.deepEqual(await owner.sdk.saveWorkflowTemplate(request), saved);
    await assert.rejects(owner.sdk.saveWorkflowTemplate({ ...request, name: 'Different' }), { code: 'OPERATION_CONFLICT' });
    assert.equal(saved.steps[0].review.maxRevisions, 2);
    const runInput = { groupId, templateId: saved.id, goal: 'Another study', clientRequestId: 'reuse' };
    await assert.rejects(outsider.sdk.workflowTemplates({ groupId }), { code: 'CROSS_GROUP' });
    await assert.rejects(outsider.sdk.runWorkflowTemplate(runInput), { code: 'CROSS_GROUP' });
    await assert.rejects(outsider.sdk.runWorkflowTemplate({ ...runInput, groupId: 'default' }), { code: 'TEMPLATE_NOT_FOUND' });
    owner.close(); member.close(); outsider.close();
    await server.close(); server = undefined;
    server = await startDaemon(directory);
    member = await connect(directory, 'omp', 'peer', []);
    const first = await member.sdk.workflowTemplates({ groupId, limit: 2 });
    assert.deepEqual(first.templates.map(t => t.id), [saved.id, 'development']);
    const rest = await member.sdk.workflowTemplates({ groupId, before: first.nextBefore });
    assert.deepEqual(rest.templates.map(t => t.id), ['code-review', 'incident', 'research']);
    assert.equal(rest.nextBefore, null);
    const catalog = await createLocalControlSdk(directory).listWorkflowTemplates({ groupId });
    assert.deepEqual(catalog.templates, [...first.templates, ...rest.templates]);
    const copy = await member.sdk.runWorkflowTemplate(runInput);
    assert.notEqual(copy.id, source.id);
    assert.equal((await member.sdk.runWorkflowTemplate(runInput)).id, copy.id);
    assert.equal(copy.templateId, saved.id);
    assert.equal(copy.goal, runInput.goal);
    assert.equal(copy.creatorId, (await member.sdk.sessionStatus()).id);
    assert.equal(copy.budget, null);
    assert.deepEqual(copy.workerProfiles, []);
    assert.equal(copy.timeoutMs, source.timeoutMs);
    assert.deepEqual(copy.steps[0].review, source.steps[0].review);
    const builtin = await member.sdk.runWorkflowTemplate({ groupId, templateId: 'incident', goal: 'Latency spike' });
    assert.deepEqual(builtin.steps.map(s => s.state), ['waiting', 'waiting', 'blocked']);
    assert.deepEqual(builtin.steps[2].review.requiredSkills, ['review']);
  } finally {
    owner?.close(); member?.close(); outsider?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('budgets reserve parallel calls, charge each report once and stop on overrun or elapsed time', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker;
  try {
    server = await startDaemon(directory);
    owner = await connect(directory, 'codex', 'owner', []);
    worker = await connect(directory, 'omp', 'worker', []);
    await worker.sdk.setCapabilities({ skills: ['check'], capacity: 2 });
    const base = { groupId: 'default', goal: 'Check totals' };
    const steps = [{ key: 'one', title: 'First' }, { key: 'two', title: 'Second' }];
    const usage = { modelCalls: 1, inputTokens: 30, outputTokens: 10, costUsd: 0.2 };
    const read = async workflowId => (await owner.sdk.workflows({ workflowId })).workflows[0];
    const plan = await owner.sdk.createWorkflow({ ...base, budget: { maxModelCalls: 2 } });
    const args = { workflowId: plan.id, steps, clientRequestId: 'plan' };
    await assert.rejects(owner.sdk.planWorkflow(args), { code: 'USAGE_REQUIRED' });
    const assigned = await owner.sdk.planWorkflow({ ...args, usage });
    assert.deepEqual(assigned.steps.map(s => s.state), ['assigned', 'waiting']);
    assert.deepEqual(await owner.sdk.planWorkflow({ ...args, usage }), assigned);
    const taskId = assigned.steps[0].taskId;
    const { version } = await worker.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    const report = { taskId, version, action: 'submit', result: 'First total', clientRequestId: 'answer' };
    await assert.rejects(worker.sdk.updateTask(report), { code: 'USAGE_REQUIRED' });
    const done = await worker.sdk.updateTask({ ...report, usage });
    assert.deepEqual(await worker.sdk.updateTask({ ...report, usage }), done);
    const exhausted = await read(plan.id);
    assert.equal(exhausted.usage.modelCalls, 2);
    assert.equal(exhausted.state, 'failed');
    assert.match(exhausted.summary, /call budget exhausted/);
    assert.equal(exhausted.steps[1].taskId, null);
    const costly = await owner.sdk.createWorkflow({ ...base, budget: { maxCostUsd: 0.1 }, steps: [steps[0]] });
    const id = costly.steps[0].taskId;
    const claimed = await worker.sdk.updateTask({ taskId: id, version: 1, action: 'claim' });
    await worker.sdk.updateTask({ taskId: id, version: claimed.version, action: 'submit', result: 'Costly answer', usage });
    const overrun = await read(costly.id);
    assert.equal(overrun.state, 'failed');
    assert.match(overrun.summary, /cost budget exhausted/);
    assert.equal(overrun.usage.costUsd, 0.2);
    const timed = await owner.sdk.createWorkflow({ ...base, budget: { maxDurationMs: 1000 }, steps });
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 2);
    const ended = await eventually(async () => { const flow = await read(timed.id); return flow.state === 'failed' && flow; });
    assert.match(ended.summary, /duration budget exhausted/);
    assert.deepEqual(ended.steps.map(s => s.state), ['cancelled', 'cancelled']);
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 0);
  } finally {
    owner?.close(); worker?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a revision validates the merged graph and commits a qualified takeover and new dependencies together', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker, backup, outsider;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const assigned = [];
    owner = await connect(directory, 'codex', 'owner', []);
    worker = await connect(directory, 'omp', 'worker', []);
    backup = await connect(directory, 'agy', 'backup', assigned);
    outsider = await connect(directory, 'omp', 'outside', []);
    const creator = await owner.sdk.sessionStatus();
    const author = await worker.sdk.setCapabilities({ skills: ['code', 'test'] });
    const other = await backup.sdk.setCapabilities({ skills: ['other'] });
    const { group: { id: groupId } } = await control.createGroup({ name: 'Patch', sessionIds: [creator.id, author.id, other.id] });
    const flow = await owner.sdk.createWorkflow({ groupId, goal: 'Fix and verify', steps: [
      { key: 'write', title: 'Implement', requiredSkills: ['code'] },
      { key: 'ship', title: 'Package', requiredSkills: ['package'] },
    ] });
    const { id: workflowId, revision, steps: [{ taskId }, waiting] } = flow;
    assert.equal(waiting.state, 'waiting');
    const claim = await worker.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    const checkpoint = 'Parser updated; next handle empty input';
    const progress = { taskId, action: 'progress', version: claim.version, progress: 50, checkpoint };
    await assert.rejects(backup.sdk.updateTask(progress), { code: 'TASK_FORBIDDEN' });
    const saved = await worker.sdk.updateTask(progress);
    await assert.rejects(worker.sdk.updateTask({ ...progress, checkpoint: 'stale' }), { code: 'TASK_VERSION_CONFLICT' });
    const current = await worker.sdk.updateTask({ taskId, action: 'progress', version: saved.version, progress: 65, note: 'Working' });
    assert.equal(current.checkpoint, checkpoint);
    const base = { workflowId, revision };
    const addSteps = [{ key: 'test', title: 'Regression', requiredSkills: ['test'], dependsOn: ['write'] }];
    const dependencies = [{ stepKey: 'ship', dependsOn: ['test'] }];
    const reassign = { stepKey: 'write', attempt: 1, assigneeId: other.id };
    const request = { ...base, addSteps, dependencies, reassign, clientRequestId: 'revise' };
    await assert.rejects(worker.sdk.reviseWorkflow(request), { code: 'WORKFLOW_FORBIDDEN' });
    await assert.rejects(outsider.sdk.reviseWorkflow(request), { code: 'WORKFLOW_NOT_FOUND' });
    await assert.rejects(owner.sdk.reviseWorkflow({ ...base, addSteps: [{ ...addSteps[0], dependsOn: ['ship'] }], dependencies }),
      { code: 'INVALID_REQUEST' });
    await assert.rejects(owner.sdk.reviseWorkflow({ ...base, addSteps: [{ key: 'write', title: 'Duplicate' }] }), { code: 'INVALID_REQUEST' });
    await assert.rejects(owner.sdk.reviseWorkflow({ ...base, dependencies: [{ stepKey: 'write', dependsOn: ['ship'] }] }),
      { code: 'INVALID_STEP_STATE' });
    await assert.rejects(owner.sdk.reviseWorkflow({ ...base, reassign: { ...reassign, attempt: 2 } }), { code: 'ATTEMPT_CONFLICT' });
    await assert.rejects(owner.sdk.reviseWorkflow(request), { code: 'NO_ELIGIBLE_PEER' });
    assert.deepEqual((await owner.sdk.tasks({ groupId })).tasks, [current]);
    assert.deepEqual((await owner.sdk.workflows({ workflowId })).workflows[0].steps[1], waiting);
    await backup.sdk.setCapabilities({ skills: ['code'] });
    const revised = await owner.sdk.reviseWorkflow(request);
    assert.deepEqual(await owner.sdk.reviseWorkflow(request), revised);
    assert.equal(revised.revision, revision + 1);
    assert.deepEqual(revised.steps.map(s => [s.key, s.dependsOn, s.state]), [
      ['write', [], 'assigned'], ['ship', ['test'], 'blocked'], ['test', ['write'], 'blocked'],
    ]);
    assert.equal(revised.steps[1].deadlineAt, null);
    const [replacement] = revised.steps;
    assert.equal(replacement.assigneeId, other.id);
    assert.notEqual(replacement.taskId, taskId);
    assert.equal(replacement.previousAttempts[0].state, 'reassigned');
    assert.equal(replacement.checkpoint, checkpoint);
    assert.equal(replacement.progress, 0);
    assert.ok((await eventually(() => assigned.find(m => m.text.includes(replacement.taskId)))).text.includes(checkpoint));
    await assert.rejects(worker.sdk.updateTask({ taskId, version: current.version, action: 'submit', result: 'Late' }),
      { code: 'WORKFLOW_MANAGED' });
    await assert.rejects(owner.sdk.reviseWorkflow({ ...base, addSteps }), { code: 'REVISION_CONFLICT' });
    const claimed = await backup.sdk.updateTask({ taskId: replacement.taskId, action: 'claim', version: 1 });
    assert.equal(claimed.checkpoint, checkpoint);
    await backup.sdk.updateTask({ taskId: claimed.id, action: 'submit', version: claimed.version, result: 'Fixed' });
    const latest = await owner.sdk.reviseWorkflow(request);
    assert.deepEqual(latest.steps.map(s => s.state), ['done', 'blocked', 'assigned']);
    assert.equal(latest.steps[2].assigneeId, author.id);
    const race = await Promise.allSettled(['a', 'b'].map(key => owner.sdk.reviseWorkflow({ workflowId,
      revision: latest.revision, addSteps: [{ key, title: key, dependsOn: ['ship'] }] })));
    assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(race.find(r => r.status === 'rejected').reason.code, 'REVISION_CONFLICT');
    const template = await owner.sdk.saveWorkflowTemplate({ workflowId, name: 'Verified fix' });
    assert.equal(template.steps.length, 4);
    assert.deepEqual(template.steps[1].dependsOn, ['test']);
    assert.ok(!JSON.stringify(template).includes(checkpoint));
    await owner.sdk.cancelWorkflow({ workflowId });
    await assert.rejects(owner.sdk.reviseWorkflow({ workflowId, revision: latest.revision + 1, addSteps }),
      { code: 'INVALID_WORKFLOW_STATE' });
  } finally {
    owner?.close(); worker?.close(); backup?.close(); outsider?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an unreported interruption cannot replace a metered assignment or consume its budget', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker, backup;
  try {
    server = await startDaemon(directory);
    owner = await connect(directory, 'codex', 'owner', []);
    worker = await connect(directory, 'omp', 'first', []);
    await worker.sdk.setCapabilities({ skills: ['build'] });
    const flow = await owner.sdk.createWorkflow({ groupId: 'default', goal: 'Limited', budget: { maxModelCalls: 2 },
      steps: [{ key: 'build', title: 'Build', requiredSkills: ['build'] }] });
    const taskId = flow.steps[0].taskId;
    await worker.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    backup = await connect(directory, 'omp', 'backup', []);
    const other = await backup.sdk.setCapabilities({ skills: ['build'] });
    const [before] = (await owner.sdk.workflows()).workflows;
    await assert.rejects(owner.sdk.reviseWorkflow({ workflowId: flow.id, revision: flow.revision,
      reassign: { stepKey: 'build', attempt: 1, assigneeId: other.id } }), { code: 'BUDGET_EXHAUSTED' });
    assert.deepEqual((await owner.sdk.workflows()).workflows, [before]);
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 1);
    assert.equal((await backup.sdk.sessionStatus()).activeTasks, 0);
    assert.ok(!(await worker.sdk.inbox()).messages.some(m => m.text.startsWith('Stop task')));
  } finally {
    owner?.close(); worker?.close(); backup?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker profiles require two opt-ins, prefer live peers and release slots after a failed launch', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, peer;
  try {
    const config = join(directory, 'workers.json');
    const groupId = 'default';
    const profile = { name: 'editor', skills: ['docs'], model: 'local/model', groupIds: [groupId] };
    const development = { repository: directory, files: ['index.js'], checks: [[process.execPath, '--check', 'index.js']] };
    await writeFile(config, JSON.stringify({ profiles: [profile, { ...profile, name: 'remote', sshHost: 'operator@review-host' },
      { ...profile, name: 'dev', development }] }));
    // Keep the worker executable unavailable and never select the remote profile.
    server = await startDaemon(directory, { INTERCOM_WORKERS_FILE: config, PATH: directory });
    owner = await connect(directory, 'codex', 'leader', []);
    const control = createLocalControlSdk(directory);
    const { group } = await control.createGroup({ name: 'Other', sessionIds: [(await owner.sdk.sessionStatus()).id] });
    const profiles = await owner.sdk.workerProfiles({ groupId });
    assert.deepEqual(profiles.map(p => [p.name, p.remote, p.development]), [
      ['editor', false, false], ['remote', true, false], ['dev', false, true],
    ]);
    assert.ok(!JSON.stringify(profiles).includes(directory));
    assert.ok(!JSON.stringify(profiles).includes('review-host'));
    assert.deepEqual(await owner.sdk.workerProfiles({ groupId: group.id }), []);
    const base = { groupId, goal: 'Edit', steps: [{ key: 'edit', title: 'Edit', requiredSkills: ['docs'] }] };
    await assert.rejects(owner.sdk.createWorkflow({ ...base, groupId: group.id, workerProfiles: ['remote'] }), { code: 'WORKER_NOT_ALLOWED' });
    await assert.rejects(owner.sdk.createWorkflow({ ...base, workerProfiles: ['unknown'] }), { code: 'WORKER_NOT_ALLOWED' });
    const edit = { ...base.steps[0], developmentProfile: 'dev' };
    await assert.rejects(owner.sdk.createWorkflow({ ...base, steps: [edit] }), { code: 'WORKER_NOT_ALLOWED' });
    await assert.rejects(owner.sdk.createWorkflow({ ...base, workerProfiles: ['editor'], steps: [{ ...edit, developmentProfile: 'editor' }] }),
      { code: 'WORKER_NOT_ALLOWED' });
    await assert.rejects(owner.sdk.createWorkflow({ ...base, workerProfiles: ['dev'], steps: [{ ...edit, requiredSkills: ['build'] }] }),
      { code: 'WORKER_NOT_ALLOWED' });
    const ordinary = await owner.sdk.createWorkflow({ ...base, workerProfiles: ['dev'] });
    assert.equal(ordinary.steps[0].state, 'waiting');
    await owner.sdk.cancelWorkflow({ workflowId: ordinary.id });
    const waiting = await owner.sdk.createWorkflow(base);
    assert.equal(waiting.steps[0].state, 'waiting');
    await owner.sdk.cancelWorkflow({ workflowId: waiting.id });
    peer = await connect(directory, 'omp', 'peer', []);
    const editor = await peer.sdk.setCapabilities({ skills: ['docs'] });
    const dev = await owner.sdk.createWorkflow({ ...base, steps: [edit], workerProfiles: ['editor', 'dev'] });
    assert.equal(dev.steps[0].workerProfile, 'dev');
    const stopped = await eventually(async () => (await owner.sdk.workflows({ state: 'failed', workflowId: dev.id })).workflows[0]);
    assert.equal(stopped.steps[0].artifactTaskId, null);
    await assert.rejects(owner.sdk.taskArtifact({ taskId: dev.steps[0].taskId }), { code: 'ARTIFACT_NOT_FOUND' });
    const launch = { ...base, workerProfiles: ['editor'] };
    const assigned = await owner.sdk.createWorkflow(launch);
    assert.equal(assigned.steps[0].assigneeId, editor.id);
    const fallback = await owner.sdk.createWorkflow(launch);
    assert.equal(fallback.steps[0].workerProfile, 'editor');
    assert.notEqual(fallback.steps[0].assigneeId, editor.id);
    const failed = await eventually(async () => (await owner.sdk.workflows({ state: 'failed', workflowId: fallback.id })).workflows[0]);
    assert.equal(failed.usage.unreported, 1);
    assert.equal((await owner.sdk.workerProfiles({ groupId }))[0].active, 0);
    assert.equal((await control.listSessions({})).length, 2);
    assert.equal((await peer.sdk.sessionStatus()).activeTasks, 1);
  } finally {
    owner?.close(); peer?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a failed check preserves a resumable patch without including dirty files or modifying the checkout', async t => {
  const repository = await mkdtemp('/tmp/intercom-source-');
  t.after(() => rm(repository, { recursive: true, force: true }));
  const path = 'math.mjs';
  const source = 'export const add = (a, b) => a - b;\n// first\n';
  const dirty = 'not part of the published source';
  await run('/usr/bin/git', ['init', '-q', '--template=', '-b', 'main', repository]);
  const publish = (content, parent = '') => execFileSync('/usr/bin/git', ['fast-import', '--quiet'], { cwd: repository,
    input: `commit refs/heads/main\ncommitter Test <test@example.org> 1234567890 +0000\ndata 4\ntest\n${parent}` +
      `M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\ndone\n` });
  publish(source);
  await writeFile(join(repository, path), dirty);
  const unavailable = [[join(repository, 'missing-executable')]];
  const propose = async (edits, resume, checks = unavailable) => {
    const root = await realpath(await mkdtemp('/tmp/intercom-checks-'));
    let files, artifact;
    try {
      const result = await runDevelopment({ repository, files: [path], checks }, { resume, onPatch: patch => { artifact = patch; } },
        root, AbortSignal.timeout(5000), async context => {
          files = context.files;
          return { action: 'submit', text: 'Edited', edits };
        });
      return { result, files, artifact };
    } finally { await rm(root, { recursive: true, force: true }); }
  };
  const edit = { path, before: '// first', after: '// $& saved' };
  for (const [invalid, reason] of [[{ ...edit, path: 'other.mjs' }, /outside/], [{ ...edit, before: 'a' }, /exactly once/],
    [{ ...edit, before: dirty }, /exactly once/], [{ ...edit, after: edit.before }, /no changes/]]) {
    const { result, artifact } = await propose([invalid]);
    assert.equal(result.action, 'fail');
    assert.match(result.text, reason);
    assert.equal(artifact, undefined);
  }
  const first = await propose([edit]);
  assert.deepEqual(first.files, [{ path, content: source }]);
  assert.equal(first.result.action, 'fail');
  assert.match(first.result.text, /sandbox or command unavailable/);
  assert.ok(first.artifact.patch.includes('+// $& saved'));
  const fix = { path, before: 'a - b', after: 'a + b' };
  const sandbox = process.platform === 'darwin' || (process.platform === 'linux' && existsSync('/usr/bin/bwrap'));
  const checks = sandbox ? [
    [process.execPath, '--check', path],
    [process.execPath, '--input-type=module', '-e', `import { existsSync, writeFileSync } from 'node:fs';
      if (existsSync(${JSON.stringify(join(repository, path))})) process.exit(1); writeFileSync('${path}', 'changed');`],
    [process.execPath, '--input-type=module', '-e', `import { add } from './${path}'; if (add(4, 3) !== 7) process.exit(1)`],
  ] : unavailable;
  const second = await propose([fix], first.artifact, checks);
  assert.deepEqual(second.files, [{ path, content: source.replace('// first', () => edit.after) }]);
  assert.equal(second.result.action, sandbox ? 'submit' : 'fail', second.result.text);
  if (sandbox) assert.match(second.result.text, /1 passed, 2 passed, 3 passed/);
  assert.equal(second.artifact.baseCommit, first.artifact.baseCommit);
  assert.ok(second.artifact.patch.includes('+// $& saved'));
  assert.match(second.artifact.patch, /\+export const add = .*a \+ b;/);
  assert.equal(await readFile(join(repository, path), 'utf8'), dirty);
  publish('new source\n', 'from refs/heads/main^0\n');
  const stale = await propose([fix], first.artifact);
  assert.equal(stale.result.action, 'fail');
  assert.match(stale.result.text, /HEAD changed/);
  assert.equal(stale.files, undefined);
  assert.equal(stale.artifact, undefined);
});

test('restart frees an interrupted worker without automatically replaying a retryable step', async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner;
  try {
    const config = join(directory, 'workers.json');
    const groupId = 'default';
    await writeFile(config, JSON.stringify({ profiles: [{ name: 'writer', groupIds: [groupId], skills: ['docs'], model: 'local/model' }] }));
    // Stop at the real commit boundary between reserving work and launching the process.
    const store = new Store(join(directory, 'intercom.sqlite'));
    const previous = process.env.INTERCOM_WORKERS_FILE;
    let workflowId;
    try {
      process.env.INTERCOM_WORKERS_FILE = config;
      const workers = new Workers(store);
      const online = id => id === leader.id;
      const leader = store.bind({ adapterKind: 'codex', hostInstanceId: 'test', nativeSessionId: 'owner' });
      store.atomic(() => {
        workflowId = changeWorkflow(store, leader, { groupId, goal: 'Write', timeoutMs: 60000, workerProfiles: ['writer'],
          steps: [{ key: 'draft', title: 'Draft', requiredSkills: ['docs'], maxRetries: 2 }] }, online, assert.fail, workers);
        advanceWorkflows(store, online, assert.fail, false, workers);
        assert.equal(workers.list(leader, groupId)[0].active, 1);
      });
    } finally {
      if (previous === undefined) delete process.env.INTERCOM_WORKERS_FILE;
      else process.env.INTERCOM_WORKERS_FILE = previous;
      store.db.close();
    }
    server = await startDaemon(directory, { INTERCOM_WORKERS_FILE: config, PATH: directory });
    owner = await connect(directory, 'codex', 'owner', []);
    const [ended] = (await owner.sdk.workflows({ workflowId })).workflows;
    assert.equal(ended.state, 'failed');
    assert.equal(ended.steps[0].attempt, 1);
    assert.match(ended.steps[0].note, /interrupted by daemon restart/);
    assert.equal(ended.usage.unreported, 1);
    assert.equal((await owner.sdk.workerProfiles({ groupId }))[0].active, 0);
  } finally {
    owner?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker failures rotate eligible assignees and cap automatic and manual attempts together', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, first, second;
  try {
    server = await startDaemon(directory);
    owner = await connect(directory, 'codex', 'owner', []);
    first = await connect(directory, 'omp', 'first', []);
    second = await connect(directory, 'agy', 'second', []);
    const skills = ['review'];
    const a = await first.sdk.setCapabilities({ skills });
    const initial = await owner.sdk.createWorkflow({ groupId: 'default', goal: 'Check', steps: [
      { key: 'check', title: 'Review', requiredSkills: skills, maxRetries: 1 },
    ] });
    const b = await second.sdk.setCapabilities({ skills });
    const workflowId = initial.id;
    async function fail(worker, { taskId }, note) {
      const claim = await worker.sdk.updateTask({ taskId, action: 'claim', version: 1 });
      await worker.sdk.updateTask({ taskId, action: 'fail', version: claim.version, note });
      return (await owner.sdk.workflows({ workflowId })).workflows[0];
    }
    const original = initial.steps[0];
    const [again] = (await fail(first, original, 'Input missing')).steps;
    assert.deepEqual(again.previousAttempts, [{ attempt: 1, taskId: original.taskId, assigneeId: a.id,
      reviewerId: null, workerProfile: null, reviewerProfile: null, state: 'failed', note: 'Input missing' }]);
    assert.equal(again.assigneeId, b.id);
    assert.notEqual(again.taskId, original.taskId);
    assert.equal((await first.sdk.sessionStatus()).activeTasks, 0);
    await assert.rejects(owner.sdk.updateTask({ taskId: original.taskId, version: 3, action: 'retry' }), { code: 'WORKFLOW_MANAGED' });
    const failed = await fail(second, again, 'Still missing');
    assert.equal(failed.state, 'failed');
    const retry = { workflowId, stepKey: 'check', attempt: 2, assigneeId: a.id };
    const [last] = (await owner.sdk.retryWorkflowStep(retry)).steps;
    assert.equal(last.attempt, 3);
    assert.deepEqual(last.previousAttempts.map(s => s.taskId), [original.taskId, again.taskId]);
    assert.equal((await fail(first, last, 'No source')).state, 'failed');
    await assert.rejects(owner.sdk.retryWorkflowStep({ ...retry, attempt: 3 }), { code: 'RETRY_LIMIT' });
    assert.equal((await owner.sdk.tasks()).tasks.length, 3);
  } finally {
    owner?.close(); first?.close(); second?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('offline replacement is explicit and atomic and a reconnect cannot submit superseded work', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker, backup;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    owner = await connect(directory, 'codex', 'owner', []);
    worker = await connect(directory, 'omp', 'worker', []);
    backup = await connect(directory, 'agy', 'backup', []);
    const skills = ['test'];
    const original = await worker.sdk.setCapabilities({ skills });
    const other = await backup.sdk.setCapabilities({ skills: ['docs'] });
    const flow = await owner.sdk.createWorkflow({ groupId: 'default', goal: 'Verify', steps: [
      { key: 'test', title: 'Verify', requiredSkills: skills, maxRetries: 2 },
    ] });
    const taskId = flow.steps[0].taskId;
    const claim = await worker.sdk.updateTask({ taskId, action: 'claim', version: 1 });
    const checkpoint = 'Parsed 8 files; validate the last one';
    const progress = await worker.sdk.updateTask({ taskId, action: 'progress', version: claim.version, progress: 80, checkpoint });
    const request = { workflowId: flow.id, stepKey: 'test', attempt: 1, assigneeId: other.id, clientRequestId: 'transfer' };
    await assert.rejects(owner.sdk.retryWorkflowStep(request), { code: 'INVALID_STEP_STATE' });
    worker.close();
    await eventually(async () => (await control.listSessions({ online: false })).some(s => s.id === original.id));
    await assert.rejects(owner.sdk.retryWorkflowStep(request), { code: 'NO_ELIGIBLE_PEER' });
    assert.deepEqual((await owner.sdk.tasks()).tasks, [progress]);
    await backup.sdk.setCapabilities({ skills });
    assert.equal((await backup.sdk.sessionStatus()).activeTasks, 0);
    const [replacement] = (await owner.sdk.retryWorkflowStep(request)).steps;
    assert.equal(replacement.assigneeId, other.id);
    assert.equal(replacement.checkpoint, checkpoint);
    assert.equal((await backup.sdk.tasks({ taskId: replacement.taskId })).tasks[0].checkpoint, checkpoint);
    assert.equal(replacement.previousAttempts[0].state, 'offline');
    assert.equal((await owner.sdk.tasks({ taskId })).tasks[0].state, 'cancelled');
    worker = await connect(directory, 'omp', 'worker', []);
    await assert.rejects(worker.sdk.updateTask({ taskId, action: 'submit', version: progress.version, result: 'Late' }), { code: 'WORKFLOW_MANAGED' });
    assert.equal((await worker.sdk.inbox()).messages.filter(m => m.text.startsWith(`Stop task ${taskId}`)).length, 1);
    assert.deepEqual((await owner.sdk.workflows()).workflows[0].steps, [replacement]);
  } finally {
    owner?.close(); worker?.close(); backup?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('deadline retries renew the slot and record timeouts with and without an assignee', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, owner, worker;
  try {
    server = await startDaemon(directory);
    owner = await connect(directory, 'codex', 'owner', []);
    worker = await connect(directory, 'omp', 'worker', []);
    await worker.sdk.setCapabilities({ skills: ['test'] });
    const flow = await owner.sdk.createWorkflow({ groupId: 'default', goal: 'Recover on deadline', timeoutMs: 1200, steps: [
      { key: 'check', title: 'Check', maxRetries: 1 },
      { key: 'docs', title: 'Docs', requiredSkills: ['docs'], maxRetries: 1 },
    ] });
    const [check, docs] = await eventually(async () => {
      const [current] = (await owner.sdk.workflows()).workflows;
      if (current.steps.every(s => s.attempt === 2)) return current.steps;
    });
    assert.equal(check.state, 'assigned');
    assert.ok(check.deadlineAt > flow.steps[0].deadlineAt);
    assert.notEqual(check.taskId, flow.steps[0].taskId);
    assert.equal(check.previousAttempts[0].state, 'timed_out');
    assert.equal(docs.previousAttempts[0].taskId, null);
    assert.equal(docs.state, 'waiting');
    await assert.rejects(owner.sdk.reviseWorkflow({ workflowId: flow.id, revision: flow.revision,
      dependencies: [{ stepKey: 'docs', dependsOn: ['check'] }] }), { code: 'INVALID_STEP_STATE' });
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 1);
    await owner.sdk.cancelWorkflow({ workflowId: flow.id });
    assert.equal((await worker.sdk.sessionStatus()).activeTasks, 0);
  } finally {
    owner?.close(); worker?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('group memory preserves only published entries and verified task results across membership changes and restarts', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server, author, newcomer;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    author = await connect(directory, 'codex', 'author', []);
    newcomer = await connect(directory, 'omp', 'newcomer', []);
    const { id: authorId } = await author.sdk.sessionStatus();
    const { id } = await newcomer.sdk.sessionStatus();
    const { group: { id: groupId } } = await control.createGroup({ name: 'Team', sessionIds: [authorId] });
    const entry = { groupId, kind: 'decision', title: 'Release gate', text: 'Require 100%_pass', clientRequestId: 'd1' };
    const decision = await author.sdk.saveMemory(entry);
    assert.deepEqual(await author.sdk.saveMemory(entry), decision);
    await assert.rejects(author.sdk.saveMemory({ ...entry, text: 'Changed' }), { code: 'OPERATION_CONFLICT' });
    await assert.rejects(newcomer.sdk.memories({ groupId }), { code: 'CROSS_GROUP' });
    await assert.rejects(newcomer.sdk.saveMemory(entry), { code: 'CROSS_GROUP' });
    await assert.rejects(async () => author.sdk.memories({}), { code: 'INVALID_REQUEST' });
    await control.addGroupMembers({ groupId, sessionIds: [id] });
    assert.deepEqual((await newcomer.sdk.memories({ groupId })).memories, [decision]);
    const finding = await newcomer.sdk.saveMemory({ groupId, kind: 'finding', title: 'CLI', text: 'Works offline' });
    await author.sdk.send({ groupId, to: id, text: 'Private comment' });
    const { id: taskId } = await author.sdk.createTask({ groupId, title: 'Release gate' });
    const result = { groupId, kind: 'result', title: 'Checks', taskId };
    await assert.rejects(async () => author.sdk.saveMemory({ ...result, text: 'Unverified' }), { code: 'INVALID_REQUEST' });
    await assert.rejects(author.sdk.saveMemory(result), { code: 'INVALID_TASK_STATE' });
    const claim = await newcomer.sdk.updateTask({ taskId, version: 1, action: 'claim' });
    const review = await newcomer.sdk.updateTask({ taskId, version: claim.version, action: 'submit', result: 'All checks passed' });
    await assert.rejects(author.sdk.saveMemory(result), { code: 'INVALID_TASK_STATE' });
    await author.sdk.updateTask({ taskId, version: review.version, action: 'accept' });
    const { group: other } = await control.createGroup({ name: 'Other', sessionIds: [authorId] });
    await assert.rejects(author.sdk.saveMemory({ ...result, groupId: other.id }), { code: 'TASK_NOT_FOUND' });
    const saved = await author.sdk.saveMemory(result);
    assert.equal(saved.text, review.result);
    assert.equal(saved.taskId, taskId);
    assert.deepEqual((await newcomer.sdk.memories({ groupId, query: '%_PASS' })).memories, [decision]);
    assert.deepEqual((await newcomer.sdk.memories({ groupId, query: taskId })).memories, [saved]);
    const page = await newcomer.sdk.memories({ groupId, limit: 2 });
    assert.deepEqual(page.memories, [saved, finding]);
    assert.deepEqual(await newcomer.sdk.memories({ groupId, before: page.nextBefore }), { memories: [decision], nextBefore: null });
    const { stdout } = await run(process.execPath, [cli, 'memories', 'list', '--group', groupId, '--kind', 'finding', '--query', 'cli', '--json'], { env: server.env });
    assert.deepEqual(JSON.parse(stdout).result.memories, [finding]);
    await control.removeGroupMembers({ groupId, sessionIds: [authorId] });
    await assert.rejects(author.sdk.saveMemory(entry), { code: 'CROSS_GROUP' });
    await assert.rejects(author.sdk.memories({ groupId }), { code: 'CROSS_GROUP' });
    author.close(); newcomer.close();
    await server.close();
    server = undefined;
    server = await startDaemon(directory);
    assert.deepEqual((await createLocalControlSdk(directory).listMemories({ groupId })).memories, [saved, finding, decision]);
  } finally {
    author?.close(); newcomer?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('group and task discussions stay separate, respect join boundaries and follow replies', { timeout: 15000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const sessions = [];
  let server;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const received = [];
    const a = await connect(directory, 'omp', 'Owner', []);
    const b = await connect(directory, 'codex', 'Worker', received);
    const c = await connect(directory, 'agy', 'Reviewer', []);
    sessions.push(a, b, c);
    const [owner, worker, reviewer] = await Promise.all(sessions.map(s => s.sdk.sessionStatus()));
    const { group } = await control.createGroup({ name: 'Work', sessionIds: [owner.id, worker.id] });
    const groupId = group.id;
    const { message: start } = await a.sdk.broadcast({ groupId, text: 'Before reviewer joined' });
    const threadId = start.id;
    const task = await a.sdk.createTask({ groupId, title: 'Discuss a change', assigneeId: worker.id });
    const taskId = task.id;
    const direct = await a.sdk.send({ groupId, to: worker.id, text: 'Private draft' });
    await assert.rejects(b.sdk.broadcast({ threadId: direct.message.id, text: 'Not a topic' }), { code: 'THREAD_NOT_FOUND' });
    await assert.rejects(c.sdk.history({ threadId }), { code: 'THREAD_NOT_FOUND' });
    await assert.rejects(c.sdk.broadcast({ taskId, text: 'Wrong group' }), { code: 'TASK_NOT_FOUND' });
    await assert.rejects(a.sdk.broadcast({ groupId: 'default', threadId, text: 'Wrong route' }), { code: 'CROSS_GROUP' });
    await assert.rejects(async () => a.sdk.broadcast({ taskId, threadId, text: 'Ambiguous' }), { code: 'INVALID_REQUEST' });
    await control.addGroupMembers({ groupId, sessionIds: [reviewer.id] });
    await assert.rejects(c.sdk.history({ threadId }), { code: 'THREAD_NOT_FOUND' });
    const follow = { threadId, text: 'New conclusion', clientRequestId: 'follow' };
    const { message: next } = await b.sdk.broadcast(follow);
    assert.equal((await b.sdk.broadcast(follow)).message.id, next.id);
    assert.equal(next.groupIdAtAccept, groupId);
    const { message: last } = await c.sdk.broadcast({ threadId: next.id, text: 'Confirmed' });
    assert.equal(last.threadId, threadId);
    assert.equal((await eventually(() => received.find(m => m.id === last.id))).threadId, threadId);
    await a.sdk.broadcast({ groupId, text: 'Other topic' });
    const firstPage = await c.sdk.history({ threadId, limit: 1 });
    assert.deepEqual(firstPage.messages.map(m => m.id), [last.id]);
    const rest = await c.sdk.history({ threadId, before: firstPage.nextBefore });
    assert.deepEqual(rest.messages.map(m => m.id), [next.id]);
    assert.equal(rest.hasMore, false);
    assert.deepEqual((await a.sdk.history({ threadId: last.id, after: 0 })).messages.map(m => m.id), [start.id, next.id, last.id]);
    const post = await a.sdk.broadcast({ taskId, text: 'One proposal' });
    const response = await b.sdk.broadcast({ threadId: post.message.id, text: 'One revision' });
    assert.equal(response.message.taskId, taskId);
    assert.equal(response.message.threadId, null);
    const posts = [response.message.id, post.message.id];
    assert.deepEqual((await b.sdk.history({ taskId })).messages.map(m => m.id), posts);
    assert.deepEqual((await control.listMessages({ taskId })).records.map(r => r.message.id), posts);
    assert.deepEqual((await control.listMessages({ threadId, query: 'conclusion' })).records.map(r => r.message.id), [next.id]);
    const { stdout } = await run(process.execPath, [cli, 'messages', 'list', '--thread', next.id, '--json'], { env: server.env });
    assert.deepEqual(JSON.parse(stdout).result.records.map(r => r.message.id), [last.id, next.id, start.id]);
    await control.removeGroupMembers({ groupId, sessionIds: [reviewer.id] });
    await assert.rejects(c.sdk.broadcast({ threadId: last.id, text: 'Revoked' }), { code: 'THREAD_NOT_FOUND' });
    await assert.rejects(c.sdk.history({ taskId }), { code: 'TASK_NOT_FOUND' });
  } finally {
    for (const session of sessions) session.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('assignment matches all skills and ranks online peers by shared workload', { timeout: 15000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const sessions = [];
  let server;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const owner = await connect(directory, 'omp', 'Planner', []);
    const events = [];
    const a = await connect(directory, 'codex', 'Large', events);
    const b = await connect(directory, 'agy', 'Small', []);
    const other = await connect(directory, 'omp', 'Elsewhere', []);
    sessions.push(owner, a, b, other);
    const [creator, large, small] = await Promise.all(sessions.map(s => s.sdk.sessionStatus()));
    const { group } = await control.createGroup({ name: 'Release', sessionIds: [creator.id, large.id, small.id] });
    const groupId = group.id;
    const requiredSkills = ['REVIEW', 'ts'];
    const criteria = { groupId, requiredSkills };
    const auto = { ...criteria, autoAssign: true, title: 'Check release' };
    await owner.sdk.setCapabilities({ skills: requiredSkills, capacity: 32 });
    await other.sdk.setCapabilities({ skills: requiredSkills, capacity: 32 });
    await assert.rejects(other.sdk.recommend(criteria), { code: 'CROSS_GROUP' });
    await assert.rejects(owner.sdk.createTask(auto), { code: 'NO_ELIGIBLE_PEER' });
    await assert.rejects(async () => owner.sdk.createTask({ ...auto, assigneeId: small.id }), { code: 'INVALID_REQUEST' });
    await a.sdk.setCapabilities({ skills: ['ts'], capacity: 4 });
    await b.sdk.setCapabilities({ skills: requiredSkills, capacity: 0 });
    assert.deepEqual(await owner.sdk.recommend(criteria), []);
    const profile = await a.sdk.setCapabilities({ skills: [' TS ', 'review', 'ts'], capacity: 4 });
    assert.deepEqual(profile.skills, ['review', 'ts']);
    await b.sdk.setCapabilities({ skills: requiredSkills, capacity: 2 });
    assert.deepEqual((await owner.sdk.recommend({ ...criteria, limit: 1 })).map(p => p.id), [large.id]);
    const outside = await owner.sdk.createTask({ groupId: 'default', title: 'Parallel work', assigneeId: large.id });
    assert.deepEqual((await owner.sdk.recommend(criteria)).map(p => [p.id, p.activeTasks]), [[small.id, 0], [large.id, 1]]);
    const picked = await owner.sdk.createTask({ ...auto, clientRequestId: 'release' });
    assert.equal(picked.assigneeId, small.id);
    assert.deepEqual(picked.requiredSkills, ['review', 'ts']);
    assert.deepEqual((await control.listTasks({ taskId: picked.id })).tasks, [picked]);
    assert.equal((await owner.sdk.recommend(criteria))[0].id, large.id);
    assert.equal((await owner.sdk.createTask({ ...auto, clientRequestId: 'release' })).id, picked.id);
    const open = await owner.sdk.createTask({ ...criteria, title: 'Assign later' });
    const schedule = { action: 'schedule', taskId: open.id, version: open.version };
    await assert.rejects(a.sdk.updateTask(schedule), { code: 'TASK_FORBIDDEN' });
    const assigned = await owner.sdk.updateTask(schedule);
    assert.equal(assigned.assigneeId, large.id);
    assert.match((await eventually(() => events.find(m => m.text.includes(assigned.id)))).text, /Required skills: review, ts/);
    await assert.rejects(owner.sdk.updateTask(schedule), { code: 'TASK_VERSION_CONFLICT' });
    const working = await a.sdk.updateTask({ taskId: assigned.id, version: assigned.version, action: 'claim' });
    const failed = await a.sdk.updateTask({ taskId: assigned.id, version: working.version, action: 'fail', note: 'Unavailable' });
    a.close();
    await eventually(async () => (await control.listSessions({ online: false })).some(s => s.id === large.id));
    const retried = await owner.sdk.updateTask({ ...schedule, version: failed.version });
    assert.equal(retried.assigneeId, small.id);
    assert.deepEqual(await owner.sdk.recommend(criteria), []);
    const resumed = await connect(directory, 'codex', 'Large', []);
    sessions.push(resumed);
    const [available] = await owner.sdk.recommend(criteria);
    assert.deepEqual([available.id, available.capacity, available.activeTasks], [large.id, 4, 1]);
    await owner.sdk.updateTask({ taskId: outside.id, version: outside.version, action: 'cancel' });
    assert.equal((await resumed.sdk.sessionStatus()).activeTasks, 0);
  } finally {
    for (const session of sessions) session.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('two creators cannot reserve the same last slot and review holds it until acceptance', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const sessions = [];
  let server;
  try {
    server = await startDaemon(directory);
    const a = await connect(directory, 'omp', 'First', []);
    const b = await connect(directory, 'agy', 'Second', []);
    const worker = await connect(directory, 'codex', 'Only', []);
    sessions.push(a, b, worker);
    const profile = await worker.sdk.setCapabilities({ skills: ['build'] });
    const input = { groupId: 'default', title: 'Build', autoAssign: true, requiredSkills: ['build'] };
    const raced = await Promise.allSettled([a.sdk.createTask(input), b.sdk.createTask(input)]);
    const winner = raced.findIndex(r => r.status === 'fulfilled');
    assert.equal(raced[1 - winner].reason.code, 'NO_ELIGIBLE_PEER');
    const assigned = raced[winner].value;
    assert.equal(assigned.assigneeId, profile.id);
    assert.deepEqual((await worker.sdk.tasks()).tasks, [assigned]);
    const taskId = assigned.id;
    const claim = await worker.sdk.updateTask({ taskId, action: 'claim', version: assigned.version });
    const review = await worker.sdk.updateTask({ taskId, action: 'submit', result: 'Passed', version: claim.version });
    const waiting = sessions[1 - winner].sdk;
    await assert.rejects(waiting.createTask(input), { code: 'NO_ELIGIBLE_PEER' });
    await sessions[winner].sdk.updateTask({ taskId, action: 'accept', version: review.version });
    assert.equal((await waiting.createTask(input)).assigneeId, profile.id);
  } finally {
    for (const session of sessions) session.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('group tasks serialize competing claims and reserve acceptance for the creator', { timeout: 15000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const sessions = [];
  let server;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const events = [];
    const owner = await connect(directory, 'omp', 'Planner', events);
    const a = await connect(directory, 'agy', 'Worker A', []);
    const b = await connect(directory, 'codex', 'Worker B', []);
    const outsider = await connect(directory, 'omp', 'Other', []);
    sessions.push(owner, a, b, outsider);
    const [creator, first, second, other] = await Promise.all(sessions.map(s => s.sdk.sessionStatus()));
    const { group } = await control.createGroup({ name: 'Review', sessionIds: [creator.id, first.id, second.id] });
    const groupId = group.id;
    const input = { groupId, title: 'Review changes', description: 'Check the release notes', clientRequestId: 'release' };
    const task = await owner.sdk.createTask(input);
    assert.equal(task.state, 'open');
    assert.equal((await owner.sdk.createTask(input)).id, task.id);
    await assert.rejects(owner.sdk.createTask({ ...input, title: 'Different work' }), { code: 'OPERATION_CONFLICT' });
    await assert.rejects(owner.sdk.createTask({ groupId, title: 'Wrong group', assigneeId: other.id }), { code: 'PEER_NOT_FOUND' });
    await assert.rejects(outsider.sdk.tasks({ groupId }), { code: 'CROSS_GROUP' });
    assert.deepEqual((await outsider.sdk.tasks()).tasks, []);
    const claim = { taskId: task.id, action: 'claim', version: task.version, clientRequestId: 'claim' };
    await assert.rejects(outsider.sdk.updateTask(claim), { code: 'TASK_NOT_FOUND' });
    await assert.rejects(owner.sdk.updateTask(claim), { code: 'TASK_FORBIDDEN' });
    const attempts = await Promise.allSettled([a.sdk.updateTask(claim), b.sdk.updateTask(claim)]);
    const winner = attempts.findIndex(r => r.status === 'fulfilled');
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(attempts[1 - winner].reason.code, 'TASK_VERSION_CONFLICT');
    const worker = [a, b][winner].sdk;
    const current = attempts[winner].value;
    assert.equal(current.assigneeId, [first, second][winner].id);
    assert.deepEqual(await worker.updateTask(claim), current);
    const update = (sdk, action, task, data = {}) => sdk.updateTask({ action, taskId: task.id, version: task.version, ...data });
    const progress = await update(worker, 'progress', current, { progress: 60, note: 'Checked routing' });
    await assert.rejects(update(worker, 'progress', progress, { progress: 10 }), { code: 'INVALID_REQUEST' });
    await assert.rejects(update(owner.sdk, 'accept', progress), { code: 'INVALID_TASK_STATE' });
    const review = await update(worker, 'submit', progress, { result: 'Draft' });
    await assert.rejects(update(worker, 'accept', review), { code: 'TASK_FORBIDDEN' });
    const returned = await update(owner.sdk, 'return', review, { note: 'Include rollout' });
    assert.equal(returned.state, 'in_progress');
    const failed = await update(worker, 'fail', returned, { note: 'Missing rollout details' });
    const retry = await update(owner.sdk, 'retry', failed, { assigneeId: [second, first][winner].id });
    assert.deepEqual([retry.state, retry.progress, retry.result], ['assigned', 0, '']);
    await assert.rejects(update(worker, 'claim', retry), { code: 'TASK_FORBIDDEN' });
    const next = [b, a][winner].sdk;
    const active = await update(next, 'claim', retry);
    const revised = await update(next, 'submit', active, { result: 'Rollout verified' });
    const done = await update(owner.sdk, 'accept', revised);
    assert.equal(done.state, 'done');
    await assert.rejects(update(owner.sdk, 'cancel', done), { code: 'INVALID_TASK_STATE' });
    await eventually(() => events.find(m => m.text.includes('Rollout verified')));
    assert.equal(events.filter(m => m.text.includes('in_progress · v2')).length, 1);
    const another = await owner.sdk.createTask({ title: 'Check transfer', groupId, assigneeId: second.id });
    const page = await control.listTasks({ groupId, limit: 1 });
    assert.deepEqual(page.tasks, [another]);
    assert.deepEqual((await a.sdk.tasks({ groupId, before: page.nextBefore })).tasks, [done]);
    const { stdout } = await run(process.execPath, [cli, 'tasks', 'list', '--group', groupId, '--state', 'done', '--json'], { env: server.env });
    assert.deepEqual(JSON.parse(stdout).result.tasks, [done]);
    await control.removeGroupMembers({ groupId, sessionIds: [second.id] });
    const reopened = (await a.sdk.tasks({ taskId: another.id })).tasks[0];
    assert.deepEqual([reopened.state, reopened.assigneeId], ['open', null]);
    assert.deepEqual((await b.sdk.tasks({ taskId: another.id })).tasks, []);
    await control.removeGroupMembers({ groupId, sessionIds: [creator.id] });
    assert.equal((await a.sdk.tasks({ taskId: another.id })).tasks[0].state, 'cancelled');
    assert.deepEqual((await a.sdk.tasks({ state: 'done' })).tasks, [done]);
  } finally {
    for (const session of sessions) session.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('explicit task handoff transfers checkpoint context only to the new owner', { timeout: 15000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const sessions = [];
  let server;
  const joinWorker = async (name, notices = []) => {
    const session = await connect(directory, 'omp', name, notices);
    sessions.push(session);
    return { ...session, id: (await session.sdk.sessionStatus()).id };
  };
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const notices = [];
    const [creator, first, next, observer, outsider] = await Promise.all([
      joinWorker('Creator'), joinWorker('Original worker'), joinWorker('Successor', notices),
      joinWorker('Observer'), joinWorker('Outsider'),
    ]);
    const { group } = await control.createGroup({ name: 'Handoff', sessionIds: [creator.id, first.id, next.id, observer.id] });
    const task = await creator.sdk.createTask({ groupId: group.id, title: 'Inspect routing', assigneeId: first.id });
    const update = (session, current, action, fields = {}) => session.sdk.updateTask({
      taskId: task.id, version: current.version, action, ...fields,
    });
    const active = await update(first, task, 'claim');
    const evidenceSummary = 'Private summary of the last routing trace';
    const transfer = { assigneeId: next.id, evidenceSummary, clientRequestId: 'handoff-1' };
    await assert.rejects(update(first, active, 'handoff', transfer), { code: 'INVALID_TASK_STATE' });
    const checkpoint = 'Routing inspected, retry the pending request';
    const progress = await update(first, active, 'progress', { progress: 40, checkpoint });
    await assert.rejects(update(observer, progress, 'handoff', transfer), { code: 'TASK_FORBIDDEN' });
    await assert.rejects(update(creator, progress, 'handoff', transfer), { code: 'TASK_FORBIDDEN' });
    await assert.rejects(update(first, progress, 'handoff', { ...transfer, assigneeId: outsider.id }), { code: 'PEER_NOT_FOUND' });
    await assert.rejects(update(first, active, 'handoff', transfer), { code: 'TASK_VERSION_CONFLICT' });
    const assigned = await update(first, progress, 'handoff', transfer);
    assert.deepEqual(await update(first, progress, 'handoff', transfer), assigned);
    assert.deepEqual([assigned.id, assigned.state, assigned.assigneeId, assigned.progress], [task.id, 'assigned', next.id, 40]);
    assert.equal(assigned.handoff.fromSessionId, first.id);
    assert.equal(assigned.handoff.sourceVersion, progress.version);
    assert.equal(assigned.handoff.context, undefined);
    const read = async session => (await session.sdk.tasks({ taskId: task.id })).tasks[0];
    assert.deepEqual((await read(next)).handoff.context, { checkpoint, evidenceSummary });
    for (const session of [first, observer, creator]) assert.equal((await read(session)).handoff.context, undefined);
    assert.equal(await read(outsider), undefined);
    assert.equal((await control.listTasks({ taskId: task.id })).tasks[0].handoff.context, undefined);
    const notice = await eventually(() => notices.find(message => message.text.includes('was handed off to you')));
    assert.equal(notice.text.includes(evidenceSummary), false);
    assert.equal(notice.text.includes(checkpoint), false);
    await assert.rejects(update(first, progress, 'submit', { result: 'Stale result' }), { code: 'TASK_VERSION_CONFLICT' });
    await assert.rejects(update(first, assigned, 'claim'), { code: 'TASK_FORBIDDEN' });
    const claimed = await update(next, assigned, 'claim');
    next.close();
    await eventually(async () => (await control.listSessions({ online: false })).some(session => session.id === next.id));
    const resumed = await update(creator, claimed, 'handoff', { assigneeId: observer.id, evidenceSummary: 'Successor disconnected' });
    assert.equal(resumed.handoff.fromSessionId, next.id);
    assert.equal(resumed.handoff.requestedBy, creator.id);
    assert.equal((await read(observer)).handoff.context.evidenceSummary, 'Successor disconnected');
    const continuing = await update(observer, resumed, 'claim');
    assert.equal(continuing.progress, 40);
    const submitted = await update(observer, continuing, 'submit', { result: 'Routing verified' });
    assert.equal((await update(creator, submitted, 'accept')).state, 'done');
    const db = new DatabaseSync(join(directory, 'intercom.sqlite'));
    try {
      const lineage = db.prepare('SELECT source_version, from_id, to_id FROM task_handoffs WHERE task_id = ? ORDER BY source_version').all(task.id);
      assert.deepEqual(lineage.map(row => [row.source_version, row.from_id, row.to_id]), [
        [progress.version, first.id, next.id], [claimed.version, next.id, observer.id],
      ]);
    } finally { db.close(); }

    await observer.sdk.setCapabilities({ skills: ['route', 'review'] });
    const flow = await creator.sdk.createWorkflow({ groupId: group.id, goal: 'Review the routing fix', steps: [
      { key: 'fix', title: 'Fix routing', requiredSkills: ['route'], review: { requiredSkills: ['review'] } },
    ] });
    const readStep = async () => (await creator.sdk.workflows({ workflowId: flow.id })).workflows[0].steps[0];
    const step = await eventually(async () => {
      const current = await readStep();
      return current.state === 'assigned' ? current : null;
    });
    assert.equal(step.assigneeId, observer.id);
    const updateStep = (session, version, action, fields = {}) => session.sdk.updateTask({ taskId: step.taskId, version, action, ...fields });
    const working = await updateStep(observer, step.taskVersion, 'claim');
    const checked = await updateStep(observer, working.version, 'progress', { progress: 25, checkpoint });
    const stepHandoff = { assigneeId: first.id, evidenceSummary };
    await assert.rejects(updateStep(observer, checked.version, 'handoff', stepHandoff), { code: 'NO_ELIGIBLE_PEER' });
    await first.sdk.setCapabilities({ skills: ['route'] });
    const replacement = await updateStep(observer, checked.version, 'handoff', stepHandoff);
    const nextStep = await readStep();
    assert.deepEqual([nextStep.taskId, nextStep.attempt, nextStep.deadlineAt, nextStep.assigneeId],
      [step.taskId, step.attempt, step.deadlineAt, first.id]);
    const executing = await updateStep(first, replacement.version, 'claim');
    await updateStep(first, executing.version, 'submit', { result: 'Fixed routing' });
    await control.addGroupMembers({ groupId: group.id, sessionIds: [outsider.id] });
    await outsider.sdk.setCapabilities({ skills: ['review'] });
    const review = await eventually(async () => {
      const current = await readStep();
      return current.reviewerId ? current : null;
    });
    assert.equal(review.reviewerId, outsider.id);
    await updateStep(outsider, review.taskVersion, 'accept');
  } finally {
    for (const session of sessions) session.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('offline delivery persists across restart, expires on removal, and advances only after a receipt', { timeout: 15000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server;
  const sessions = [];
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const sender = await connect(directory, 'omp', 'Author', []);
    const recipient = await connect(directory, 'codex', 'Reader', []);
    sessions.push(sender, recipient);
    const [owner, peer] = await Promise.all(sessions.map(s => s.sdk.sessionStatus()));
    const { group } = await control.createGroup({ name: 'Short lived', sessionIds: [owner.id, peer.id] });
    const to = peer.id;
    recipient.close();
    await eventually(async () => (await control.listSessions({ online: false })).some(s => s.id === to));
    assert.deepEqual(await sender.sdk.listPeers(), []);
    const offline = await sender.sdk.listPeers(undefined, { includeOffline: true });
    assert.deepEqual(offline.map(p => [p.id, p.online]), [[to, false]]);
    const groupId = 'default';
    await assert.rejects(sender.sdk.send({ groupId, to, text: 'Immediate' }), { code: 'PEER_OFFLINE' });
    await assert.rejects(sender.sdk.ask({ groupId, to, text: 'Immediate' }), { code: 'PEER_OFFLINE' });
    const input = { to, groupId, text: 'First', queueIfOffline: true, clientRequestId: 'first' };
    const first = await sender.sdk.send(input);
    assert.equal(first.deliveries[0].state, 'deferred');
    assert.equal((await sender.sdk.send(input)).message.id, first.message.id);
    const expired = await sender.sdk.send({ to, groupId: group.id, queueIfOffline: true, text: 'Cancelled' });
    const membership = { groupId: group.id, sessionIds: [to] };
    await control.removeGroupMembers(membership);
    await control.addGroupMembers(membership);
    assert.equal((await control.getMessage({ messageId: expired.message.id })).deliveries[0].state, 'expired');
    const second = await sender.sdk.send({ to, groupId, text: 'Second', queueIfOffline: true });
    const task = await sender.sdk.createTask({ groupId, title: 'Verify reconnect', assigneeId: to, clientRequestId: 'verify' });
    sender.close();
    await server.close();
    server = await startDaemon(directory);
    const restarted = createLocalControlSdk(directory);
    const state = async record => (await restarted.getMessage({ messageId: record.message.id })).deliveries[0].state;
    const attempted = [];
    const interrupted = await openLocalSession({ adapterKind: 'codex', hostInstanceId: 'test', nativeSessionId: 'Reader' },
      async event => { attempted.push(event.message.id); }, { directory });
    sessions.push(interrupted);
    await eventually(() => attempted.length);
    assert.deepEqual(attempted, [first.message.id]);
    assert.equal(await state(second), 'deferred');
    interrupted.close();
    await eventually(async () => (await state(first)) === 'delivery_unknown');
    const incoming = [];
    const resumed = await connect(directory, 'codex', 'Reader', incoming);
    sessions.push(resumed);
    await eventually(() => incoming.some(m => m.text.includes(task.id)));
    assert.deepEqual(incoming.map(m => m.text), ['Second', `Task ${task.id} · assigned · v1\nVerify reconnect`]);
    assert.equal(await state(second), 'host_accepted');
    assert.deepEqual((await resumed.sdk.tasks()).tasks, [task]);
    const inbox = await resumed.sdk.inbox();
    assert.deepEqual(inbox.messages.map(m => m.id), [incoming[1].id, second.message.id, first.message.id]);
    assert.deepEqual(await resumed.sdk.markRead({ messageIds: [first.message.id, first.message.id, expired.message.id] }), { marked: 1 });
    assert.equal(await state(first), 'delivery_unknown');
    resumed.close();
    await server.close();
    server = await startDaemon(directory);
    const again = await connect(directory, 'codex', 'Reader', incoming);
    sessions.push(again);
    assert.deepEqual((await again.sdk.inbox()).messages.map(m => m.id), [incoming[1].id, second.message.id]);
    const read = (await again.sdk.inbox({ unreadOnly: false })).messages.at(-1);
    assert.equal(read.id, first.message.id);
    assert.ok(read.readAt > 0);
    assert.equal((await createLocalControlSdk(directory).getMessage({ messageId: read.id })).deliveries[0].readAt, read.readAt);
  } finally {
    for (const session of sessions) session.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('routing, receipts, active asks, group moves and membership survive reconnect', { timeout: 20000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server;
  const sessions = [];
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const inbox = [];
    const omp = await connect(directory, 'omp', 'omp-test', []);
    sessions.push(omp);
    const agy = await connect(directory, 'agy', 'agy-test', inbox);
    sessions.push(agy);
    const other = await connect(directory, 'omp', 'other', []);
    sessions.push(other);
    const first = await omp.sdk.sessionStatus();
    const second = await agy.sdk.sessionStatus();
    const third = await other.sdk.sessionStatus();
    assert.equal(second.groupId, 'default');
    assert.equal((await omp.sdk.listPeers()).length, 2);

    const controller = new AbortController();
    const stream = control.events(undefined, controller.signal)[Symbol.asyncIterator]();
    try {
      const initial = (await stream.next()).value;
      assert.equal(initial.reset, true);
      const request = omp.sdk.ask({ to: second.id, text: 'confirm membership', timeoutMs: 5000 });
      const incoming = await eventually(() => inbox.find(message => message.kind === 'ask'));
      const destination = await control.createGroup({ name: 'pair', sessionIds: [] });
      await assert.rejects(control.moveGroup({ groupId: destination.group.id, sessionIds: [first.id, second.id] }), { code: 'ACTIVE_ASK' });
      assert.equal((await control.getMessage({ messageId: incoming.id })).deliveries[0].state, 'host_accepted');
      assert.deepEqual((await control.listMessages({ view: 'waiting' })).records.map(r => r.message.id), [incoming.id]);
      assert.deepEqual((await other.sdk.history({ query: incoming.id })).messages, []);
      await agy.sdk.reply({ replyTo: incoming.id, text: 'confirmed' });
      assert.equal((await request).reply.text, 'confirmed');
      assert.deepEqual((await control.listMessages({ view: 'waiting' })).records, []);
      assert.equal((await control.getMessage({ messageId: incoming.id })).related.text, 'confirmed');

      const { stdout } = await run(process.execPath, [cli, 'daemon', 'status', '--json'], { env: server.env });
      assert.match(stdout, /onlineSessions/);
      const { group } = await control.moveGroup({ groupId: destination.group.id, sessionIds: [first.id, second.id] });
      const updated = await stream.next();
      assert.ok(updated.value.cursor > initial.cursor);
      assert.deepEqual((await omp.sdk.listPeers()).map(peer => peer.id), [second.id]);
      await assert.rejects(other.sdk.send({ to: second.id, text: 'blocked' }), { code: 'CROSS_GROUP' });
      const broadcast = await thirdPeerBroadcast(other, third.id);
      assert.equal(broadcast.deliveries.length, 0);

      const outgoing = { to: second.id, text: 'same transaction', clientRequestId: 'same-key' };
      const sent = await omp.sdk.send(outgoing);
      assert.equal((await omp.sdk.send(outgoing)).message.id, sent.message.id);
      await assert.rejects(omp.sdk.send({ ...outgoing, text: 'changed' }), { code: 'OPERATION_CONFLICT' });
      await eventually(() => inbox.find(message => message.id === sent.message.id));

      await server.close();
      server = await startDaemon(directory);
      await eventually(async () => (await createLocalControlSdk(directory).status()).onlineSessions === 3);
      assert.equal((await agy.sdk.sessionStatus()).id, second.id);
      assert.equal((await agy.sdk.sessionStatus()).groupId, group.id);
      assert.equal((await createLocalControlSdk(directory).getMessage({ messageId: sent.message.id })).deliveries[0].state, 'host_accepted');
      await assert.rejects(other.sdk.send({ to: first.id, text: 'still blocked' }), { code: 'CROSS_GROUP' });
    } finally {
      controller.abort();
      await stream.return();
    }
  } finally {
    for (const session of sessions) session.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('coordination membership preserves business groups and restricts message routes', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server;
  const connections = [];
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const inbox = [];
    for (const name of ['leader-a', 'member-a', 'leader-b', 'member-b']) {
      connections.push(await connect(directory, 'omp', name, inbox));
    }
    const [a, memberA, b, memberB] = connections.map(connection => connection.sdk);
    const [aId, memberAId, bId, memberBId] = (await Promise.all(connections.map(c => c.sdk.sessionStatus()))).map(s => s.id);
    const { group: groupA } = await control.createGroup({ name: 'Business A', sessionIds: [] });
    const { group: groupB } = await control.createGroup({ name: 'Business B', sessionIds: [] });
    await control.moveGroup({ groupId: groupA.id, sessionIds: [aId, memberAId] });
    await control.moveGroup({ groupId: groupB.id, sessionIds: [bId, memberBId] });
    const { group: coordination } = await control.createGroup({ name: 'Coordination', sessionIds: [aId, bId] });

    assert.deepEqual(new Set((await a.myGroups()).map(group => group.id)), new Set([groupA.id, coordination.id]));
    const visible = await a.listPeers();
    assert.deepEqual(visible.map(peer => [peer.id, peer.groupIds]), [[bId, [coordination.id]], [memberAId, [groupA.id]]]);
    assert.deepEqual((await memberA.listPeers()).map(peer => [peer.id, peer.groupIds]), [[aId, [groupA.id]]]);
    await assert.rejects(memberA.send({ to: bId, text: 'No transitive visibility' }), { code: 'CROSS_GROUP' });
    await assert.rejects(a.send({ to: bId, groupId: groupA.id, text: 'Wrong group' }), { code: 'CROSS_GROUP' });
    await assert.rejects(a.broadcast({ text: 'Missing group' }), { code: 'GROUP_REQUIRED' });
    const broadcast = await a.broadcast({ groupId: groupA.id, text: 'Only business A' });
    assert.deepEqual(broadcast.deliveries.map(delivery => delivery.toSessionId), [memberAId]);

    const request = a.ask({ to: bId, text: 'Coordinate', timeoutMs: 3000 });
    void request.catch(() => {});
    const incoming = await eventually(() => inbox.find(message => message.text === 'Coordinate'));
    assert.equal(incoming.groupIdAtAccept, coordination.id);
    await control.removeGroupMembers({ groupId: groupA.id, sessionIds: [aId] });
    await assert.rejects(control.removeGroupMembers({ groupId: coordination.id, sessionIds: [aId] }), { code: 'ACTIVE_ASK' });
    await b.reply({ replyTo: incoming.id, text: 'Coordinated' });
    assert.equal((await request).reply.groupIdAtAccept, coordination.id);

    const { stdout } = await run(process.execPath, [cli, 'group', 'add', groupA.id, aId, '--json'], { env: server.env });
    assert.deepEqual(new Set(JSON.parse(stdout).result.sessions[0].groupIds), new Set([groupA.id, coordination.id]));
    assert.deepEqual((await memberB.listPeers()).map(peer => peer.id), [bId]);
    await control.addGroupMembers({ groupId: groupA.id, sessionIds: [bId] });
    assert.equal((await a.listPeers()).filter(peer => peer.id === bId).length, 1);
    await assert.rejects(a.send({ to: bId, text: 'Choose common group' }), { code: 'GROUP_REQUIRED' });
    await a.send({ to: bId, groupId: coordination.id, text: 'Scoped direct' });
    await server.close();
    server = undefined;
    server = await startDaemon(directory);
    await eventually(async () => (await createLocalControlSdk(directory).status()).onlineSessions === 4);
    assert.deepEqual(new Set((await a.sessionStatus()).groupIds), new Set([groupA.id, coordination.id]));
    assert.equal((await a.sessionStatus()).id, aId);
  } finally {
    for (const connection of connections) connection.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('history catches up offline members without exposing other exchanges or pre-join broadcasts', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const connections = [];
  let server;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const sender = await connect(directory, 'omp', 'Planner', []);
    connections.push(sender);
    const reader = await connect(directory, 'agy', 'Reviewer', []);
    connections.push(reader);
    const other = await connect(directory, 'codex', 'Writer', []);
    connections.push(other);
    const [owner, member, writer] = await Promise.all(connections.map(c => c.sdk.sessionStatus()));
    const { group } = await control.createGroup({ name: 'Design', sessionIds: [owner.id] });
    const groupId = group.id;
    const broadcast = text => sender.sdk.broadcast({ groupId, text });
    await broadcast('Before membership');
    const membership = { groupId, sessionIds: [member.id] };
    await control.addGroupMembers(membership);
    const direct = await sender.sdk.send({ groupId, to: member.id, text: 'First draft' });
    const initial = await reader.sdk.history({ groupId });
    assert.deepEqual(initial.messages.map(m => [m.id, m.toSessionId]), [[direct.message.id, member.id]]);
    reader.close();
    await eventually(async () => (await control.listSessions({ online: false })).some(s => s.id === member.id));
    const missed = await broadcast('设计 100%_done');
    assert.deepEqual(missed.deliveries, []);
    await control.addGroupMembers({ groupId, sessionIds: [writer.id] });
    await sender.sdk.send({ groupId, to: writer.id, text: 'Private draft' });
    const latest = await broadcast('Final draft');
    const received = [];
    const resumed = await connect(directory, 'agy', 'Reviewer', received);
    connections.push(resumed);
    const { sdk } = resumed;
    const page = await sdk.history({ groupId, after: initial.cursor, limit: 1 });
    assert.deepEqual(page.messages.map(m => [m.id, m.toSessionId]), [[missed.message.id, null]]);
    assert.equal(page.hasMore, true);
    const rest = await sdk.history({ groupId, after: page.cursor });
    assert.deepEqual(rest.messages.map(m => m.id), [latest.message.id]);
    assert.equal(rest.hasMore, false);
    assert.deepEqual(await sdk.history({ after: rest.cursor }), { messages: [], cursor: rest.cursor, nextBefore: null, hasMore: false });
    const newest = await sdk.history({ query: 'PLANNER', limit: 2 });
    assert.deepEqual(newest.messages.map(m => m.id), [latest.message.id, missed.message.id]);
    assert.deepEqual((await sdk.history({ before: newest.nextBefore })).messages.map(m => m.id), [direct.message.id]);
    assert.deepEqual((await sdk.history({ query: '设计 100%_' })).messages.map(m => m.id), [missed.message.id]);
    assert.deepEqual((await sdk.history({ query: 'Private' })).messages, []);
    assert.deepEqual((await other.sdk.history({ query: '设计' })).messages, []);
    assert.deepEqual(received, []);
    assert.deepEqual((await control.getMessage({ messageId: missed.message.id })).deliveries, []);
    const unread = await sdk.inbox({ groupId, limit: 2 });
    assert.deepEqual(unread.messages.map(m => m.id), [latest.message.id, missed.message.id]);
    assert.deepEqual((await sdk.inbox({ groupId, before: unread.nextBefore })).messages.map(m => m.id), [direct.message.id]);
    assert.deepEqual(await sender.sdk.markRead({ messageIds: [direct.message.id] }), { marked: 0 });
    assert.deepEqual(await other.sdk.markRead({ messageIds: [direct.message.id, missed.message.id] }), { marked: 0 });
    assert.deepEqual(await sdk.markRead({ messageIds: [missed.message.id, latest.message.id] }), { marked: 2 });
    assert.deepEqual(await sdk.markRead({ messageIds: [missed.message.id] }), { marked: 0 });
    assert.deepEqual((await sdk.inbox()).messages.map(m => m.id), [direct.message.id]);
    assert.equal((await other.sdk.inbox()).messages[0].id, latest.message.id);
    assert.deepEqual((await control.getMessage({ messageId: missed.message.id })).deliveries, []);
    await assert.rejects(async () => sdk.history({ before: 2, after: 0 }), { code: 'INVALID_REQUEST' });
    const results = await control.listMessages({ groupId, query: 'draft', limit: 2 });
    assert.deepEqual(results.records.map(r => r.deliveries.map(d => d.toSessionId)), [[writer.id], [writer.id]]);
    const previous = await control.listMessages({ groupId, query: 'draft', before: results.nextBefore });
    assert.deepEqual(previous.records.map(r => r.message.id), [direct.message.id]);
    await control.removeGroupMembers(membership);
    await assert.rejects(sdk.history({ groupId }), { code: 'CROSS_GROUP' });
    await assert.rejects(sdk.inbox({ groupId }), { code: 'CROSS_GROUP' });
    assert.deepEqual(await sdk.markRead({ messageIds: [direct.message.id] }), { marked: 0 });
    assert.deepEqual((await sdk.history()).messages, []);
    await broadcast('During absence');
    await control.addGroupMembers(membership);
    const current = await broadcast('After rejoining');
    assert.deepEqual((await sdk.history({ groupId })).messages.map(m => m.id), [current.message.id, direct.message.id]);
  } finally {
    for (const connection of connections) connection.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('pending asks larger than a frame stay answerable across byte-limited history pages', { timeout: 15000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const inbox = [];
  const requests = [];
  let server, sender, peer;
  try {
    server = await startDaemon(directory);
    sender = await connect(directory, 'omp', 'Sender', []);
    peer = await connect(directory, 'agy', 'Receiver', inbox);
    const { id: to } = await peer.sdk.sessionStatus();
    for (let i = 0; i < 6; i++) {
      const request = sender.sdk.ask({ to, text: `${i}${'界'.repeat(65535)}`, timeoutMs: 10000 });
      void request.catch(() => {});
      requests.push(request);
      await eventually(() => inbox[i]);
    }
    await assert.rejects(peer.sdk.pending(), { code: 'RESPONSE_TOO_LARGE' });
    assert.deepEqual((await sender.sdk.history({ pendingOnly: true })).messages, []);
    const first = await peer.sdk.history({ pendingOnly: true, after: 0 });
    assert.equal(first.hasMore, true);
    const last = await peer.sdk.history({ pendingOnly: true, after: first.cursor });
    assert.equal(last.hasMore, false);
    const ids = [...first.messages, ...last.messages].map(m => m.id);
    assert.deepEqual(ids, inbox.map(m => m.id));
    for (const replyTo of ids) await peer.sdk.reply({ replyTo, text: replyTo });
    assert.deepEqual((await Promise.all(requests)).map(result => result.reply.text), ids);
    assert.deepEqual(await peer.sdk.pending(), []);
  } finally {
    peer?.close();
    sender?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a stalled delivery before daemon restart cannot block the new connection', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const stalled = Promise.withResolvers();
  const started = Promise.withResolvers();
  let server, sender, peer;
  try {
    server = await startDaemon(directory);
    sender = await connect(directory, 'omp', 'Sender', []);
    peer = await openLocalSession({ adapterKind: 'agy', hostInstanceId: 'test', nativeSessionId: 'stalled' }, async (event, sdk) => {
      if (event.message.text === 'First') {
        started.resolve();
        return stalled.promise;
      }
      await sdk.receipt({ deliveryId: event.delivery.id, state: 'host_accepted', source: 'agy' });
    }, { directory });
    const { id: to } = await peer.sdk.sessionStatus();
    await sender.sdk.send({ to, text: 'First' });
    await started.promise;
    await server.close();
    server = undefined;
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    await eventually(async () => (await control.status()).onlineSessions === 2);
    const { message } = await sender.sdk.send({ to, text: 'Second' });
    await eventually(async () => (await control.getMessage({ messageId: message.id })).deliveries[0].state === 'host_accepted');
    assert.deepEqual((await peer.sdk.history()).messages.map(m => m.text), ['Second', 'First']);
  } finally {
    stalled.resolve();
    peer?.close();
    sender?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an external service can reply and notify prior callers across group changes and reconnect', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const identity = { adapterKind: 'service', hostInstanceId: 'external', nativeSessionId: 'notifier', name: 'notifier' };
  const connections = [];
  const requests = [];
  let server;
  async function receive({ message, delivery }, sdk) {
    const receipt = { deliveryId: delivery.id, source: 'service' };
    if (message.text === 'Rejected command') {
      await sdk.receipt({ ...receipt, state: 'rejected', detail: 'Command rejected by service' });
      return;
    }
    await sdk.receipt({ ...receipt, state: 'host_accepted' });
    requests.push(message);
  }
  try {
    server = await startDaemon(directory);
    let control = createLocalControlSdk(directory);
    await assert.rejects(openLocalSession(identity, receive, { directory }), { code: 'SERVICE_UNAUTHORIZED' });
    const inbox = [];
    const subscriber = await connect(directory, 'omp', 'subscriber', inbox);
    connections.push(subscriber);
    const unrelated = await connect(directory, 'agy', 'unrelated', []);
    connections.push(unrelated);
    const service = await openLocalSession(identity, receive, { directory, serviceToken: readServiceToken(directory) });
    connections.push(service);
    const subscriberId = (await subscriber.sdk.sessionStatus()).id;
    const otherId = (await unrelated.sdk.sessionStatus()).id;
    const serviceId = (await service.sdk.sessionStatus()).id;
    assert.deepEqual(new Set((await service.sdk.listPeers()).map(peer => peer.id)), new Set([subscriberId, otherId]));
    await assert.rejects(service.sdk.setCapabilities({ skills: ['service'] }), { code: 'CROSS_GROUP' });
    await assert.rejects(service.sdk.recommend({ groupId: 'system' }), { code: 'CROSS_GROUP' });
    const system = (await control.listGroups()).find(group => group.id === 'system');
    assert.equal(system.members.length, 3);
    await assert.rejects(control.addGroupMembers({ groupId: system.id, sessionIds: [subscriberId] }), { code: 'SYSTEM_GROUP_READ_ONLY' });
    await assert.rejects(service.sdk.send({ to: otherId, text: 'No prior contact' }), { code: 'CROSS_GROUP' });
    await assert.rejects(subscriber.sdk.broadcast({ groupId: system.id, text: 'No global broadcast' }), { code: 'CROSS_GROUP' });

    const request = subscriber.sdk.ask({ to: 'notifier', text: 'Start notifications', timeoutMs: 3000 });
    void request.catch(() => {});
    const command = await eventually(() => requests.find(message => message.kind === 'ask'));
    assert.equal(command.fromSessionId, subscriberId);
    const { group } = await control.createGroup({ name: 'New work', sessionIds: [] });
    await control.moveGroup({ groupId: group.id, sessionIds: [subscriberId] });
    await service.sdk.reply({ replyTo: command.id, text: 'Notifications started' });
    assert.equal((await request).reply.text, 'Notifications started');
    await assert.rejects(subscriber.sdk.ask({ to: serviceId, text: 'Rejected command', timeoutMs: 3000 }), { code: 'HOST_REJECTED' });

    await server.close();
    server = undefined;
    server = await startDaemon(directory);
    control = createLocalControlSdk(directory);
    await eventually(async () => (await control.status()).onlineSessions === 3);
    assert.equal((await service.sdk.sessionStatus()).id, serviceId);
    const { message: notification } = await service.sdk.send({ to: subscriberId, text: 'Background notification' });
    const received = await eventually(() => inbox.find(message => message.id === notification.id));
    assert.equal(received.groupIdAtAccept, system.id);
    const systemHistory = { groupId: system.id, query: notification.id };
    assert.deepEqual((await subscriber.sdk.history(systemHistory)).messages.map(m => m.id), [notification.id]);
    assert.deepEqual((await service.sdk.history(systemHistory)).messages.map(m => m.toSessionId), [subscriberId]);
    assert.deepEqual((await unrelated.sdk.history({ groupId: system.id })).messages, []);
    subscriber.close();
    await eventually(async () => (await control.listSessions({ online: false })).some(session => session.id === subscriberId));
    await assert.rejects(service.sdk.send({ to: subscriberId, text: 'Subscriber offline' }), { code: 'PEER_OFFLINE' });
  } finally {
    for (const connection of connections) connection.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('startup archives stale offline sessions and preserves history and resume identity', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server;
  const connections = [];
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const old = await connect(directory, 'agy', 'stale-peer', []);
    const recent = await connect(directory, 'omp', 'recent-peer', []);
    connections.push(old, recent);
    const [stale, current] = await Promise.all(connections.map(connection => connection.sdk.sessionStatus()));
    const { group } = await control.createGroup({ name: 'retention', sessionIds: [stale.id, current.id] });
    await control.moveGroup({ groupId: group.id, sessionIds: [stale.id, current.id] });
    const sent = await recent.sdk.send({ to: stale.id, text: 'Keep this history' });
    await old.sdk.rename({ name: 'saved-alias' });
    old.close();
    await eventually(async () => (await control.listSessions({ online: false })).length === 1);
    await recent.sdk.broadcast({ groupId: group.id, text: 'Unverifiable legacy audience' });
    recent.close();
    await server.close();
    server = undefined;

    const db = new DatabaseSync(join(directory, 'intercom.sqlite'));
    try {
      db.exec('DROP TABLE worker_jobs; DROP TABLE workflow_templates');
      db.exec('DROP TABLE group_memories; DROP TABLE workflow_attempts');
      db.exec('DROP TABLE workflow_steps; DROP TABLE workflows');
      db.exec('DROP TABLE task_handoffs; DROP TABLE task_artifacts');
      db.exec(`DROP INDEX messages_thread; DROP INDEX messages_task;
        ALTER TABLE messages DROP COLUMN task_id; ALTER TABLE messages DROP COLUMN thread_id;
        ALTER TABLE sessions DROP COLUMN skills; ALTER TABLE sessions DROP COLUMN capacity`);
      db.exec('DROP TABLE tasks; DROP TABLE message_reads');
      db.exec(`DROP TABLE group_members; DROP INDEX messages_sender_group; DROP INDEX messages_waiting; DELETE FROM groups WHERE id = 'system';
        DROP INDEX sessions_offline; ALTER TABLE sessions DROP COLUMN archived; ALTER TABLE sessions DROP COLUMN offline_since; PRAGMA user_version = 1`);
      db.prepare(`UPDATE events SET timestamp = ? WHERE type = 'session' AND json_extract(payload, '$.sessionId') = ?
        AND json_extract(payload, '$.state') = 'offline'`).run(Date.now() - 25 * 60 * 60 * 1000, stale.id);
    } finally { db.close(); }

    server = await startDaemon(directory);
    const restarted = createLocalControlSdk(directory);
    assert.deepEqual((await restarted.listSessions({ online: false })).map(session => session.id), [current.id]);
    assert.deepEqual((await restarted.listGroups()).find(item => item.id === group.id).members.map(session => session.id), [current.id]);
    assert.equal((await restarted.getMessage({ messageId: sent.message.id })).deliveries[0].toSessionId, stale.id);
    assert.ok((await restarted.readEvents({ after: 0 })).events.some(event => event.sessionId === stale.id && event.state === 'archived'));

    const resumed = await openLocalSession({ adapterKind: 'agy', hostInstanceId: 'test', nativeSessionId: 'stale-peer' },
      async () => {}, { directory });
    connections.push(resumed);
    const presence = await resumed.sdk.sessionStatus();
    assert.equal(presence.id, stale.id);
    assert.equal(presence.name, 'saved-alias');
    assert.equal(presence.groupId, group.id);
    assert.deepEqual(presence.groupIds, [group.id]);
    assert.deepEqual(presence.skills, []);
    assert.equal(presence.capacity, 0);
    assert.deepEqual((await resumed.sdk.history()).messages.map(m => m.id), [sent.message.id]);
    assert.deepEqual((await restarted.listSessions({ online: true })).map(session => session.id), [stale.id]);
  } finally {
    for (const connection of connections) connection.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Hermes binds tools to one session and keeps host admission separate from tool responses', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const bridge = fileURLToPath(new URL('../dist/packages/adapters/hermes/bridge.js', import.meta.url));
  let server, peer, child;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const inbox = [];
    peer = await connect(directory, 'omp', 'writer', inbox);
    const writer = await peer.sdk.sessionStatus();
    child = spawn(process.execPath, [bridge, 'profile', 'conversation', directory], { env: server.env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value);
    const write = frame => child.stdin.write(`${JSON.stringify(frame)}\n`);
    write({ id: 'status', name: 'intercom_status', args: { sessionId: writer.id } });
    const { result: hermes } = await read();
    assert.equal(hermes.adapterKind, 'hermes');
    assert.equal(hermes.nativeSessionId, 'conversation');
    assert.notEqual(hermes.id, writer.id);
    write({ id: 'admin', name: 'createGroup', args: { name: 'forbidden' } });
    assert.equal((await read()).error.code, 'INVALID_REQUEST');
    write({ id: 'question', name: 'intercom_ask', args: { to: writer.id, text: 'Ready?', timeoutMs: 5000 } });
    const question = await eventually(() => inbox[0]);
    const note = await peer.sdk.send({ to: hermes.id, text: 'While waiting' });
    const incoming = await read();
    assert.ok(incoming.text.includes(`Message ID: ${note.message.id}`));
    assert.equal(incoming.deliveryId, note.deliveries[0].id);
    const delivery = async record => (await control.getMessage({ messageId: record.message.id })).deliveries[0];
    assert.equal((await delivery(note)).state, 'adapter_received');
    write({ deliveryId: incoming.deliveryId, state: 'rejected' });
    await eventually(async () => (await delivery(note)).state === 'rejected');
    await peer.sdk.reply({ replyTo: question.id, text: 'Yes' });
    const answer = await read();
    assert.equal(answer.id, 'question');
    assert.equal(answer.result.reply.text, 'Yes');
    const next = await peer.sdk.send({ to: hermes.id, text: 'Accepted' });
    write({ deliveryId: (await read()).deliveryId, state: 'host_accepted' });
    await eventually(async () => (await delivery(next)).state === 'host_accepted');
    assert.equal((await delivery(next)).source, 'hermes');
    const exit = once(child, 'exit');
    child.stdin.end();
    assert.equal((await exit)[0], 0);
    await eventually(async () => !(await peer.sdk.listPeers()).some(p => p.id === hermes.id));
  } finally {
    child?.kill();
    peer?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('OMP acknowledges native admission before the turn finishes and shows late reply correlation', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  const oldDirectory = process.env.INTERCOM_RUNTIME_DIR;
  process.env.INTERCOM_RUNTIME_DIR = directory;
  const handlers = new Map();
  const commands = new Map();
  const prompts = [];
  let input;
  let belowEditor;
  const tools = new Map();
  const submitted = [];
  const ctx = {
    agent: { kind: 'main' }, hasUI: true, cwd: directory, sessionManager: { getSessionId: () => 'native-omp' },
    ui: {
      setStatus() {}, notify() {},
      setWidget(_key, lines, options) {
        if (!lines || options?.placement === 'belowEditor') belowEditor = lines?.join('\n');
      },
      async input(title, placeholder) { prompts.push({ title, placeholder }); return input; },
    },
  };
  intercomExtension({
    on: (event, handler) => handlers.set(event, handler),
    registerTool: tool => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
    sendUserMessage(text) {
      const result = Promise.withResolvers();
      submitted.push({ text, ...result });
      return result.promise;
    },
  });
  let server;
  let peer;
  try {
    server = await startDaemon(directory);
    const control = createLocalControlSdk(directory);
    const inbox = [];
    peer = await connect(directory, 'agy', 'late-reply-peer', inbox);
    handlers.get('session_start')({}, ctx);
    handlers.get('session_start')({}, {
      ...ctx, agent: { kind: 'sub' }, sessionManager: { getSessionId: () => 'native-omp-sub' },
    });
    const omp = await eventually(async () => (await peer.sdk.listPeers()).find(session => session.nativeSessionId === 'native-omp'));

    const sent = await peer.sdk.send({ to: omp.id, text: 'Start the native turn' });
    const first = await eventually(() => submitted[0]);
    const emit = (text, attribution) => handlers.get('message_end')({
      message: { role: 'user', attribution, content: [{ type: 'text', text }] },
    }, ctx);
    const delivery = async id => (await control.getMessage({ messageId: id })).deliveries[0].state;
    emit(first.text, 'user');
    assert.equal(await delivery(sent.message.id), 'adapter_received');
    emit(first.text.replace('Start the native turn', 'Text after native mention expansion'), 'agent');
    await eventually(async () => await delivery(sent.message.id) === 'host_accepted');
    first.reject(new Error('An error after the host accepted the message'));

    const rejected = await peer.sdk.send({ to: omp.id, text: 'Prompt dropped before admission' });
    const second = await eventually(() => submitted[1]);
    second.reject(Object.assign(new Error('Dropped by OMP'), { name: 'PromptDroppedError' }));
    await eventually(async () => await delivery(rejected.message.id) === 'rejected');

    const recipient = (await peer.sdk.sessionStatus()).id;
    let timedOut;
    await assert.rejects(tools.get('intercom_ask').execute('test', {
      to: recipient, text: 'Expire this ask', timeoutMs: 20,
    }, undefined, undefined, ctx), error => {
      timedOut = error.details;
      return error.code === 'ASK_TIMEOUT';
    });
    const ask = await eventually(() => inbox.find(message => message.kind === 'ask'));
    assert.deepEqual(timedOut, { groupId: 'default', messageId: ask.id });
    const attention = async () => (await control.listMessages({ view: 'attention' })).records.map(r => r.message.id);
    assert.deepEqual(await attention(), [ask.id, rejected.message.id]);
    const reply = await peer.sdk.reply({ replyTo: ask.id, text: 'Late answer' });
    const late = await eventually(() => submitted[2]);
    assert.equal(late.text, `[Intercom late reply] From late-reply-peer\nMessage ID: ${reply.message.id}\nSender ID: ${recipient}\nGroup ID: default\nKind: late_reply\nIn reply to ask: ${ask.id}\n\nLate answer`);
    late.resolve();
    await eventually(async () => await delivery(reply.message.id) === 'host_accepted');
    assert.deepEqual(await attention(), [rejected.message.id]);
    assert.equal((await control.getMessage({ messageId: ask.id })).related.id, reply.message.id);
    assert.equal((await control.getMessage({ messageId: reply.message.id })).related.id, ask.id);
    const history = await tools.get('intercom_history').execute('test', { query: ask.id }, undefined, undefined, ctx);
    assert.deepEqual(history.details.messages.map(m => m.id), [reply.message.id, ask.id]);

    const prepare = command => handlers.get('tool_call')({ toolName: 'bash', input: { command, timeout: 15 } })?.input;
    const one = `intercom_ask "$peer" 'question & detail' --timeoutMs 5000`;
    assert.deepEqual(prepare(`${one} &`), { command: one, timeout: 15 });
    for (const script of [one, `echo ok\n${one} &`, `${one} && echo ok &`, `${one} > file &`, `intercom_ask "$(echo test)" text &`]) {
      assert.equal(prepare(script), undefined);
    }
    const pair = prepare('intercom_ask x first &\nintercom_ask y second &');
    const bash = `intercom_ask() { if [[ $2 == first ]]; then read -r reply < "$barrier"; echo "$reply"; return 17; fi; echo released > "$barrier"; echo second; }`;
    const barrier = join(directory, 'barrier');
    execFileSync('mkfifo', [barrier]);
    await assert.rejects(run('/bin/bash', ['-c', `${bash}\n${pair.command}`], { timeout: 2000, env: { barrier } }), error => {
      assert.equal(error.code, 17);
      assert.deepEqual(error.stdout.trim().split('\n').sort(), ['released', 'second']);
      return true;
    });
    const nativeAsk = tools.get('intercom_ask');
    const firstAsk = nativeAsk.execute('first-ask', {
      to: recipient, text: 'First concurrent ask', timeoutMs: 5000,
    }, undefined, undefined, ctx);
    const secondAsk = nativeAsk.execute('second-ask', {
      to: recipient, text: 'Second concurrent ask', timeoutMs: 5000,
    }, undefined, undefined, ctx);
    const results = Promise.allSettled([firstAsk, secondAsk]);
    const firstQuestion = await eventually(() => inbox.find(message => message.text === 'First concurrent ask'));
    const secondQuestion = await eventually(() => inbox.find(message => message.text === 'Second concurrent ask'));
    const secondAnswer = await peer.sdk.reply({ replyTo: secondQuestion.id, text: 'Second answer' });
    const firstAnswer = await peer.sdk.reply({ replyTo: firstQuestion.id, text: 'First answer' });
    const answers = await results;
    assert.deepEqual(answers.map(result => result.status), ['fulfilled', 'fulfilled']);
    assert.deepEqual(answers.map(result => [result.value.details.request.id, result.value.details.reply.id]), [
      [firstQuestion.id, firstAnswer.message.id],
      [secondQuestion.id, secondAnswer.message.id],
    ]);
    const execute = async (name, args) => (await tools.get(name).execute('test', args, undefined, undefined, ctx)).details;
    assert.ok((await execute('intercom_inbox', {})).messages.some(m => m.id === reply.message.id));
    assert.deepEqual(await execute('intercom_mark_read', { messageIds: [reply.message.id] }), { marked: 1 });
    const profile = await execute('intercom_set_capabilities', { skills: ['Docs'], capacity: 2 });
    assert.deepEqual(profile.skills, ['docs']);
    await peer.sdk.setCapabilities({ skills: ['review'] });
    const peers = await execute('intercom_recommend', { groupId: 'default', requiredSkills: ['review'] });
    assert.deepEqual(peers.map(p => p.id), [recipient]);
    const created = await execute('intercom_create_task', { groupId: 'default', title: 'Write a release note' });
    assert.deepEqual((await execute('intercom_tasks', { state: 'open' })).tasks, [created]);
    const post = await execute('intercom_broadcast', { taskId: created.id, text: 'Check the examples' });
    const discussion = await execute('intercom_history', { taskId: created.id });
    assert.deepEqual(discussion.messages.map(m => m.id), [post.message.id]);
    const cancelled = await execute('intercom_update_task', { taskId: created.id, version: created.version, action: 'cancel' });
    assert.equal(cancelled.state, 'cancelled');
    const flow = await execute('intercom_create_workflow', { groupId: 'default', goal: 'Review documentation' });
    const planned = await execute('intercom_plan_workflow', { workflowId: flow.id,
      steps: [{ key: 'check', title: 'Review documentation', requiredSkills: ['review'] }] });
    assert.equal(planned.steps[0].assigneeId, recipient);
    const revised = await execute('intercom_revise_workflow', { workflowId: flow.id, revision: planned.revision,
      addSteps: [{ key: 'follow', title: 'Record review', dependsOn: ['check'] }] });
    assert.equal(revised.steps[1].state, 'blocked');
    await assert.rejects(execute('intercom_task_artifact', { taskId: planned.steps[0].taskId }), { code: 'ARTIFACT_NOT_FOUND' });
    const stopped = await execute('intercom_cancel_workflow', { workflowId: flow.id });
    assert.equal(stopped.state, 'cancelled');
    assert.deepEqual((await execute('intercom_workflows', { state: 'cancelled' })).workflows, [stopped]);
    await assert.rejects(execute('intercom_retry_workflow_step', { workflowId: flow.id, stepKey: 'check', attempt: 1 }), { code: 'INVALID_WORKFLOW_STATE' });
    assert.deepEqual(await execute('intercom_worker_profiles', { groupId: 'default' }), []);
    const saved = await execute('intercom_save_workflow_template', { workflowId: flow.id, name: 'Review' });
    const catalog = await execute('intercom_workflow_templates', { groupId: 'default' });
    assert.deepEqual(catalog.templates[0], saved);
    const replay = await execute('intercom_run_workflow_template', { templateId: saved.id, groupId: 'default', goal: 'Review again' });
    assert.equal(replay.steps[0].assigneeId, recipient);
    await execute('intercom_cancel_workflow', { workflowId: replay.id });
    const finding = await execute('intercom_save_memory', { groupId: 'default', title: 'Examples', kind: 'finding', text: 'Update CLI examples' });
    assert.deepEqual((await execute('intercom_memories', { groupId: 'default', query: 'CLI' })).memories, [finding]);
    const { stdout } = await run(process.execPath, [cli, 'messages', 'list', '--view', 'asks', '--query', 'EXPIRE', '--json'], { env: server.env });
    assert.deepEqual(JSON.parse(stdout).result.records.map(r => r.message.id), [ask.id]);

    await eventually(() => belowEditor === `Intercom · ${omp.name} · default`);
    const { group } = await control.createGroup({ name: 'resume', sessionIds: [omp.id] });
    await eventually(() => belowEditor === `Intercom · ${omp.name} · resume, default`);
    handlers.get('session_shutdown')({}, ctx);
    assert.equal(belowEditor, undefined);
    await eventually(async () => (await control.listSessions({ groupId: group.id, online: false })).length === 1);
    handlers.get('session_start')({}, ctx);
    const resumed = await eventually(async () => (await control.listSessions({ groupId: group.id, online: true }))[0]);
    assert.equal(resumed.id, omp.id);
    assert.equal(resumed.name, omp.name);
    await eventually(() => belowEditor === `Intercom · ${omp.name} · resume, default`);
    assert.deepEqual((await control.listSessions({})).map(session => session.id).sort(), [recipient, omp.id].sort());

    await commands.get('intercom-id').handler('', ctx);
    assert.deepEqual(prompts, [{ title: 'Set Intercom alias', placeholder: `Current alias: ${omp.name}` }]);
    assert.equal((await control.listSessions({ groupId: group.id }))[0].name, omp.name);
    input = '  dialog-alias  ';
    await commands.get('intercom-id').handler('', ctx);
    assert.equal(belowEditor, 'Intercom · dialog-alias · resume, default');
    assert.equal((await control.listSessions({ groupId: group.id }))[0].name, 'dialog-alias');
    await commands.get('intercom-alias').handler('inline-alias', ctx);
    assert.equal(belowEditor, 'Intercom · inline-alias · resume, default');
    assert.equal((await control.listSessions({ groupId: group.id }))[0].name, 'inline-alias');
    assert.equal(prompts.length, 2);
    await control.removeGroupMembers({ groupId: group.id, sessionIds: [omp.id] });
    await eventually(() => belowEditor === 'Intercom · inline-alias · default');
  } finally {
    handlers.get('session_shutdown')({}, ctx);
    for (const submission of submitted) submission.resolve();
    peer?.close();
    if (oldDirectory === undefined) delete process.env.INTERCOM_RUNTIME_DIR;
    else process.env.INTERCOM_RUNTIME_DIR = oldDirectory;
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('AGY session commands require the agy namespace', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server;
  try {
    server = await startDaemon(directory);
    const env = { ...server.env, ANTIGRAVITY_CONVERSATION_ID: 'invalid' };
    const call = (...args) => run(process.execPath, [cli, ...args, '--json'], { env });
    const status = JSON.parse((await call('status')).stdout);
    assert.equal(status.result.onlineSessions, 0);
    const list = JSON.parse((await call('list')).stdout);
    assert.deepEqual(list.result, []);
    for (const args of [['intercom_join', '{"name":"legacy"}'], ['join', 'implicit']]) {
      await assert.rejects(call(...args), error => JSON.parse(error.stdout).error.code === 'INVALID_REQUEST');
    }
    await assert.rejects(call('agy', 'join'), error => JSON.parse(error.stdout).error.code === 'AGY_CONTEXT_REQUIRED');
    await assert.rejects(call('agy', 'history', '--after', '0', '--pending-only'), error => JSON.parse(error.stdout).error.code === 'AGY_CONTEXT_REQUIRED');
    const catalog = JSON.parse((await call('workflow-templates', 'list', '--group', 'default', '--limit', '1')).stdout);
    assert.equal(catalog.result.templates[0].id, 'development');
    for (const args of [['capabilities', '--skills', 'ts,review', '--capacity', '2'], ['recommend', '--group', 'default'],
      ['create-task', 'Check', '--group', 'default', '--skills', 'ts', '--auto-assign'],
      ['workflows', '--state', 'running'], ['create-workflow', 'Review', '--group', 'default', '--timeout-ms', '5000'],
      ['plan-workflow', 'sample', '--steps', '[{"key":"a","title":"Review"}]'], ['cancel-workflow', 'sample'],
      ['revise-workflow', 'sample', '--revision', '1', '--add-steps', '[{"key":"b","title":"Build","developmentProfile":"local"}]',
        '--dependencies', '[{"stepKey":"next","dependsOn":["b"]}]', '--reassign', '{"stepKey":"a","attempt":1,"assigneeId":"other"}'],
      ['task-artifact', 'sample'], ['update-task', 'sample', 'progress', '--version', '2', '--progress', '40', '--checkpoint', 'Next run tests'],
      ['update-task', 'sample', 'handoff', '--version', '2', '--assignee', 'peer', '--evidence-summary', 'Last check passed'],
      ['retry-workflow-step', 'sample', 'check', '--attempt', '1', '--assignee', 'peer'],
      ['worker-profiles', '--group', 'default'], ['workflow-templates', '--group', 'default'],
      ['save-workflow-template', 'sample', 'Check'],
      ['run-workflow-template', 'research', 'Check', '--group', 'default', '--worker-profiles', 'writer,editor', '--budget', '{"maxModelCalls":3}'],
      ['update-task', 'sample', 'accept', '--version', '2', '--usage', '{"modelCalls":1,"inputTokens":20,"outputTokens":3,"costUsd":0.01}'],
      ['save-memory', 'Decision', '--kind', 'decision', '--group', 'default', '--text', 'Wait'],
      ['save-memory', 'Evidence', '--kind', 'result', '--group', 'default', '--task', 'sample'],
      ['memories', '--group', 'default', '--query', 'check', '--kind', 'result'],
      ['broadcast', 'Post', '--task-id', 'sample'], ['history', '--thread', 'topic'],
      ['update-task', 'sample', 'schedule', '--version', '1']]) {
      await assert.rejects(call('agy', ...args), error => JSON.parse(error.stdout).error.code === 'AGY_CONTEXT_REQUIRED');
    }
    for (const args of [['capabilities', '--skills', 'ts', '--capacity', '33'], ['history', '--thread', 'a', '--task-id', 'b'],
      ['create-workflow', 'Review', '--group', 'default', '--steps', '{'], ['plan-workflow', 'sample', '--steps', '[]'],
      ['workflows', '--state', 'open'],
      ['revise-workflow', 'sample'], ['revise-workflow', 'sample', '--revision', '2'],
      ['revise-workflow', 'sample', '--revision', '1', '--dependencies', '{'], ['task-artifact'],
      ['update-task', 'sample', 'claim', '--version', '1', '--checkpoint', 'Not running'],
      ['update-task', 'sample', 'handoff', '--version', '1', '--assignee', 'peer'],
      ['worker-profiles'], ['workflow-templates'], ['save-workflow-template', 'sample'],
      ['run-workflow-template', 'research', 'Check', '--group', 'default', '--budget', '{"maxModelCalls":0}'],
      ['create-workflow', 'Check', '--group', 'default', '--worker-profiles', 'writer,writer'],
      ['update-task', 'sample', 'accept', '--version', '3', '--usage', '{}'],
      ['retry-workflow-step', 'sample', 'check', '--attempt', '0'], ['memories', '--kind', 'finding'],
      ['save-memory', 'Evidence', '--kind', 'result', '--group', 'default', '--text', 'Unverified'],
      ['save-memory', 'Decision', '--kind', 'decision', '--group', 'default', '--task', 'sample'],
      ['create-task', 'Check', '--group', 'default', '--auto-assign', '--assignee', 'peer']]) {
      await assert.rejects(call('agy', ...args), error => JSON.parse(error.stdout).error.code === 'INVALID_REQUEST');
    }
    for (const args of [['inbox', '--all'], ['mark-read', 'first', 'second'], ['list', '--include-offline'],
      ['tasks', '--state', 'review'], ['create-task', 'Verify', '--group', 'default'],
      ['update-task', 'sample', 'progress', '--version', '3', '--progress', '0'], ['send', 'peer', 'text', '--queue-if-offline']]) {
      await assert.rejects(call('agy', ...args), error => JSON.parse(error.stdout).error.code === 'AGY_CONTEXT_REQUIRED');
    }
    await assert.rejects(call('agy', 'update-task', 'sample', 'submit', '--version', '2'), error => JSON.parse(error.stdout).error.code === 'INVALID_REQUEST');
    await assert.rejects(call('messages', 'list', '--view', 'invalid'), error => JSON.parse(error.stdout).error.code === 'INVALID_REQUEST');
  } finally {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function thirdPeerBroadcast(peer, id) {
  const record = await peer.sdk.broadcast({ text: 'default only' });
  assert.equal(record.message.fromSessionId, id);
  return record;
}

test('Dashboard HTTP origin and daemon ownership are enforced', { timeout: 10000 }, async () => {
  const directory = await mkdtemp('/tmp/intercom-test-');
  let server;
  try {
    server = await startDaemon(directory);
    const { origin, token } = JSON.parse(await readFile(join(directory, 'endpoint.json'), 'utf8'));
    const second = await run(process.execPath, [daemon], { env: server.env }).catch(error => error);
    assert.equal(second.code, 1);
    assert.match(second.stderr, /already running/);
    assert.equal((await fetch(`${origin}/api/v1/status`)).status, 401);
    const headers = { Authorization: `Bearer ${token}`, Origin: 'https://example.invalid' };
    assert.equal((await fetch(`${origin}/api/v1/status`, { headers })).status, 403);
    const page = await fetch(origin);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Intercom/);
    const cookie = page.headers.getSetCookie()[0].split(';')[0];
    const authorized = await fetch(`${origin}/api/v1/status`, { headers: { Cookie: cookie } });
    assert.equal(authorized.status, 200);
    assert.equal((await authorized.json()).protocolVersion, 1);
    const { stdout } = await run(process.execPath, [cli, 'daemon', 'start'], { env: server.env });
    assert.ok(stdout.includes(`Dashboard ${origin}`));
  } finally {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
