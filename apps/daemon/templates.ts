import { randomUUID } from 'node:crypto';
import {
  defaultGroupId, IntercomError, parseInput, systemGroupId, type Parameters, type Results, type WorkflowTemplate,
} from '../../packages/protocol/index.js';
import type { Store, StoredSession } from './store.js';
import { listWorkflows, planStep } from './workflows.js';

const columns = `id, group_id AS groupId, creator_id AS creatorId, name, steps, timeout_ms AS timeoutMs, created_at AS createdAt`;
type Builtin = Pick<WorkflowTemplate, 'id' | 'name' | 'steps' | 'timeoutMs'>;
const builtins: Builtin[] = [
  { id: 'development', name: 'Development', timeoutMs: 1800000, steps: [
    { key: 'design', title: 'Define the change', requiredSkills: ['code'],
      description: 'Identify the affected code, acceptance criteria and edge cases. Propose the smallest change that meets the goal.' },
    { key: 'implement', title: 'Implement the change', requiredSkills: ['code'], dependsOn: ['design'],
      review: { requiredSkills: ['review'], maxRevisions: 1 },
      description: 'Implement the agreed scope and add focused regression tests. Report changed files, design decisions and checks for independent review.' },
    { key: 'verify', title: 'Verify the acceptance criteria', requiredSkills: ['test'], dependsOn: ['design', 'implement'],
      description: 'Run focused checks against the criteria and edge cases. Report evidence for each, including any failures or gaps.' },
  ] },
  { id: 'code-review', name: 'Code review', timeoutMs: 1800000, steps: [
    { key: 'correctness', title: 'Inspect behavior changes', requiredSkills: ['review'],
      description: 'Trace changed behavior through its callers. For each concrete regression give a file location, triggering input and expected behavior.' },
    { key: 'coverage', title: 'Assess regression coverage', requiredSkills: ['test'],
      description: 'Compare existing tests with the changed behavior. Identify untested failure cases and a focused check for each.' },
    { key: 'verdict', title: 'Prioritize review findings', requiredSkills: ['review'], dependsOn: ['correctness', 'coverage'],
      description: 'Deduplicate findings, verify the evidence and rank by impact. Give a merge recommendation, blockers and remaining uncertainty.' },
  ] },
  { id: 'incident', name: 'Incident response', timeoutMs: 600000, steps: [
    { key: 'impact', title: 'Establish scope and timeline', requiredSkills: ['ops'],
      description: 'Use available observations to identify affected users, onset and current impact. Mark missing data and include timestamps.' },
    { key: 'diagnosis', title: 'Investigate likely causes', requiredSkills: ['ops'],
      description: 'Compare available logs, metrics and recent changes. Rank likely causes and identify the next read-only check for each.' },
    { key: 'mitigation', title: 'Recommend a recovery plan', requiredSkills: ['ops'], dependsOn: ['impact', 'diagnosis'],
      review: { requiredSkills: ['review'], maxRevisions: 1 },
      description: 'Propose a reversible mitigation, verification signals, rollback criteria and escalation triggers. Leave execution to the operator.' },
  ] },
  { id: 'research', name: 'Research', timeoutMs: 1800000, steps: [
    { key: 'evidence', title: 'Collect primary evidence', requiredSkills: ['research'],
      description: 'Find the strongest primary sources for the question. Record citations, dates and which claims each source supports.' },
    { key: 'alternatives', title: 'Investigate competing explanations', requiredSkills: ['research'],
      description: 'Look for counterexamples, alternative explanations and limits on the evidence. Cite the most relevant sources.' },
    { key: 'synthesis', title: 'Write a sourced conclusion', requiredSkills: ['research'], dependsOn: ['evidence', 'alternatives'],
      description: 'Answer the question with citations. Address conflicting evidence, state confidence and identify open questions.' },
  ] },
];

function requireMember(actor: StoredSession, groupId?: string) {
  if (!groupId || groupId === systemGroupId || !actor.groupIds.includes(groupId)) {
    throw new IntercomError('CROSS_GROUP', 'Workflow templates require membership in a business group');
  }
}

function builtinTemplate(plan: Builtin, groupId: string): WorkflowTemplate {
  const { steps } = parseInput('planWorkflow', { workflowId: plan.id, steps: plan.steps });
  return { ...plan, groupId, creatorId: null, createdAt: 0, steps };
}

function storedTemplate(row: unknown): WorkflowTemplate {
  const template = row as Omit<WorkflowTemplate, 'steps'> & { steps: string };
  const { steps } = parseInput('planWorkflow', { workflowId: template.id, steps: JSON.parse(template.steps) });
  return { ...template, steps };
}

export function saveWorkflowTemplate(store: Store, actor: StoredSession, input: Parameters<'saveWorkflowTemplate'>): WorkflowTemplate {
  const { workflowId, name } = input;
  const flow = listWorkflows(store, { workflowId }, actor).workflows[0];
  if (!flow) throw new IntercomError('WORKFLOW_NOT_FOUND', 'Workflow not found in your groups');
  const { groupId, timeoutMs } = flow;
  requireMember(actor, groupId);
  if (flow.creatorId !== actor.id) throw new IntercomError('WORKFLOW_FORBIDDEN', 'Only the creator may save a workflow template');
  if (!flow.steps.length) throw new IntercomError('INVALID_WORKFLOW_STATE', 'A workflow needs a plan before it can be saved');
  return store.once(actor.id, input.clientRequestId, { operation: 'saveWorkflowTemplate', ...input }, () => {
    const { steps } = parseInput('planWorkflow', { workflowId, steps: flow.steps.map(planStep) });
    const id = randomUUID();
    const createdAt = Date.now();
    store.db.prepare(`INSERT INTO workflow_templates(id, group_id, creator_id, name, steps, timeout_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, groupId, actor.id, name, JSON.stringify(steps), timeoutMs, createdAt);
    store.event('workflow', { groupId, workflowId, sessionId: actor.id, state: 'template_saved' });
    return { id, groupId, creatorId: actor.id, name, steps, timeoutMs, createdAt };
  });
}

export function getWorkflowTemplate(store: Store, actor: StoredSession, groupId: string, templateId: string): WorkflowTemplate {
  requireMember(actor, groupId);
  const plan = builtins.find(item => item.id === templateId);
  if (plan) return builtinTemplate(plan, groupId);
  const row = store.db.prepare(`SELECT ${columns} FROM workflow_templates WHERE group_id = ? AND id = ?`).get(groupId, templateId);
  if (!row) throw new IntercomError('TEMPLATE_NOT_FOUND', 'Workflow template not found in this group');
  return storedTemplate(row);
}

export function listWorkflowTemplates(store: Store, input: Parameters<'listWorkflowTemplates'>,
  actor?: StoredSession): Results['listWorkflowTemplates'] {
  const { groupId, before = Number.MAX_SAFE_INTEGER, limit = 20 } = input;
  if (actor) requireMember(actor, groupId);
  if (groupId === systemGroupId) return { templates: [], nextBefore: null };
  if (groupId && !actor) store.groupInfo(groupId);

  // Reserve cursors 4..1 for the built-ins after the newest-first saved plans.
  const values: (number | string)[] = [before - builtins.length];
  if (groupId) values.push(groupId);
  const rows = store.db.prepare(`SELECT seq, ${columns} FROM workflow_templates WHERE seq < ?
    ${groupId ? 'AND group_id = ?' : ''} ORDER BY seq DESC LIMIT ?`).iterate(...values, limit + 1);
  const templates: WorkflowTemplate[] = [];
  let remaining = store.pageBytes;
  let last = 0;
  function append(template: WorkflowTemplate, cursor: number) {
    remaining -= Buffer.byteLength(JSON.stringify(template)) + 1;
    if (remaining < 0) return false;
    templates.push(template);
    last = cursor;
    return true;
  }
  for (const { seq, ...fields } of rows) {
    if (templates.length === limit || !append(storedTemplate(fields), Number(seq) + builtins.length)) {
      return { templates, nextBefore: last };
    }
  }
  for (const [index, plan] of builtins.entries()) {
    const cursor = builtins.length - index;
    if (cursor >= before) continue;
    if (templates.length === limit || !append(builtinTemplate(plan, groupId ?? defaultGroupId), cursor)) {
      return { templates, nextBefore: last };
    }
  }
  return { templates, nextBefore: null };
}
