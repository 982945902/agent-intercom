import { z } from 'zod';

export const protocolVersion = 1;
export const defaultGroupId = 'default';
export const systemGroupId = 'system';
export const dashboardId = 'Dashboard';
export const maxFrameBytes = 1024 * 1024;

const id = z.string().trim().min(1).max(256);
const label = z.string().trim().min(1).max(100);
const text = z.string().min(1).max(64 * 1024).refine(value => value.trim().length > 0);
export const identitySchema = z.object({
  adapterKind: z.enum(['omp', 'agy', 'alma', 'codex', 'hermes', 'service']),
  hostInstanceId: id,
  nativeSessionId: id,
  name: label.optional(),
  cwd: z.string().max(4096).optional(),
});
export type NativeIdentity = z.infer<typeof identitySchema>;

export interface Session {
  id: string;
  adapterKind: NativeIdentity['adapterKind'];
  nativeSessionId: string;
  name: string;
  cwd: string | null;
  groupId: string;
  groupIds: string[];
  membershipVersion: number;
  online: boolean;
  skills: string[];
  capacity: number;
  activeTasks: number;
}

export type Candidate = Pick<Session, 'id' | 'name' | 'adapterKind' | 'skills' | 'capacity' | 'activeTasks'>;

export interface Group {
  id: string;
  name: string;
  version: number;
  members: Session[];
}

export interface MoveResult {
  group: Group;
  sessions: Session[];
}

export type DeliveryState = 'deferred' | 'queued' | 'adapter_received' | 'host_accepted' | 'rejected' | 'delivery_unknown' | 'expired';
export type AskState = 'waiting' | 'replied' | 'timed_out' | 'cancelled';
export interface Message {
  id: string;
  groupIdAtAccept: string;
  fromSessionId: string;
  fromName: string;
  text: string;
  kind: 'send' | 'broadcast' | 'ask' | 'reply' | 'late_reply';
  replyTo: string | null;
  threadId: string | null;
  taskId: string | null;
  createdAt: number;
  askState: AskState | null;
}

export interface Delivery {
  id: string;
  toSessionId: string;
  state: DeliveryState;
  source: string;
  detail: string | null;
  readAt?: number | null;
}

export interface MessageRecord {
  message: Message;
  deliveries: Delivery[];
}

export interface HistoryPage {
  messages: Array<Message & { toSessionId: string | null; readAt?: number | null }>;
  cursor: number;
  nextBefore: number | null;
  hasMore: boolean;
}

const taskState = z.enum(['open', 'assigned', 'in_progress', 'review', 'done', 'failed', 'cancelled']);
export interface Task {
  id: string;
  groupId: string;
  creatorId: string;
  assigneeId: string | null;
  title: string;
  description: string;
  requiredSkills: string[];
  state: z.infer<typeof taskState>;
  progress: number;
  note: string;
  checkpoint: string;
  artifactAvailable: boolean;
  handoff?: {
    fromSessionId: string;
    toSessionId: string;
    requestedBy: string;
    sourceVersion: number;
    createdAt: number;
    context?: { checkpoint: string; evidenceSummary: string };
  };
  result: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface TaskArtifact {
  taskId: string;
  baseCommit: string;
  patch: string;
}

const memoryKind = z.enum(['decision', 'finding', 'result']);
export interface GroupMemory {
  id: string;
  groupId: string;
  authorId: string;
  kind: z.infer<typeof memoryKind>;
  title: string;
  text: string;
  taskId: string | null;
  createdAt: number;
}

const workflowState = z.enum(['planning', 'running', 'done', 'failed', 'cancelled']);
export interface WorkerProfile {
  name: string;
  skills: string[];
  remote: boolean;
  development: boolean;
  concurrency: number;
  active: number;
}

export interface WorkflowTemplate {
  id: string;
  groupId: string;
  creatorId: string | null;
  name: string;
  steps: Parameters<'planWorkflow'>['steps'];
  timeoutMs: number;
  createdAt: number;
}

export interface WorkflowStep {
  key: string;
  title: string;
  description: string;
  requiredSkills: string[];
  dependsOn: string[];
  timeoutMs: number;
  attempt: number;
  maxRetries: number;
  review: { requiredSkills: string[]; maxRevisions: number } | null;
  reviewerId: string | null;
  developmentProfile: string | null;
  checkpoint: string;
  artifactTaskId: string | null;
  workerProfile: string | null;
  reviewerProfile: string | null;
  previousAttempts: Array<{
    attempt: number;
    taskId: string | null;
    assigneeId: string | null;
    reviewerId: string | null;
    workerProfile: string | null;
    reviewerProfile: string | null;
    state: 'failed' | 'timed_out' | 'offline' | 'returned' | 'reassigned';
    note: string;
  }>;
  state: 'blocked' | 'waiting' | 'assigned' | 'in_progress' | 'review' | 'done' | 'failed' | 'timed_out' | 'skipped' | 'cancelled';
  deadlineAt: number | null;
  taskId: string | null;
  taskVersion: number | null;
  assigneeId: string | null;
  progress: number;
  note: string;
  result: string;
}

export interface Workflow {
  id: string;
  groupId: string;
  creatorId: string;
  goal: string;
  state: z.infer<typeof workflowState>;
  revision: number;
  timeoutMs: number;
  createdAt: number;
  updatedAt: number;
  summary: string;
  templateId: string | null;
  workerProfiles: string[];
  budget: z.infer<typeof workflowBudget> | null;
  usage: z.infer<typeof modelUsage> & { unreported: number };
  steps: WorkflowStep[];
}

export interface IncomingDelivery {
  message: Message;
  delivery: Delivery;
}

export interface IntercomEvent {
  cursor: number;
  type: 'session' | 'group' | 'message' | 'delivery' | 'ask' | 'task' | 'workflow' | 'memory' | 'read';
  timestamp: number;
  sessionId?: string;
  groupId?: string;
  messageId?: string;
  taskId?: string;
  workflowId?: string;
  memoryId?: string;
  deliveryId?: string;
  state?: string;
  source?: string;
  detail?: string;
}

export interface EventsPage {
  events: IntercomEvent[];
  cursor: number;
  reset: boolean;
}

const membership = {
  sessionIds: z.array(id).max(100).refine(ids => new Set(ids).size === ids.length),
  expectedMembershipVersions: z.record(id, z.number().int().positive()).optional(),
  operationId: id.optional(),
};
const none = z.object({});
const page = { after: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(200).optional() };
const discussion = { threadId: id.optional(), taskId: id.optional() };
function oneDiscussion(input: { threadId?: string; taskId?: string }) {
  return !(input.threadId && input.taskId);
}
const skills = z.array(z.string().trim().toLowerCase().min(1).max(40).regex(/^[^,\r\n]+$/)).max(16)
  .transform(tags => [...new Set(tags)].sort());
const historyFilters = {
  ...discussion,
  groupId: id.optional(), query: z.string().trim().min(1).max(256).optional(),
  before: z.number().int().positive().optional(), limit: page.limit,
};
const groupChange = z.object({ groupId: id, ...membership, sessionIds: membership.sessionIds.min(1) });
const taskFilters = z.object({
  groupId: id.optional(), taskId: id.optional(), state: taskState.optional(), before: historyFilters.before, limit: page.limit,
});
const taskText = z.string().trim().min(1).max(4096);
const memoryFilters = z.object({
  groupId: id.optional(), kind: memoryKind.optional(), query: historyFilters.query, before: historyFilters.before, limit: page.limit,
});
const saveMemory = z.object({
  groupId: id, kind: memoryKind, title: z.string().trim().min(1).max(200), text: taskText.optional(),
  taskId: id.optional(), clientRequestId: id.optional(),
}).strict().refine(v => v.kind === 'result' ? v.taskId && !v.text : v.text && !v.taskId,
  'Use only taskId for a completed result, or only text for a decision or finding');
const stepKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/);
const workflowTimeout = z.number().int().min(1000).max(86400000);
const modelUsage = z.object({
  modelCalls: z.number().int().min(0).max(1000000), inputTokens: z.number().int().min(0).max(1e12),
  outputTokens: z.number().int().min(0).max(1e12), costUsd: z.number().min(0).max(1e6),
}).strict();
const workflowBudget = z.object({
  maxDurationMs: workflowTimeout.optional(), maxModelCalls: z.number().int().positive().max(1000000).optional(),
  maxCostUsd: z.number().min(1e-9).max(1e6).optional(),
}).strict().refine(value => Object.values(value).some(limit => limit !== undefined), 'Choose at least one budget limit');
const launchOptions = {
  groupId: id, goal: taskText, budget: workflowBudget.optional(), clientRequestId: id.optional(),
  workerProfiles: z.array(stepKey).max(16).refine(names => new Set(names).size === names.length).optional(),
};
const templateFilters = z.object({ groupId: id.optional(), before: historyFilters.before, limit: page.limit });
const workflowStep = z.object({
  key: stepKey, title: z.string().trim().min(1).max(200), description: z.string().trim().min(1).max(2048).optional(),
  requiredSkills: skills.optional(), dependsOn: z.array(stepKey).max(11).optional(), timeoutMs: workflowTimeout.optional(),
  maxRetries: z.number().int().min(0).max(2).optional(),
  developmentProfile: stepKey.optional(),
  review: z.object({ requiredSkills: skills.optional(), maxRevisions: z.number().int().min(0).max(2).optional() }).strict().optional(),
}).strict();
const workflowSteps = z.array(workflowStep).min(1).max(12).superRefine((steps, ctx) => {
  const keys = new Set(steps.map(step => step.key));
  if (keys.size !== steps.length) return ctx.addIssue({ code: 'custom', message: 'Step keys must be unique' });
  for (const { key, dependsOn = [] } of steps) {
    if (new Set(dependsOn).size !== dependsOn.length || dependsOn.some(parent => !keys.has(parent))) {
      return ctx.addIssue({ code: 'custom', message: `Use distinct, existing dependency keys for ${key}` });
    }
  }
  // Allow forward references. A pass with no ready step leaves a dependency cycle.
  while (keys.size) {
    const size = keys.size;
    for (const step of steps) if (!step.dependsOn?.some(key => keys.has(key))) keys.delete(step.key);
    if (keys.size === size) return ctx.addIssue({ code: 'custom', message: 'Workflow dependencies contain a cycle' });
  }
});
const reassignment = z.object({ stepKey, attempt: z.number().int().positive(), assigneeId: id }).strict();
const cancelWorkflow = z.object({ workflowId: id, clientRequestId: id.optional() }).strict();
const reviseWorkflow = z.object({
  workflowId: id, revision: z.number().int().positive(), clientRequestId: id.optional(),
  addSteps: z.array(workflowStep).min(1).max(12).optional(),
  dependencies: z.array(z.object({ stepKey, dependsOn: z.array(stepKey).max(11) }).strict()).min(1).max(12)
    .refine(changes => new Set(changes.map(change => change.stepKey)).size === changes.length, 'Change each step once').optional(),
  reassign: reassignment.optional(),
}).strict().refine(v => v.addSteps || v.dependencies || v.reassign, 'Add steps, change dependencies or reassign a step');
const workflowFilters = z.object({
  groupId: id.optional(), workflowId: id.optional(), state: workflowState.optional(), before: historyFilters.before, limit: page.limit,
});
const updateTask = z.object({
  taskId: id, version: z.number().int().positive(), clientRequestId: id.optional(),
  action: z.enum(['claim', 'progress', 'submit', 'accept', 'return', 'fail', 'retry', 'schedule', 'cancel', 'handoff']),
  evidenceSummary: z.string().trim().min(1).max(2048).optional(),
  progress: z.number().int().min(0).max(99).optional(), note: taskText.optional(), result: taskText.optional(),
  checkpoint: z.string().trim().min(1).max(2048).optional(),
  assigneeId: id.optional(), usage: modelUsage.optional(),
}).refine(v => (v.action === 'progress') === (v.progress !== undefined), 'Only progress requires a percentage from 0 to 99')
  .refine(v => v.action === 'progress' || v.checkpoint === undefined, 'Only progress accepts a checkpoint')
  .refine(v => (v.action === 'submit') === (v.result !== undefined), 'Only submit requires a result')
  .refine(v => !v.usage || ['submit', 'fail', 'accept', 'return'].includes(v.action), 'Report usage on a result or verdict')
  .refine(v => ['retry', 'handoff'].includes(v.action) || !v.assigneeId, 'Only retry and handoff can select a new assignee')
  .refine(v => (v.action === 'handoff') === (v.evidenceSummary !== undefined), 'Only handoff requires an evidence summary')
  .refine(v => v.action !== 'handoff' || (v.assigneeId && v.note === undefined), 'Handoff requires an assignee and uses evidenceSummary for context')
  .refine(v => v.action !== 'schedule' || !v.note, 'Schedule takes no note')
  .refine(v => !['return', 'fail'].includes(v.action) || v.note, 'Include a note for return or fail');

export const operations = {
  status: none,
  listSessions: z.object({ groupId: id.optional(), online: z.boolean().optional() }),
  listGroups: none,
  createGroup: z.object({ name: label, ...membership }),
  moveGroup: groupChange,
  addGroupMembers: groupChange,
  removeGroupMembers: groupChange,
  listMessages: z.object({ ...historyFilters, view: z.enum(['asks', 'waiting', 'attention']).optional() })
    .refine(oneDiscussion, 'Choose either threadId or taskId'),
  getMessage: z.object({ messageId: id }),
  listTasks: taskFilters,
  listWorkflows: workflowFilters,
  dispatchWorkflow: z.object({
    groupId: id, goal: taskText, budget: workflowBudget.optional(), timeoutMs: workflowTimeout.default(1800000),
    assignments: z.array(z.object({ title: workflowStep.shape.title, requiredSkills: skills.optional(),
      assigneeId: id.optional() }).strict()).min(1).max(12), clientRequestId: id,
  }).strict(),
  reassignWorkflowStep: z.object({ workflowId: id, revision: reviseWorkflow.shape.revision, reassign: reassignment, clientRequestId: id }).strict(),
  reviewWorkflowStep: z.object({ taskId: id, version: updateTask.shape.version, action: z.enum(['accept', 'return']),
    note: taskText.optional(), clientRequestId: id }).strict()
    .refine(v => v.action !== 'return' || v.note, 'Include feedback when returning a result'),
  stopWorkflow: cancelWorkflow.extend({ clientRequestId: id }),
  listWorkflowTemplates: templateFilters,
  listMemories: memoryFilters,
  readEvents: z.object(page),
  join: identitySchema.extend({ protocolVersion: z.number().int(), serviceToken: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  sessionStatus: none,
  rename: z.object({ name: label }),
  listPeers: z.object({ includeOffline: z.boolean().optional() }),
  setCapabilities: z.object({ skills, capacity: z.number().int().min(0).max(32).default(1) }),
  recommend: z.object({ groupId: id, requiredSkills: skills.optional(), limit: z.number().int().min(1).max(100).optional() }),
  myGroups: none,
  send: z.object({ to: id, text, groupId: id.optional(), clientRequestId: id.optional(), queueIfOffline: z.boolean().optional() }),
  broadcast: z.object({ text, groupId: id.optional(), clientRequestId: id.optional(), ...discussion })
    .refine(oneDiscussion, 'Choose either threadId or taskId'),
  ask: z.object({ to: id, text, groupId: id.optional(), timeoutMs: z.number().int().min(1).max(600000).default(300000) }),
  reply: z.object({ replyTo: id, text, clientRequestId: id.optional() }),
  pending: none,
  tasks: taskFilters,
  createTask: z.object({ groupId: id, title: z.string().trim().min(1).max(200), description: taskText.optional(),
    requiredSkills: skills.optional(), autoAssign: z.boolean().optional(), assigneeId: id.optional(), clientRequestId: id.optional() })
    .refine(v => !v.autoAssign || !v.assigneeId, 'Choose either autoAssign or assigneeId'),
  updateTask,
  taskArtifact: z.object({ taskId: id }).strict(),
  workflows: workflowFilters,
  workerProfiles: z.object({ groupId: id }).strict(),
  workflowTemplates: templateFilters.extend({ groupId: id }).strict(),
  saveWorkflowTemplate: z.object({ workflowId: id, name: label, clientRequestId: id.optional() }).strict(),
  runWorkflowTemplate: z.object({ ...launchOptions, templateId: id }).strict(),
  createWorkflow: z.object({ ...launchOptions, steps: workflowSteps.optional(), timeoutMs: workflowTimeout.default(1800000) }).strict(),
  planWorkflow: z.object({ workflowId: id, steps: workflowSteps, usage: modelUsage.optional(), clientRequestId: id.optional() }).strict(),
  reviseWorkflow,
  cancelWorkflow,
  retryWorkflowStep: z.object({ workflowId: id, stepKey, attempt: z.number().int().positive(),
    assigneeId: id.optional(), clientRequestId: id.optional() }).strict(),
  saveMemory,
  memories: memoryFilters.extend({ groupId: id }),
  inbox: z.object({ groupId: id.optional(), before: historyFilters.before, limit: page.limit, unreadOnly: z.boolean().optional() }),
  markRead: z.object({ messageIds: z.array(id).min(1).max(200) }),
  history: z.object({ ...historyFilters, after: page.after, pendingOnly: z.boolean().optional() })
    .refine(oneDiscussion, 'Choose either threadId or taskId')
    .refine(input => input.before === undefined || input.after === undefined, 'Choose either before or after'),
  receipt: z.object({
    deliveryId: id,
    state: z.enum(['adapter_received', 'host_accepted', 'rejected', 'delivery_unknown']),
    source: id,
    detail: z.string().max(1024).optional(),
  }),
} as const;

export interface Results {
  status: { protocolVersion: number; onlineSessions: number; capabilities: string[]; dashboardUrl?: string };
  listSessions: Session[];
  listGroups: Group[];
  createGroup: MoveResult;
  moveGroup: MoveResult;
  addGroupMembers: MoveResult;
  removeGroupMembers: MoveResult;
  listMessages: { records: MessageRecord[]; nextBefore: number | null };
  getMessage: MessageRecord & { related?: Message };
  listTasks: { tasks: Task[]; nextBefore: number | null };
  listWorkflows: { workflows: Workflow[]; nextBefore: number | null };
  dispatchWorkflow: Workflow;
  reassignWorkflowStep: Workflow;
  reviewWorkflowStep: Task;
  stopWorkflow: Workflow;
  listWorkflowTemplates: { templates: WorkflowTemplate[]; nextBefore: number | null };
  listMemories: { memories: GroupMemory[]; nextBefore: number | null };
  readEvents: EventsPage;
  join: Session;
  sessionStatus: Session;
  rename: Session;
  listPeers: Session[];
  setCapabilities: Session;
  recommend: Candidate[];
  myGroups: Array<Omit<Group, 'members'>>;
  send: MessageRecord;
  broadcast: MessageRecord;
  ask: { request: Message; reply: Message };
  reply: MessageRecord;
  pending: Message[];
  history: HistoryPage;
  inbox: HistoryPage;
  markRead: { marked: number };
  tasks: Results['listTasks'];
  createTask: Task;
  updateTask: Task;
  taskArtifact: TaskArtifact;
  workflows: Results['listWorkflows'];
  workerProfiles: WorkerProfile[];
  workflowTemplates: Results['listWorkflowTemplates'];
  saveWorkflowTemplate: WorkflowTemplate;
  runWorkflowTemplate: Workflow;
  createWorkflow: Workflow;
  planWorkflow: Workflow;
  reviseWorkflow: Workflow;
  cancelWorkflow: Workflow;
  retryWorkflowStep: Workflow;
  saveMemory: GroupMemory;
  memories: Results['listMemories'];
  receipt: Delivery;
}

export const controlOperations = [
  'status', 'listSessions', 'listGroups', 'createGroup', 'moveGroup', 'addGroupMembers', 'removeGroupMembers',
  'listMessages', 'getMessage', 'listTasks', 'listWorkflows', 'listWorkflowTemplates', 'listMemories', 'readEvents',
  'dispatchWorkflow', 'reassignWorkflowStep', 'reviewWorkflowStep', 'stopWorkflow',
] as const;
export type ControlOperation = (typeof controlOperations)[number];
export type Operation = keyof typeof operations;
export type Input<K extends Operation> = z.input<(typeof operations)[K]>;
export type Parameters<K extends Operation> = z.output<(typeof operations)[K]>;
export type ReceiptInput = Input<'receipt'>;

export class IntercomError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = 'IntercomError';
  }
}

export function parseInput<K extends Operation>(operation: K, value: unknown): Parameters<K> {
  const result = operations[operation].safeParse(value);
  if (!result.success) {
    throw new IntercomError('INVALID_REQUEST', result.error.issues.map(issue =>
      `${issue.path.join('.') || operation}: ${issue.message}`).join(', '));
  }
  return result.data as Parameters<K>;
}

export function errorPayload(error: unknown) {
  return error instanceof IntercomError
    ? { code: error.code, message: error.message, details: error.details }
    : { code: 'INTERNAL_ERROR', message: 'Intercom could not complete the operation' };
}

export function formatIncoming({ message }: IncomingDelivery): string {
  const fromName = message.fromName.replace(/[\r\n]+/g, ' ');
  const late = message.kind === 'late_reply';
  const lines = [
    `[Intercom ${late ? 'late reply' : 'peer message'}] From ${fromName}`,
    `Message ID: ${message.id}`,
    `Sender ID: ${message.fromSessionId}`,
    `Group ID: ${message.groupIdAtAccept}`,
    `Kind: ${message.kind}`,
  ];
  if (message.kind === 'broadcast') {
    lines.push(message.taskId ? `Task ID: ${message.taskId}` : `Thread ID: ${message.threadId ?? message.id}`);
  }
  if (late) lines.push(`In reply to ask: ${message.replyTo}`);
  if (message.kind === 'ask') lines.push(`Reply with the Intercom reply tool using message ID ${message.id}.`);
  return `${lines.join('\n')}\n\n${message.text}`;
}
