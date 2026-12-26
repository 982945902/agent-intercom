import { randomUUID } from 'node:crypto';
import { dashboardId, IntercomError, systemGroupId, type Parameters, type Results, type Task, type WorkflowStep } from '../../packages/protocol/index.js';
import { budgetDeadline, budgetStop, recordInterruption, recordUsage } from './budget.js';
import type { Online, Store, StoredSession } from './store.js';

const columns = `id, group_id AS groupId, creator_id AS creatorId, assignee_id AS assigneeId, title, description,
  required_skills AS requiredSkills, state, progress, note, result, checkpoint,
  EXISTS (SELECT 1 FROM task_artifacts WHERE task_id = tasks.id) AS artifactAvailable,
  version, created_at AS createdAt, updated_at AS updatedAt`;

export function listTasks(store: Store, input: Parameters<'tasks'>, actor?: StoredSession, includeHandoff = true): Results['tasks'] {
  const { groupId, taskId, state, before = Number.MAX_SAFE_INTEGER, limit = 20 } = input;
  const where = ['seq < ?'];
  const values: (number | string)[] = [before];
  if (actor) {
    if (groupId && !actor.groupIds.includes(groupId)) throw new IntercomError('CROSS_GROUP', 'Task list requires group membership');
    where.push('group_id IN (SELECT group_id FROM group_members WHERE session_id = ?)');
    values.push(actor.id);
  }
  if (groupId) { where.push('group_id = ?'); values.push(groupId); }
  if (taskId) { where.push('id = ?'); values.push(taskId); }
  if (state) { where.push('state = ?'); values.push(state); }
  const rows = store.db.prepare(`SELECT seq, ${columns} FROM tasks WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
    .iterate(...values, limit + 1);
  const tasks: Task[] = [];
  let last = 0;
  // A task may contain several long, JSON-escaped fields. Bound session responses just like history pages.
  let remaining = store.pageBytes;
  const latestHandoff = includeHandoff ? store.db.prepare(`SELECT from_id AS fromSessionId, to_id AS toSessionId,
    requested_by AS requestedBy, source_version AS sourceVersion, created_at AS createdAt,
    CASE WHEN revoked = 0 AND to_id = ? THEN checkpoint END AS checkpoint,
    CASE WHEN revoked = 0 AND to_id = ? THEN evidence_summary END AS evidenceSummary
    FROM task_handoffs WHERE task_id = ? ORDER BY source_version DESC LIMIT 1`) : undefined;
  for (const { seq, requiredSkills, artifactAvailable, ...fields } of rows) {
    const row = { ...fields, artifactAvailable: Boolean(artifactAvailable), requiredSkills: JSON.parse(String(requiredSkills)) } as unknown as Task;
    const recipient = actor?.id === row.assigneeId ? actor.id : null;
    const handoff = latestHandoff?.get(recipient, recipient, row.id);
    if (handoff) {
      const { checkpoint, evidenceSummary, ...lineage } = handoff;
      row.handoff = lineage as unknown as NonNullable<Task['handoff']>;
      if (typeof checkpoint === 'string' && typeof evidenceSummary === 'string') {
        row.handoff.context = { checkpoint, evidenceSummary };
      }
    }
    if (tasks.length === limit || (actor && (remaining -= Buffer.byteLength(JSON.stringify(row)) + 1) < 0)) {
      return { tasks, nextBefore: last };
    }
    last = Number(seq);
    tasks.push(row);
  }
  return { tasks, nextBefore: null };
}

export function taskArtifact(store: Store, actor: StoredSession, taskId: string): Results['taskArtifact'] {
  const artifact = store.db.prepare(`SELECT a.task_id AS taskId, a.base_commit AS baseCommit, a.patch
    FROM task_artifacts a JOIN tasks t ON t.id = a.task_id JOIN group_members m ON m.group_id = t.group_id
    WHERE a.task_id = ? AND m.session_id = ?`).get(taskId, actor.id);
  if (!artifact) throw new IntercomError('ARTIFACT_NOT_FOUND', 'No patch for this task in your groups');
  return artifact as unknown as Results['taskArtifact'];
}

export function recommend(store: Store, actor: StoredSession, input: Parameters<'recommend'>, online: Online): Results['recommend'] {
  const { groupId, requiredSkills = [], limit = 10 } = input;
  if (groupId === systemGroupId || !actor.groupIds.includes(groupId)) {
    throw new IntercomError('CROSS_GROUP', 'Recommendations require membership in a business group');
  }
  const candidates: Results['recommend'] = [];
  for (const { id, name, adapterKind, skills, capacity, activeTasks } of store.sessions(groupId)) {
    if (id === actor.id || adapterKind === 'service' || activeTasks >= capacity || !online(id)) continue;
    if (requiredSkills.every(skill => skills.includes(skill))) {
      candidates.push({ id, name, adapterKind, skills, capacity, activeTasks });
    }
  }
  // Compare utilization as fractions. Equal loads favor more free slots, then a stable session ID.
  candidates.sort((a, b) => a.activeTasks * b.capacity - b.activeTasks * a.capacity
    || b.capacity - a.capacity || a.id.localeCompare(b.id));
  if (candidates.length > limit) candidates.length = limit;
  return candidates;
}

function checkAssignee(store: Store, groupId: string, creatorId: string, assigneeId?: string) {
  if (!assigneeId) return;
  if (assigneeId === creatorId) throw new IntercomError('SELF_TARGET', 'A different session must perform the work');
  if (!store.session(assigneeId)?.groupIds.includes(groupId)) {
    throw new IntercomError('PEER_NOT_FOUND', 'Choose a session ID in the task group');
  }
}

function advance(task: Task, actorId: string, input: Parameters<'updateTask'>, schedule: () => string, reviewer?: string | null) {
  const { action, version, note = '' } = input;
  if (task.version !== version) throw new IntercomError('TASK_VERSION_CONFLICT', 'Refresh the task before updating it', { version: task.version });
  const creator = actorId === task.creatorId;
  const worker = actorId === task.assigneeId;
  const canReview = reviewer === undefined ? creator : reviewer === actorId;
  const requireStep = (allowed: boolean, ...states: Task['state'][]) => {
    if (!allowed) throw new IntercomError('TASK_FORBIDDEN', 'This session cannot perform that task action');
    if (!states.includes(task.state)) throw new IntercomError('INVALID_TASK_STATE', `Cannot ${action} a task in ${task.state}`);
  };
  switch (action) {
    case 'claim':
      requireStep(!creator && (!task.assigneeId || worker), 'open', 'assigned');
      task.assigneeId = actorId;
      task.state = 'in_progress';
      break;
    case 'progress':
      requireStep(worker, 'in_progress');
      if (input.progress! < task.progress) throw new IntercomError('INVALID_REQUEST', 'Progress cannot decrease during an attempt');
      task.progress = input.progress!;
      if (input.checkpoint !== undefined) task.checkpoint = input.checkpoint;
      break;
    case 'submit':
      requireStep(worker, 'in_progress');
      task.state = 'review';
      task.result = input.result!;
      task.progress = 100;
      break;
    case 'accept':
      requireStep(canReview, 'review');
      task.state = 'done';
      break;
    case 'return':
      requireStep(canReview, 'review');
      task.state = reviewer === undefined ? 'in_progress' : 'failed';
      task.progress = 0;
      break;
    case 'fail':
      if (reviewer === actorId) requireStep(true, 'review');
      else requireStep(worker, 'in_progress');
      task.state = 'failed';
      break;
    case 'schedule':
    case 'retry':
      if (action === 'schedule') {
        requireStep(creator, 'open', 'failed');
        task.assigneeId = schedule();
      } else {
        requireStep(creator, 'failed');
        task.assigneeId = input.assigneeId ?? null;
      }
      task.state = task.assigneeId ? 'assigned' : 'open';
      task.result = '';
      task.progress = 0;
      break;
    case 'handoff':
      requireStep(worker || creator, 'in_progress', 'failed');
      task.assigneeId = input.assigneeId!;
      task.state = 'assigned';
      break;
    case 'cancel':
      requireStep(creator, 'open', 'assigned', 'in_progress', 'review', 'failed');
      task.state = 'cancelled';
      break;
  }
  task.note = note;
  task.version++;
  task.updatedAt = Date.now();
}

export function insertTask(store: Store, creatorId: string, input: Parameters<'createTask'>, assigneeId: string | null,
  started = false, checkpoint = ''): Task {
  const now = Date.now();
  const task: Task = { id: randomUUID(), groupId: input.groupId, creatorId, assigneeId, title: input.title,
    requiredSkills: input.requiredSkills ?? [], description: input.description ?? '',
    state: started ? 'in_progress' : assigneeId ? 'assigned' : 'open', progress: 0,
    checkpoint, artifactAvailable: false, note: '', result: '', version: 1, createdAt: now, updatedAt: now };
  store.db.prepare(`INSERT INTO tasks(id, group_id, creator_id, assignee_id, title, description, required_skills, state, checkpoint, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(task.id, task.groupId, creatorId, assigneeId, task.title, task.description,
      JSON.stringify(task.requiredSkills), task.state, checkpoint, now, now);
  return task;
}

export function replaceAttempt(store: Store, workflowId: string, key: string, attempt: number,
  state: WorkflowStep['previousAttempts'][number]['state'], now: number) {
  store.db.prepare(`INSERT INTO workflow_attempts(workflow_id, step_key, attempt, task_id, assignee_id, reviewer_id,
    worker_profile, reviewer_profile, state, note)
    SELECT s.workflow_id, s.step_key, ?, s.task_id, t.assignee_id, s.reviewer_id, s.worker_profile, s.reviewer_profile,
      ?, COALESCE(s.note, t.note, '') FROM workflow_steps s LEFT JOIN tasks t ON t.id = s.task_id
    WHERE s.workflow_id = ? AND s.step_key = ?`).run(attempt, state, workflowId, key);
  store.db.prepare(`UPDATE workflow_steps SET state = 'waiting', task_id = NULL, reviewer_id = NULL,
    worker_profile = NULL, reviewer_profile = NULL, note = NULL, deadline_at = ? + timeout_ms
    WHERE workflow_id = ? AND step_key = ?`).run(now, workflowId, key);
}

type Mutation = Parameters<'createTask'> | Parameters<'updateTask'>;

// Run the state change and its directed notification in one transaction, including the idempotency record.
export function changeTask(store: Store, actor: StoredSession, input: Mutation, online: Online,
  notify: (task: Task, to: string) => void): Task {
  const current = 'taskId' in input ? listTasks(store, { taskId: input.taskId }, actor, false).tasks[0] : undefined;
  if ('taskId' in input && !current) throw new IntercomError('TASK_NOT_FOUND', 'Task not found in your groups');
  if (current && actor.id === dashboardId && current.creatorId !== dashboardId) {
    throw new IntercomError('TASK_FORBIDDEN', 'Only Dashboard submissions can be reviewed here');
  }
  const groupId = 'groupId' in input ? input.groupId : current!.groupId;
  if (groupId === systemGroupId || !actor.groupIds.includes(groupId)) {
    throw new IntercomError('CROSS_GROUP', 'Tasks require membership in a business group');
  }
  const action = 'action' in input ? input.action : 'create';
  const saved = store.once(actor.id, input.clientRequestId, { kind: 'task', ...input }, () => {
    const requiredSkills = 'taskId' in input ? current!.requiredSkills : input.requiredSkills ?? [];
    const schedule = () => {
      const [peer] = recommend(store, actor, { groupId, requiredSkills, limit: 1 }, online);
      if (!peer) throw new IntercomError('NO_ELIGIBLE_PEER', 'No online peer has all required skills and a free slot', { groupId, requiredSkills });
      return peer.id;
    };
    let task: Task;
    let managed = false;
    if ('taskId' in input) {
      task = current!;
      const step = store.db.prepare(`SELECT w.id, w.budget, w.usage, w.created_at AS createdAt, s.step_key AS key,
        s.review, s.reviewer_id AS reviewer, s.worker_profile, s.reviewer_profile, s.deadline_at AS deadline
        FROM workflow_steps s JOIN workflows w ON w.id = s.workflow_id WHERE s.task_id = ?`).get(task.id);
      if (!step && store.db.prepare('SELECT 1 FROM workflow_attempts WHERE task_id = ?').get(task.id)) {
        throw new IntercomError('WORKFLOW_MANAGED', 'This attempt was replaced. Check the current workflow step');
      }
      const verdict = input.action === 'accept' || input.action === 'return';
      const metered = verdict || input.action === 'submit' || input.action === 'fail';
      const budget = step?.budget ? JSON.parse(String(step.budget)) : null;
      if (step) {
        const peerHandoff = input.action === 'handoff' && task.state === 'in_progress' && !step.worker_profile;
        if (!peerHandoff && !(step.review && verdict) && !['claim', 'progress', 'submit', 'fail'].includes(input.action)) {
          throw new IntercomError('WORKFLOW_MANAGED', 'Cancel the workflow to stop its steps. Completed steps cannot be reopened');
        }
        if (Number(step.deadline) <= Date.now()) throw new IntercomError('STEP_TIMED_OUT', 'The deadline for this step has passed');
        if (budgetDeadline({ budget, createdAt: Number(step.createdAt) }) <= Date.now()) {
          throw new IntercomError('BUDGET_EXHAUSTED', 'The workflow time limit has passed');
        }
        if (input.action === 'fail' && task.state === 'review' && !step.reviewer_profile) {
          throw new IntercomError('TASK_FORBIDDEN', 'Reviewers must accept or return the result');
        }
      } else if (input.usage) throw new IntercomError('INVALID_REQUEST', 'Only workflow tasks take usage');
      const previousOwner = task.assigneeId;
      const previousState = task.state;
      advance(task, actor.id, input, schedule, step?.reviewer as string | null | undefined);
      checkAssignee(store, groupId, task.creatorId, input.assigneeId);
      if (input.action === 'handoff') {
        if (!previousOwner || !task.checkpoint) {
          throw new IntercomError('INVALID_TASK_STATE', 'Handoff requires a recorded checkpoint and an existing owner');
        }
        if (actor.id !== previousOwner && previousState === 'in_progress' && online(previousOwner)) {
          throw new IntercomError('TASK_FORBIDDEN', 'An online worker must initiate handoff of their active task');
        }
        if (task.assigneeId === previousOwner) throw new IntercomError('SELF_TARGET', 'Handoff requires a different worker');
        const target = store.session(task.assigneeId!);
        if (!target || target.adapterKind === 'service' || !online(target.id)) {
          throw new IntercomError('NO_ELIGIBLE_PEER', 'Choose an online worker in the task group');
        }
        if (step && (target.activeTasks >= target.capacity || !requiredSkills.every(skill => target.skills.includes(skill)))) {
          throw new IntercomError('NO_ELIGIBLE_PEER', 'Choose a worker with the workflow step’s required skills and a free slot');
        }
        store.db.prepare(`INSERT INTO task_handoffs(task_id, source_version, from_id, to_id, requested_by, created_at, checkpoint, evidence_summary)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(task.id, input.version, previousOwner, target.id, actor.id,
            task.updatedAt, task.checkpoint, input.evidenceSummary!);
        task.handoff = { fromSessionId: previousOwner, toSessionId: target.id, requestedBy: actor.id,
          sourceVersion: input.version, createdAt: task.updatedAt };
        task.result = '';
      }
      if (['retry', 'schedule', 'cancel'].includes(input.action)) {
        store.db.prepare('UPDATE task_handoffs SET revoked = 1 WHERE task_id = ? AND revoked = 0').run(task.id);
      }
      if (step) {
        if (task.state === 'review' && !step.review) task.state = 'done';
        if (task.state === 'review' && task.creatorId === dashboardId) {
          store.db.prepare('UPDATE workflow_steps SET reviewer_id = ? WHERE task_id = ?').run(dashboardId, task.id);
        }
        if (metered && actor.id !== dashboardId) recordUsage(store, String(step.id),
          { budget, createdAt: Number(step.createdAt), usage: JSON.parse(String(step.usage)) },
          input.usage, Boolean(step.reviewer_profile || (step.worker_profile && !verdict)));
        store.db.prepare('UPDATE workflows SET updated_at = ?, wake_at = CASE WHEN ? THEN 0 ELSE wake_at END WHERE id = ?')
          .run(task.updatedAt, Number(metered), step.id);
        store.event('workflow', { workflowId: String(step.id), groupId, taskId: task.id, state: 'running', detail: action });
      }
      managed = Boolean(step);
      store.db.prepare(`UPDATE tasks SET assignee_id = ?, state = ?, progress = ?, note = ?, result = ?, checkpoint = ?, version = ?, updated_at = ?
        WHERE id = ?`).run(task.assigneeId, task.state, task.progress, task.note, task.result, task.checkpoint, task.version, task.updatedAt, task.id);
      // Rejecting at the limit must not create a doomed retry or cancel other pending human verdicts.
      if (step && input.action === 'return' && !(actor.id === dashboardId && budgetStop({ budget,
        createdAt: Number(step.createdAt), usage: JSON.parse(String(step.usage)) }, task.updatedAt))) {
        const history = store.db.prepare(`SELECT COUNT(*) + 1 AS attempt, COUNT(*) FILTER (WHERE state = 'returned') AS revisions
          FROM workflow_attempts WHERE workflow_id = ? AND step_key = ?`).get(step.id, step.key)!;
        if (Number(history.attempt) < 3 && Number(history.revisions) < JSON.parse(String(step.review)).maxRevisions) {
          replaceAttempt(store, String(step.id), String(step.key), Number(history.attempt), 'returned', task.updatedAt);
        }
      }
    } else {
      checkAssignee(store, groupId, actor.id, input.assigneeId);
      const assigneeId = input.autoAssign ? schedule() : input.assigneeId ?? null;
      task = insertTask(store, actor.id, input, assigneeId);
    }
    store.event('task', { taskId: task.id, groupId, sessionId: actor.id, state: task.state,
      detail: 'checkpoint' in input && input.checkpoint !== undefined ? 'checkpoint' : action });
    const to = task.creatorId === actor.id ? task.assigneeId : task.creatorId;
    if (action === 'handoff') notify(task, task.assigneeId!);
    else if (to && action !== 'progress' && !managed) notify(task, to);
    return task;
  });
  saved.requiredSkills ??= [];
  saved.checkpoint ??= '';
  saved.artifactAvailable ??= false;
  return saved;
}

export function leaveTasks(store: Store, groupId: string, sessionId: string) {
  store.db.prepare(`UPDATE task_handoffs SET revoked = 1 WHERE to_id = ? AND revoked = 0
    AND task_id IN (SELECT id FROM tasks WHERE group_id = ?)`).run(sessionId, groupId);
  const interrupted = store.db.prepare(`SELECT t.id FROM tasks t JOIN workflow_steps s ON s.task_id = t.id
    WHERE t.group_id = ? AND ? IN (t.creator_id, t.assignee_id, s.reviewer_id)
      AND (t.state = 'in_progress' OR (t.state = 'review' AND s.reviewer_id <> ?))`).all(groupId, sessionId, dashboardId);
  for (const row of interrupted) recordInterruption(store, String(row.id));
  // Invalidate an outstanding verdict before another member can be assigned the review.
  store.db.prepare(`UPDATE tasks SET version = version + 1, updated_at = ? WHERE group_id = ? AND state = 'review'
    AND id IN (SELECT task_id FROM workflow_steps WHERE reviewer_id = ?)`).run(Date.now(), groupId, sessionId);
  store.db.prepare(`UPDATE workflow_steps SET reviewer_id = NULL, reviewer_profile = NULL WHERE reviewer_id = ?
    AND task_id IN (SELECT id FROM tasks WHERE group_id = ? AND state = 'review')`).run(sessionId, groupId);
  const rows = store.db.prepare(`UPDATE tasks SET state = CASE WHEN creator_id = ? THEN 'cancelled'
      WHEN EXISTS (SELECT 1 FROM workflow_steps WHERE task_id = tasks.id) THEN 'failed' ELSE 'open' END,
    assignee_id = NULL, note = 'Group membership changed', progress = 0, result = '', version = version + 1, updated_at = ?
    WHERE group_id = ? AND (creator_id = ? OR assignee_id = ?) AND state NOT IN ('done', 'cancelled')
      AND NOT (state = 'failed' AND EXISTS (SELECT 1 FROM workflow_steps WHERE task_id = tasks.id))
      AND NOT EXISTS (SELECT 1 FROM workflow_attempts WHERE task_id = tasks.id) RETURNING id, state`)
    .all(sessionId, Date.now(), groupId, sessionId, sessionId);
  for (const row of rows) {
    store.db.prepare('UPDATE task_handoffs SET revoked = 1 WHERE task_id = ? AND revoked = 0').run(row.id);
    store.event('task', { groupId, sessionId, taskId: String(row.id), state: String(row.state), detail: 'membership_changed' });
  }
}
