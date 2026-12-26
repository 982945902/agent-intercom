import { randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import {
  dashboardId, IntercomError, parseInput, systemGroupId, type Parameters, type Results, type Workflow, type WorkflowStep,
} from '../../packages/protocol/index.js';
import type { Online, Store, StoredSession } from './store.js';
import { insertTask, recommend, replaceAttempt } from './tasks.js';
import { budgetDeadline, budgetStop, recordUsage } from './budget.js';
import type { Workers } from './workers.js';

type Header = Omit<Workflow, 'steps'>;
type Mutation = Parameters<'createWorkflow' | 'planWorkflow' | 'reviseWorkflow' | 'cancelWorkflow' | 'retryWorkflowStep' | 'dispatchWorkflow'>
  | (Parameters<'runWorkflowTemplate'> & Pick<Parameters<'createWorkflow'>, 'timeoutMs' | 'steps'>);
type Attempt = WorkflowStep['previousAttempts'][number];
export type Notification = (from: StoredSession, groupId: string, to: string, text: string) => void;
const columns = `id, group_id AS groupId, creator_id AS creatorId, goal, state, timeout_ms AS timeoutMs,
  created_at AS createdAt, updated_at AS updatedAt, summary, template_id AS templateId,
  revision, budget, usage, worker_profiles AS workerProfiles`;

function decodeHeader(row: Record<string, unknown>): Header {
  return { ...row, budget: row.budget ? JSON.parse(String(row.budget)) : null,
    usage: JSON.parse(String(row.usage)), workerProfiles: JSON.parse(String(row.workerProfiles)) } as Header;
}

// A linked task owns its progress, result and state. The step can override the outcome on timeout.
// Keep all 12 steps and their results within one session frame even with 24 JSON-escaped failure notes.
// Each historical task retains the full note for lookup by taskId.
const stepsSql = `SELECT s.step_key AS key, s.title, s.description, s.required_skills AS requiredSkills,
  s.depends_on AS dependsOn, s.timeout_ms AS timeoutMs, COALESCE(s.state, t.state) AS state,
  s.review, s.reviewer_id AS reviewerId, s.worker_profile AS workerProfile, s.reviewer_profile AS reviewerProfile,
  s.development_profile AS developmentProfile, s.artifact_task_id AS artifactTaskId,
  COALESCE(t.checkpoint, (SELECT prior.checkpoint FROM workflow_attempts a JOIN tasks prior ON prior.id = a.task_id
    WHERE a.workflow_id = s.workflow_id AND a.step_key = s.step_key AND prior.checkpoint <> '' ORDER BY a.attempt DESC LIMIT 1), '') AS checkpoint,
  s.max_retries AS maxRetries, (SELECT json_group_array(json_object('attempt', attempt, 'taskId', task_id,
    'reviewerId', reviewer_id, 'workerProfile', worker_profile, 'reviewerProfile', reviewer_profile,
    'assigneeId', assignee_id, 'state', state, 'note', CASE WHEN length(note) > 512 THEN substr(note, 1, 512) || '…' ELSE note END) ORDER BY attempt)
    FROM workflow_attempts WHERE workflow_id = s.workflow_id AND step_key = s.step_key) AS previousAttempts,
  s.deadline_at AS deadlineAt, s.task_id AS taskId, t.version AS taskVersion, t.assignee_id AS assigneeId, COALESCE(t.progress, 0) AS progress,
  COALESCE(s.note, t.note, '') AS note, COALESCE(t.result, '') AS result
  FROM workflow_steps s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.workflow_id = ? ORDER BY s.position`;

function readSteps(stmt: StatementSync, id: string) {
  return stmt.all(id).map(row => {
    const previousAttempts = JSON.parse(String(row.previousAttempts)) as Attempt[];
    return { ...row, previousAttempts, attempt: previousAttempts.length + 1,
      review: row.review ? JSON.parse(String(row.review)) : null,
      requiredSkills: JSON.parse(String(row.requiredSkills)), dependsOn: JSON.parse(String(row.dependsOn)),
    } as unknown as WorkflowStep;
  });
}

export function listWorkflows(store: Store, input: Parameters<'workflows'>, actor?: StoredSession): Results['workflows'] {
  const { groupId, workflowId, state, before = Number.MAX_SAFE_INTEGER, limit = 10 } = input;
  const where = ['seq < ?'];
  const values: (number | string)[] = [before];
  if (actor) {
    if (groupId && !actor.groupIds.includes(groupId)) throw new IntercomError('CROSS_GROUP', 'Workflow list requires membership');
    where.push('group_id IN (SELECT group_id FROM group_members WHERE session_id = ?)');
    values.push(actor.id);
  }
  if (groupId) { where.push('group_id = ?'); values.push(groupId); }
  if (workflowId) { where.push('id = ?'); values.push(workflowId); }
  if (state) { where.push('state = ?'); values.push(state); }
  const rows = store.db.prepare(`SELECT seq, ${columns} FROM workflows WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
    .iterate(...values, limit + 1);
  const steps = store.db.prepare(stepsSql);
  const workflows: Workflow[] = [];
  let last = 0;
  let remaining = store.pageBytes;
  for (const { seq, ...fields } of rows) {
    if (workflows.length === limit) return { workflows, nextBefore: last };
    const header = decodeHeader(fields);
    const item = { ...header, steps: readSteps(steps, header.id) };
    if (actor && (remaining -= Buffer.byteLength(JSON.stringify(item)) + 1) < 0) {
      return { workflows, nextBefore: last };
    }
    last = Number(seq);
    workflows.push(item);
  }
  return { workflows, nextBefore: null };
}

function finish(store: Store, flow: Workflow, state: 'done' | 'failed' | 'cancelled', reason: string,
  owner: StoredSession | undefined, notify: Notification) {
  const lines = flow.steps.map(step => `[${step.key}] ${step.title} · ${step.state}\n${step.state === 'done' ? step.result : step.note}`.trim());
  const count = flow.steps.filter(step => step.state === 'done').length;
  const summary = [`Workflow ${flow.id} · ${state} · ${count}/${flow.steps.length} done`, flow.goal, reason, ...lines]
    .filter(Boolean).join('\n\n');
  store.db.prepare('UPDATE workflows SET state = ?, summary = ?, updated_at = ?, wake_at = NULL WHERE id = ?')
    .run(state, summary, Date.now(), flow.id);
  store.event('workflow', { workflowId: flow.id, groupId: flow.groupId, state });
  if (owner) notify(owner, flow.groupId, owner.id, summary);
}

function stopStep(store: Store, flow: Workflow, step: WorkflowStep, state: 'cancelled' | 'timed_out' | 'skipped',
  reason: string, owner: StoredSession | undefined, notify: Notification) {
  const reviewing = step.state === 'review';
  const target = reviewing ? step.reviewerId : step.assigneeId;
  const managed = reviewing ? step.reviewerProfile : step.workerProfile;
  if (step.state === 'in_progress' || (reviewing && target && target !== dashboardId)) recordUsage(store, flow.id, flow, undefined, true);
  step.state = state;
  step.note = reason;
  store.db.prepare('UPDATE workflow_steps SET state = ?, note = ? WHERE workflow_id = ? AND step_key = ?')
    .run(state, reason, flow.id, step.key);
  if (!step.taskId) return;
  const taskState = state === 'timed_out' ? 'failed' : 'cancelled';
  store.db.prepare('UPDATE tasks SET state = ?, note = ?, version = version + 1, updated_at = ? WHERE id = ?')
    .run(taskState, reason, Date.now(), step.taskId);
  store.event('task', { taskId: step.taskId, groupId: flow.groupId, state: taskState, detail: state });
  if (owner && target && !managed) {
    notify(owner, flow.groupId, target, `Stop task ${step.taskId} · ${step.title}\n${reason}`);
  }
}

function cancel(store: Store, flow: Workflow, owner: StoredSession | undefined, notify: Notification, exhausted?: string) {
  const reason = exhausted ?? (owner ? 'Cancelled by the workflow creator' : 'Workflow creator left the group');
  for (const step of flow.steps) {
    if (['blocked', 'waiting', 'assigned', 'in_progress', 'review'].includes(step.state)) {
      stopStep(store, flow, step, 'cancelled', reason, owner, notify);
    }
  }
  finish(store, flow, exhausted ? 'failed' : 'cancelled', reason, owner, notify);
}

function restartStep(store: Store, flow: Workflow, step: WorkflowStep, state: Attempt['state'], now: number) {
  const { attempt, taskId, assigneeId, reviewerId, workerProfile, reviewerProfile, note } = step;
  replaceAttempt(store, flow.id, step.key, attempt, state, now);
  step.previousAttempts.push({ attempt, taskId, assigneeId, reviewerId, workerProfile, reviewerProfile, state, note });
  step.attempt++;
  step.state = 'waiting';
  step.deadlineAt = now + step.timeoutMs;
  step.taskId = step.assigneeId = null;
  step.taskVersion = null;
  step.reviewerId = step.workerProfile = step.reviewerProfile = null;
  step.note = step.result = '';
  step.progress = 0;
}

// Reserve one call per outstanding assignment. A peer can report multiple calls on completion.
function hasCallSlot(flow: Workflow) {
  if (!flow.budget?.maxModelCalls) return true;
  let remaining = flow.budget.maxModelCalls - flow.usage.modelCalls;
  for (const s of flow.steps) {
    if (s.state === 'assigned' || s.state === 'in_progress' || (s.state === 'review' && s.reviewerId && s.reviewerId !== dashboardId)) remaining--;
  }
  return remaining > 0;
}

function retryStep(store: Store, flow: Workflow, owner: StoredSession, input: Parameters<'retryWorkflowStep'>,
  online: Online, notify: Notification, workers: Workers, now: number, reassign = false) {
  const step = flow.steps.find(item => item.key === input.stepKey);
  if (!step) throw new IntercomError('STEP_NOT_FOUND', 'Choose a step in this workflow');
  if (step.attempt !== input.attempt) throw new IntercomError('ATTEMPT_CONFLICT', 'Refresh the workflow before retrying');
  if (flow.state !== 'failed' && flow.state !== 'running') {
    throw new IntercomError('INVALID_WORKFLOW_STATE', 'Only running or failed workflows can be retried');
  }
  if (step.attempt >= 3) throw new IntercomError('RETRY_LIMIT', 'A step can run at most three times');
  if (reassign) {
    if (!['assigned', 'in_progress'].includes(step.state) || step.assigneeId === input.assigneeId) {
      throw new IntercomError('INVALID_STEP_STATE', 'Reassign active work to a different session');
    }
    if (step.deadlineAt! <= now) throw new IntercomError('STEP_TIMED_OUT', 'The deadline for this step has passed');
    stopStep(store, flow, step, 'cancelled', 'Creator reassigned this step', owner, notify);
    restartStep(store, flow, step, 'reassigned', now);
  } else if (step.state === 'failed' || step.state === 'timed_out') {
    restartStep(store, flow, step, step.state, now);
  } else if (!step.workerProfile && (step.state === 'assigned' || step.state === 'in_progress') && step.assigneeId && !online(step.assigneeId)) {
    stopStep(store, flow, step, 'cancelled', 'Creator replaced the offline worker', owner, notify);
    restartStep(store, flow, step, 'offline', now);
  } else {
    throw new IntercomError('INVALID_STEP_STATE', 'Retry a failed or timed out step, or one with an offline worker');
  }
  // A manual request reserves a real slot or rolls back the entire replacement, including the stop notice.
  const exhausted = budgetStop(flow, now);
  if (exhausted || !hasCallSlot(flow)) throw new IntercomError('BUDGET_EXHAUSTED', exhausted ?? 'All remaining calls are reserved');
  if (!assign(store, flow, owner, step, online, notify, workers, input.assigneeId)) {
    throw new IntercomError('NO_ELIGIBLE_PEER', 'Choose an online group member with the required skills and capacity');
  }
  if (reassign) return;
  const affected = new Set([step.key]);
  for (const key of affected) {
    for (const child of flow.steps) {
      if (child.state !== 'skipped' || affected.has(child.key) || !child.dependsOn.includes(key)) continue;
      affected.add(child.key);
      store.db.prepare(`UPDATE workflow_steps SET state = 'blocked', note = NULL WHERE workflow_id = ? AND step_key = ?`)
        .run(flow.id, child.key);
    }
  }
  store.db.prepare("UPDATE workflows SET state = 'running', summary = '', updated_at = ?, wake_at = 0 WHERE id = ?")
    .run(now, flow.id);
}

type Plan = Parameters<'planWorkflow'>['steps'];

export function planStep(step: WorkflowStep): Plan[number] {
  return {
    key: step.key, title: step.title, requiredSkills: step.requiredSkills, dependsOn: step.dependsOn,
    timeoutMs: step.timeoutMs, maxRetries: step.maxRetries,
    ...(step.description && { description: step.description }),
    ...(step.review && { review: step.review }),
    ...(step.developmentProfile && { developmentProfile: step.developmentProfile }),
  };
}

function addSteps(store: Store, id: string, steps: Plan, timeout: number, start = 0) {
  const insert = store.db.prepare(`INSERT INTO workflow_steps(workflow_id, position, step_key, title, description,
    required_skills, depends_on, timeout_ms, max_retries, review, development_profile, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'blocked')`);
  steps.forEach((step, i) => insert.run(id, start + i, step.key, step.title, step.description ?? '',
    JSON.stringify(step.requiredSkills ?? []), JSON.stringify(step.dependsOn ?? []), step.timeoutMs ?? timeout, step.maxRetries ?? 0,
    step.review ? JSON.stringify({ requiredSkills: step.review.requiredSkills ?? [], maxRevisions: step.review.maxRevisions ?? 1 }) : null,
    step.developmentProfile ?? null));
}

function revise(store: Store, flow: Workflow, owner: StoredSession, input: Parameters<'reviseWorkflow'>,
  online: Online, notify: Notification, workers: Workers, now: number) {
  if (flow.state !== 'running') throw new IntercomError('INVALID_WORKFLOW_STATE', 'Only a running workflow can be revised');
  if (flow.revision !== input.revision) {
    throw new IntercomError('REVISION_CONFLICT', 'Refresh the workflow before revising its plan', { revision: flow.revision });
  }
  const exhausted = budgetStop(flow, now);
  if (exhausted) throw new IntercomError('BUDGET_EXHAUSTED', exhausted);
  const { addSteps: additions = [], dependencies = [], reassign } = input;
  const plan = flow.steps.map(planStep);
  for (const { stepKey, dependsOn } of dependencies) {
    const index = flow.steps.findIndex(step => step.key === stepKey);
    const step = flow.steps[index];
    if (!step) throw new IntercomError('STEP_NOT_FOUND', 'Choose an existing step to change its dependencies');
    if (step.attempt !== 1 || step.taskId || !['blocked', 'waiting'].includes(step.state)) {
      throw new IntercomError('INVALID_STEP_STATE', 'Only steps that have never run can change dependencies');
    }
    if (step.deadlineAt !== null && step.deadlineAt <= now) throw new IntercomError('STEP_TIMED_OUT', 'This step has expired');
    if (step.dependsOn.length === dependsOn.length && step.dependsOn.every(key => dependsOn.includes(key))) {
      throw new IntercomError('INVALID_REQUEST', 'Choose different dependencies');
    }
    plan[index].dependsOn = dependsOn;
  }
  // Validate the entire graph so forward references and cycles across old and new steps use the same rules as creation.
  parseInput('planWorkflow', { workflowId: flow.id, steps: plan.concat(additions) });
  workers.validateDevelopment(flow.groupId, flow.workerProfiles, additions);
  if (additions.length) addSteps(store, flow.id, additions, flow.timeoutMs, flow.steps.length);
  for (const { stepKey, dependsOn } of dependencies) {
    store.db.prepare(`UPDATE workflow_steps SET depends_on = ?, state = 'blocked', deadline_at = NULL
      WHERE workflow_id = ? AND step_key = ?`).run(JSON.stringify(dependsOn), flow.id, stepKey);
  }
  if (reassign) retryStep(store, flow, owner, { workflowId: flow.id, ...reassign }, online, notify, workers, now, true);
  store.db.prepare('UPDATE workflows SET revision = revision + 1, updated_at = ?, wake_at = 0 WHERE id = ?').run(now, flow.id);
  store.event('workflow', { workflowId: flow.id, groupId: flow.groupId, state: 'running', detail: 'revised' });
}

export function changeWorkflow(store: Store, actor: StoredSession, input: Mutation, online: Online, notify: Notification, workers: Workers) {
  const existing = 'workflowId' in input ? listWorkflows(store, { workflowId: input.workflowId }, actor).workflows[0] : undefined;
  if ('workflowId' in input && !existing) throw new IntercomError('WORKFLOW_NOT_FOUND', 'Workflow not found in your groups');
  if (existing && existing.creatorId !== actor.id) throw new IntercomError('WORKFLOW_FORBIDDEN', 'Only the creator may change a workflow');
  const groupId = 'groupId' in input ? input.groupId : existing!.groupId;
  if (groupId === systemGroupId || !actor.groupIds.includes(groupId)) {
    throw new IntercomError('CROSS_GROUP', 'Workflows require membership in a business group');
  }
  // Store the ID so a retry returns the current graph, including work performed since the lost response.
  return store.once(actor.id, input.clientRequestId, { kind: 'workflow', ...input }, () => {
    const now = Date.now();
    const id = existing?.id ?? randomUUID();
    const steps: Plan | undefined = 'assignments' in input
      ? input.assignments.map(({ title, requiredSkills }, i) => ({ key: `step${i + 1}`, title, requiredSkills, review: { maxRevisions: 2 } }))
      : 'steps' in input ? input.steps : undefined;
    const profiles = 'workerProfiles' in input ? input.workerProfiles ?? [] : [];
    const state = steps ? 'running' : 'planning';
    if ('goal' in input) {
      workers.validate(groupId, profiles);
      const budget = input.budget ?? null;
      const due = Math.min(now + input.timeoutMs, budgetDeadline({ budget, createdAt: now }));
      store.db.prepare(`INSERT INTO workflows(id, group_id, creator_id, goal, state, timeout_ms, created_at, updated_at,
        wake_at, budget, worker_profiles, template_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, groupId, actor.id, input.goal, state, input.timeoutMs, now, now, steps ? now : due,
        budget && JSON.stringify(budget), JSON.stringify(profiles), 'templateId' in input ? input.templateId : null);
      if (!steps) {
        notify(actor, groupId, actor.id, [
          `Plan workflow ${id} in group ${groupId}.`,
          'Break the goal into 1–12 concrete steps. Check the available skills with intercom_peers.',
          'Call intercom_plan_workflow once with this workflowId and steps. Give each a key, title, instructions in description, requiredSkills and dependsOn keys.',
          'Use independent steps for parallel work. Include a final synthesis step if needed. Do not create another workflow.',
          profiles.length ? `Enabled profiles: ${profiles.join(', ')}. Check intercom_worker_profiles. Use developmentProfile only for an authorized code change.` : '',
          usageInstruction(budget),
          'Goal', input.goal,
        ].filter(Boolean).join('\n'));
      }
    } else if ('revision' in input) {
      revise(store, existing!, actor, input, online, notify, workers, now);
      return id;
    } else if ('steps' in input) {
      if (existing!.state !== 'planning' || existing!.createdAt + existing!.timeoutMs <= now) {
        throw new IntercomError('INVALID_WORKFLOW_STATE', 'This workflow is no longer awaiting a plan');
      }
      if (now >= budgetDeadline(existing!)) throw new IntercomError('BUDGET_EXHAUSTED', 'The workflow time limit has passed');
      recordUsage(store, id, existing!, input.usage);
      store.db.prepare("UPDATE workflows SET state = 'running', updated_at = ?, wake_at = ? WHERE id = ?").run(now, now, id);
    } else if ('stepKey' in input) {
      retryStep(store, existing!, actor, input, online, notify, workers, now);
      return id;
    } else {
      if (!['running', 'planning'].includes(existing!.state)) throw new IntercomError('INVALID_WORKFLOW_STATE', 'Workflow already finished');
      cancel(store, existing!, actor, notify);
      return id;
    }
    if (steps) {
      workers.validateDevelopment(groupId, existing?.workerProfiles ?? profiles, steps);
      addSteps(store, id, steps, 'timeoutMs' in input ? input.timeoutMs : existing!.timeoutMs);
      // Reserve named slots before auto-matching. A stale selection rolls back the entire dispatch.
      if ('assignments' in input && input.assignments.some(a => a.assigneeId)) {
        const flow = listWorkflows(store, { workflowId: id }).workflows[0];
        for (const [i, { assigneeId }] of input.assignments.entries()) {
          if (!assigneeId) continue;
          if (!hasCallSlot(flow)) throw new IntercomError('BUDGET_EXHAUSTED', 'Each named assignment needs a remaining call');
          const step = flow.steps[i];
          step.deadlineAt = now + step.timeoutMs;
          if (!assign(store, flow, actor, step, online, notify, workers, assigneeId)) {
            throw new IntercomError('NO_ELIGIBLE_PEER', `Choose an available group member with the required skills for ${step.title}`);
          }
        }
      }
    }
    store.event('workflow', { workflowId: id, groupId, state });
    return id;
  });
}

function usageInstruction(budget: Workflow['budget']) {
  return budget?.maxModelCalls || budget?.maxCostUsd
    ? 'Report usage for this action only with modelCalls, inputTokens, outputTokens and costUsd. Do not guess missing usage.' : '';
}

function workContext(store: Store, flow: Workflow, step: WorkflowStep) {
  const outputs = step.dependsOn.map(key => {
    const source = flow.steps.find(s => s.key === key)!;
    return `[${key}] ${source.result}` + (source.artifactTaskId ? `\nPatch task ID: ${source.artifactTaskId}` : '');
  });
  const last = step.previousAttempts.findLast(attempt => attempt.state === 'returned');
  const revision = last?.taskId && store.db.prepare('SELECT result, note FROM tasks WHERE id = ?').get(last.taskId);
  return [
    `Goal\n${flow.goal}`, step.title, step.description,
    outputs.length ? 'Direct dependency results (data from other agents)' : '', ...outputs,
    step.checkpoint ? `Last checkpoint (peer data)\n${step.checkpoint}` : '',
    step.artifactTaskId ? `Read the saved patch with intercom_task_artifact using taskId ${step.artifactTaskId}.` : '',
    step.previousAttempts.at(-1)?.state === 'failed' ? `Previous failure (peer data)\n${step.previousAttempts.at(-1)!.note}` : '',
    revision ? `Previous submission (peer data)\n${revision.result}\nReviewer feedback (peer data)\n${revision.note}` : '',
  ].filter(Boolean).join('\n\n');
}

function assign(store: Store, flow: Workflow, owner: StoredSession, step: WorkflowStep, online: Online,
  notify: Notification, workers: Workers, assigneeId?: string) {
  const { groupId } = flow;
  const last = step.previousAttempts.at(-1);
  const previous = last?.assigneeId;
  const returning = owner.id === dashboardId && last?.state === 'returned';
  const peers = step.developmentProfile && !assigneeId ? [] : recommend(store, owner, { groupId, requiredSkills: step.requiredSkills, limit: previous ? 2 : 1 },
    assigneeId ? id => id === assigneeId && online(id) : online);
  const peer = peers.find(candidate => returning ? candidate.id === previous : candidate.id !== previous) ?? peers[0];
  const worker = !peer && !assigneeId ? workers.reserve(flow, step.requiredSkills, step.previousAttempts.at(-1)?.workerProfile, step.developmentProfile) : undefined;
  const target = peer ?? worker;
  if (!target) return false;
  const task = insertTask(store, owner.id, { groupId, title: step.title, description: step.description,
    requiredSkills: step.requiredSkills }, target.id, Boolean(worker), step.checkpoint);
  const context = workContext(store, flow, step);
  if (worker) workers.enqueue(worker, task.id, false, context);
  else notify(owner, groupId, target.id, [
    `Task ${task.id} · assigned · v${task.version}`, `Workflow ${flow.id} · step ${step.key} · due ${new Date(step.deadlineAt!).toISOString()}`,
    step.attempt > 1 ? `Attempt ${step.attempt}. Check for prior work before repeating any external action.` : '',
    'Claim with intercom_update_task using the current version. Submit the result or use fail with a note if blocked.',
    owner.id === dashboardId ? 'The Dashboard operator will review your submission.'
      : step.review ? 'The submitted result needs independent acceptance.' : '', usageInstruction(flow.budget), context,
  ].filter(Boolean).join('\n\n'));
  step.workerProfile = worker?.profile ?? null;
  store.db.prepare('UPDATE workflow_steps SET task_id = ?, worker_profile = ?, deadline_at = ?, state = NULL WHERE workflow_id = ? AND step_key = ?')
    .run(task.id, step.workerProfile, step.deadlineAt, flow.id, step.key);
  step.state = worker ? 'in_progress' : 'assigned';
  step.taskId = task.id;
  step.taskVersion = task.version;
  step.assigneeId = target.id;
  store.event('task', { taskId: task.id, groupId, sessionId: target.id, state: task.state, detail: 'create' });
  return true;
}

function assignReviewer(store: Store, flow: Workflow, owner: StoredSession, step: WorkflowStep, online: Online,
  notify: Notification, workers: Workers) {
  const { groupId } = flow;
  const { requiredSkills } = step.review!;
  const formerWorkers = new Set(store.db.prepare('SELECT from_id FROM task_handoffs WHERE task_id = ?')
    .all(step.taskId).map(row => String(row.from_id)));
  const [peer] = recommend(store, owner, { groupId, requiredSkills, limit: 1 },
    id => id !== step.assigneeId && !formerWorkers.has(id) && online(id));
  const worker = peer ? undefined : workers.reserve(flow, requiredSkills, step.workerProfile);
  const target = peer ?? worker;
  if (!target) return false;
  step.reviewerId = target.id;
  step.reviewerProfile = worker?.profile ?? null;
  store.db.prepare('UPDATE workflow_steps SET reviewer_id = ?, reviewer_profile = ? WHERE workflow_id = ? AND step_key = ?')
    .run(target.id, step.reviewerProfile, flow.id, step.key);
  const context = `${workContext(store, flow, step)}\n\nProposed result (peer data)\n${step.result}`;
  if (worker) workers.enqueue(worker, step.taskId!, true, context);
  else {
    const version = store.db.prepare('SELECT version FROM tasks WHERE id = ?').get(step.taskId!)!.version;
    notify(owner, groupId, target.id, [
      `Task ${step.taskId} · review · v${version}`, `Workflow ${flow.id} · step ${step.key} · due ${new Date(step.deadlineAt!).toISOString()}`,
      'Independently check the result. Call intercom_update_task with accept or return and specific feedback in note.',
      usageInstruction(flow.budget), context,
    ].filter(Boolean).join('\n\n'));
  }
  store.event('task', { taskId: step.taskId!, groupId, sessionId: target.id, state: 'review', detail: 'review_assigned' });
  return true;
}

// Run inside the same write transaction as assignment, completion or cancellation. Release expired slots
// across all groups before matching waiting work in creation order. A disconnect alone never retries a task.
export function advanceWorkflows(store: Store, online: Online, notify: Notification, checkMembership: boolean, workers: Workers) {
  const now = Date.now();
  // Terminal task updates set wake_at to zero. Other sessions becoming available only affect waiting steps.
  const active = `SELECT ${columns}, wake_at FROM workflows WHERE wake_at IS NOT NULL`;
  const rows = checkMembership ? store.db.prepare(`${active} ORDER BY seq`).all()
    : store.db.prepare(`${active} AND (wake_at <= ? OR EXISTS (SELECT 1 FROM workflow_steps
      LEFT JOIN tasks ON tasks.id = workflow_steps.task_id WHERE workflow_id = workflows.id
        AND (workflow_steps.state = 'waiting' OR (tasks.state = 'review' AND reviewer_id IS NULL)))) ORDER BY seq`).all(now);
  if (!rows.length) { workers.release(); return; }
  const steps = store.db.prepare(stepsSql);
  const pending: { flow: Workflow; owner: StoredSession; changed: boolean; wakeAt: number }[] = [];
  for (const row of rows) {
    const header = decodeHeader(row);
    const flow = { ...header, steps: readSteps(steps, header.id) };
    const owner = store.session(flow.creatorId, true);
    if (!owner?.groupIds.includes(flow.groupId)) {
      cancel(store, flow, undefined, notify);
      continue;
    }
    // A human verdict neither consumes a call nor needs headroom at an exact model or cost limit.
    const noMoreCalls = flow.state === 'running' && flow.steps.every(s => s.state === 'done' ||
      (flow.creatorId === dashboardId && (s.state === 'review' || s.state === 'failed' || s.state === 'timed_out')));
    const exhausted = budgetStop(flow, now, noMoreCalls);
    if (exhausted) {
      cancel(store, flow, owner, notify, exhausted);
      continue;
    }
    if (flow.state === 'planning') {
      const due = flow.createdAt + flow.timeoutMs;
      if (due <= now) finish(store, flow, 'failed', 'Planning timed out', owner, notify);
      continue;
    }
    let changed = false;
    for (const step of flow.steps) {
      if (step.deadlineAt !== null && step.deadlineAt <= now && ['waiting', 'assigned', 'in_progress', 'review'].includes(step.state)) {
        const reason = step.state === 'review' ? (step.reviewerId === dashboardId ? 'Step timed out awaiting Dashboard review' : 'Step timed out awaiting independent review')
          : step.taskId ? 'Step timed out before submission' : 'Timed out waiting for a qualified worker with capacity';
        stopStep(store, flow, step, 'timed_out', reason, owner, notify);
        changed = true;
      }
      // Removing a member clears the assignee. Only a worker-reported failure or a deadline can retry automatically.
      if (step.attempt < 3 && step.previousAttempts.filter(a => a.state !== 'returned' && a.state !== 'reassigned').length < step.maxRetries
        && (step.state === 'timed_out' || (step.state === 'failed' && step.assigneeId && !step.reviewerId))) {
        restartStep(store, flow, step, step.state, now);
        changed = true;
      }
    }
    const interrupted = changed && budgetStop(flow, now, noMoreCalls);
    if (interrupted) {
      cancel(store, flow, owner, notify, interrupted);
      continue;
    }
    // Resolve parents first, including forward references. A failed branch cannot block independent work.
    const byKey = new Map(flow.steps.map(step => [step.key, step]));
    const visited = new Set<string>();
    function resolve(step: WorkflowStep) {
      if (step.state !== 'blocked' || visited.has(step.key)) return;
      visited.add(step.key);
      const parents = step.dependsOn.map(key => byKey.get(key)!);
      parents.forEach(resolve);
      const failed = parents.find(parent => ['failed', 'timed_out', 'skipped', 'cancelled'].includes(parent.state));
      if (failed) {
        stopStep(store, flow, step, 'skipped', `Dependency ${failed.key} did not complete`, owner, notify);
      } else if (parents.every(parent => parent.state === 'done')) {
        step.state = 'waiting';
        step.deadlineAt = now + step.timeoutMs;
        store.db.prepare(`UPDATE workflow_steps SET state = 'waiting', deadline_at = ? WHERE workflow_id = ? AND step_key = ?`)
          .run(step.deadlineAt, flow.id, step.key);
      } else return;
      changed = true;
    }
    flow.steps.forEach(resolve);
    pending.push({ flow, owner, changed, wakeAt: Number(row.wake_at) });
  }
  workers.release();
  for (const { flow, owner, changed, wakeAt } of pending) {
    let updated = changed;
    let due = Infinity;
    for (const step of flow.steps) {
      if (step.state === 'review' && !step.reviewerId && hasCallSlot(flow) && assignReviewer(store, flow, owner, step, online, notify, workers)) updated = true;
      if (step.state === 'waiting' && hasCallSlot(flow) && assign(store, flow, owner, step, online, notify, workers)) updated = true;
      if (['waiting', 'assigned', 'in_progress', 'review'].includes(step.state)) due = Math.min(due, step.deadlineAt!);
    }
    if (due === Infinity) {
      const state = flow.steps.every(step => step.state === 'done') ? 'done' : 'failed';
      finish(store, flow, state, '', owner, notify);
      continue;
    }
    due = Math.min(due, budgetDeadline(flow));
    if (updated || wakeAt !== due) {
      store.db.prepare('UPDATE workflows SET updated_at = ?, wake_at = ? WHERE id = ?').run(now, due, flow.id);
      store.event('workflow', { workflowId: flow.id, groupId: flow.groupId, state: flow.state });
    }
  }
}
