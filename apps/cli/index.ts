#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { callAgyBridge } from '../../packages/adapters/agy/bridge.js';
import { isAgyCommand } from '../../packages/adapters/agy/session.js';
import { CodexHost } from '../../packages/adapters/codex/host.js';
import { errorPayload, IntercomError, parseInput, type Results } from '../../packages/sdk/index.js';
import { createLocalControlSdk } from '../../packages/sdk/node.js';

const help = `Usage: intercom [--json] <command>

Daemon and management
  daemon start | status
  status
  sessions list [--group GROUP_ID] [--online | --offline]
  group list
  group create NAME [SESSION_ID ...] [--expected SESSION_ID=VERSION ...] [--operation-id ID]
  group move GROUP_ID SESSION_ID ... [--expected SESSION_ID=VERSION ...] [--operation-id ID]
  group add | remove GROUP_ID SESSION_ID ... [--expected SESSION_ID=VERSION ...] [--operation-id ID]
  messages [list] [--group GROUP_ID] [--thread MESSAGE_ID | --task-id TASK_ID] [--query TEXT] [--view asks|waiting|attention] [--before CURSOR] [--limit COUNT]
  messages get MESSAGE_ID
  tasks [list] [--group GROUP_ID] [--state STATE] [--task-id TASK_ID] [--before CURSOR] [--limit COUNT]
  workflows [list] [--group GROUP_ID] [--state STATE] [--workflow-id WORKFLOW_ID] [--before CURSOR] [--limit COUNT]
  workflow-templates [list] [--group GROUP_ID] [--before CURSOR] [--limit COUNT]
  memories [list] [--group GROUP_ID] [--kind decision|finding|result] [--query TEXT] [--before CURSOR] [--limit COUNT]

Run from Antigravity's run_command
  agy join [NAME | --name NAME]
  agy list [--include-offline]
  agy groups | status | pending
  agy capabilities --skills TAG,TAG [--capacity N]
    Use --skills '' to clear skills. Capacity defaults to 1, accepts 0–32, and pauses automatic assignment at 0.
  agy recommend --group GROUP_ID [--skills TAG,TAG] [--limit COUNT]
  agy tasks [--group GROUP_ID] [--state STATE] [--task-id TASK_ID] [--before CURSOR] [--limit COUNT]
  agy create-task TITLE --group GROUP_ID [--description TEXT] [--skills TAG,TAG] [--assignee SESSION_ID | --auto-assign] [--client-request-id ID]
  agy update-task TASK_ID ACTION --version N [--progress N] [--checkpoint TEXT] [--note TEXT] [--result TEXT] [--assignee SESSION_ID] [--usage JSON] [--client-request-id ID]
    Actions: claim, progress (--progress 0–99), submit (--result), accept, return (--note), fail (--note), retry (optional --assignee), cancel
    Only progress on an in_progress task accepts --checkpoint for handoff notes or deliverable references.
  agy update-task TASK_ID schedule --version N [--client-request-id ID]
    Automatically assign an open or failed task you created to an available peer with all required skills.
  agy update-task TASK_ID handoff --version N --assignee SESSION_ID --evidence-summary TEXT [--client-request-id ID]
    Transfer a task with a recorded checkpoint. The recipient reads the context with tasks --task-id TASK_ID and claims it.
  agy task-artifact TASK_ID
    Read baseCommit and patch when artifactAvailable is true, or use the workflow step's artifactTaskId.
  agy workflows [--group GROUP_ID] [--state STATE] [--workflow-id WORKFLOW_ID] [--before CURSOR] [--limit COUNT]
  agy worker-profiles --group GROUP_ID
  agy workflow-templates --group GROUP_ID [--before CURSOR] [--limit COUNT]
  agy save-workflow-template WORKFLOW_ID NAME [--client-request-id ID]
  agy run-workflow-template TEMPLATE_ID GOAL --group GROUP_ID [--worker-profiles NAME,NAME] [--budget JSON] [--client-request-id ID]
  agy create-workflow GOAL --group GROUP_ID [--steps JSON] [--timeout-ms N] [--worker-profiles NAME,NAME] [--budget JSON] [--client-request-id ID]
  agy plan-workflow WORKFLOW_ID --steps JSON [--usage JSON] [--client-request-id ID]
  agy revise-workflow WORKFLOW_ID --revision N [--add-steps JSON] [--dependencies JSON] [--reassign JSON] [--client-request-id ID]
    Use the current workflow revision. Pass new steps in the --steps format, dependencies as an array of
    {stepKey, dependsOn} or a reassignment as {stepKey, attempt, assigneeId} using the current attempt.
  agy cancel-workflow WORKFLOW_ID [--client-request-id ID]
  agy retry-workflow-step WORKFLOW_ID STEP_KEY --attempt NUMBER [--assignee SESSION_ID] [--client-request-id ID]
    Pass --steps as a JSON array of 1–12 steps with unique keys, titles and optional requiredSkills.
    List prerequisite keys in dependsOn. Omit --steps on creation to receive a planning request.
    Submit completes a step unless it requests review, e.g. "review":{"requiredSkills":["review"],"maxRevisions":1}.
    Only the assigned reviewer can accept or return with --note for a new attempt. maxRevisions is 0–2 (default 1).
    Per-step maxRetries (0–2, default 0) enables automatic retries on worker failure or timeout only.
    Disconnects and group removals never trigger automatic retries. Each step allows three attempts including revisions.
    --worker-profiles enables named profiles. Standard profiles provide fallback when no eligible peer is available.
    For development jobs, set developmentProfile on the step and enable that name in --worker-profiles.
    Development profiles never serve as fallback workers.
    --budget limits the whole run with maxDurationMs, maxModelCalls or maxCostUsd.
    For planning and workflow submit, fail, accept or return, --usage reports the delta for that action as JSON
    with modelCalls, inputTokens, outputTokens and costUsd. Call or cost limits require usage.
    Only the creator can plan, revise, cancel or retry manually. Use the current attempt for failed or timed_out steps or
    an offline worker, regardless of maxRetries.
    The replacement must be online with all required skills and free capacity. Omit --assignee for automatic selection.
  agy save-memory TITLE --group GROUP_ID --kind decision|finding|result [--text TEXT | --task TASK_ID] [--client-request-id ID]
    Everyone in the group can read the memory. Use --text for a decision or finding and --task for a completed task's result.
  agy memories --group GROUP_ID [--kind decision|finding|result] [--query TEXT] [--before CURSOR] [--limit COUNT]
  agy inbox [--group GROUP_ID] [--all] [--before CURSOR] [--limit COUNT]
  agy mark-read MESSAGE_ID ...
  agy history [--group GROUP_ID] [--thread MESSAGE_ID | --task-id TASK_ID] [--query TEXT] [--pending-only] [--after CURSOR | --before CURSOR] [--limit COUNT]
  agy send TO TEXT [--group GROUP_ID] [--queue-if-offline] [--client-request-id ID]
  agy ask TO TEXT [--group GROUP_ID] [--timeout-ms MILLISECONDS]
  agy reply MESSAGE_ID TEXT [--client-request-id ID]
  agy broadcast TEXT [--group GROUP_ID] [--thread MESSAGE_ID | --task-id TASK_ID] [--client-request-id ID]

For discussions, use --thread with any broadcast message ID or --task-id with a task ID.
The discussion determines the group. If supplied, --group must match.

Run from a joined Codex thread’s shell tool
  codex send TO TEXT [--group GROUP_ID] [--queue-if-offline] [--client-request-id ID]

--json prints exactly one JSON response with ok and result or error.
Exit status: 0 success, 1 operation failed, 2 invalid input, 3 unavailable or not joined,
4 timeout, 130 cancelled.`;

const options = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  group: { type: 'string' },
  online: { type: 'boolean' },
  offline: { type: 'boolean' },
  'include-offline': { type: 'boolean' },
  'queue-if-offline': { type: 'boolean' },
  all: { type: 'boolean' },
  state: { type: 'string' },
  'task-id': { type: 'string' },
  'workflow-id': { type: 'string' },
  steps: { type: 'string' },
  revision: { type: 'string' },
  'add-steps': { type: 'string' },
  dependencies: { type: 'string' },
  reassign: { type: 'string' },
  'worker-profiles': { type: 'string' },
  budget: { type: 'string' },
  usage: { type: 'string' },
  attempt: { type: 'string' },
  kind: { type: 'string' },
  text: { type: 'string' },
  task: { type: 'string' },
  thread: { type: 'string' },
  skills: { type: 'string' },
  capacity: { type: 'string' },
  'auto-assign': { type: 'boolean' },
  description: { type: 'string' },
  assignee: { type: 'string' },
  version: { type: 'string' },
  progress: { type: 'string' },
  checkpoint: { type: 'string' },
  note: { type: 'string' },
  result: { type: 'string' },
  expected: { type: 'string', multiple: true },
  'operation-id': { type: 'string' },
  'client-request-id': { type: 'string' },
  'evidence-summary': { type: 'string' },
  'timeout-ms': { type: 'string' },
  name: { type: 'string' },
  before: { type: 'string' },
  after: { type: 'string' },
  query: { type: 'string' },
  view: { type: 'string' },
  'pending-only': { type: 'boolean' },
  limit: { type: 'string' },
} as const;

type Value = Results[keyof Results] | { help: string };

function integer(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return;
  const number = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number)) {
    throw new IntercomError('INVALID_REQUEST', `${name} must be a whole number`);
  }
  return number;
}

function jsonOption(raw: string | undefined, name: string): unknown {
  if (raw === undefined) return;
  try { return JSON.parse(raw); } catch {
    throw new IntercomError('INVALID_REQUEST', `${name} must be valid JSON`);
  }
}

async function daemonStart(signal: AbortSignal): Promise<Results['status']> {
  try { return await createLocalControlSdk().status(); } catch (error) {
    if (error instanceof IntercomError && error.code !== 'UNAVAILABLE') throw error;
  }
  signal.throwIfAborted();
  const entry = fileURLToPath(new URL('../daemon/index.js', import.meta.url));
  const child = spawn(process.execPath, [entry], { detached: true, stdio: 'ignore' });
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  child.unref();
  const deadline = Date.now() + 5000;
  while (!spawnError && Date.now() < deadline) {
    await delay(75, undefined, { signal });
    try { return await createLocalControlSdk().status(); } catch (error) {
      if (error instanceof IntercomError && error.code !== 'UNAVAILABLE') throw error;
    }
  }
  throw new IntercomError('UNAVAILABLE', 'Could not start the local Intercom daemon');
}

async function run(argv: string[], signal: AbortSignal): Promise<Value> {
  let parsed;
  try { parsed = parseArgs({ args: argv, options, allowPositionals: true }); } catch (error) {
    throw new IntercomError('INVALID_REQUEST', error instanceof Error ? error.message : 'Invalid command line');
  }
  const { positionals: [root, ...rest], values } = parsed;
  if (values.help) return { help };
  function allow(...flags: (keyof typeof options)[]): void {
    for (const name of Object.keys(values)) {
      if (name !== 'json' && !flags.some(flag => flag === name)) {
        throw new IntercomError('INVALID_REQUEST', `--${name} is not valid for this command`);
      }
    }
  }
  function count(args: string[], min: number, max = min): void {
    if (args.length < min || args.length > max) {
      throw new IntercomError('INVALID_REQUEST', 'Unexpected number of arguments. Run intercom --help for usage.');
    }
  }
  function sendInput(args: string[]) {
    allow('group', 'queue-if-offline', 'client-request-id');
    count(args, 2);
    return {
      to: args[0]!, text: args[1]!, groupId: values.group,
      queueIfOffline: values['queue-if-offline'], clientRequestId: values['client-request-id'],
    };
  }
  function skills() {
    return values.skills === '' ? [] : values.skills?.split(',');
  }
  function taskFilters(args: string[]) {
    allow('group', 'state', 'task-id', 'before', 'limit');
    count(args, 0);
    return {
      groupId: values.group, state: values.state, taskId: values['task-id'],
      before: integer(values.before, '--before'), limit: integer(values.limit, '--limit'),
    };
  }
  function workflowFilters(args: string[]) {
    allow('group', 'state', 'workflow-id', 'before', 'limit');
    count(args, 0);
    return {
      groupId: values.group, state: values.state, workflowId: values['workflow-id'],
      before: integer(values.before, '--before'), limit: integer(values.limit, '--limit'),
    };
  }
  function templateFilters(args: string[]) {
    allow('group', 'before', 'limit');
    count(args, 0);
    return { groupId: values.group, before: integer(values.before, '--before'), limit: integer(values.limit, '--limit') };
  }
  function workflowOptions() {
    return {
      groupId: values.group, workerProfiles: values['worker-profiles']?.split(','),
      budget: jsonOption(values.budget, '--budget'), clientRequestId: values['client-request-id'],
    };
  }
  function memoryFilters(args: string[]) {
    allow('group', 'kind', 'query', 'before', 'limit');
    count(args, 0);
    return {
      groupId: values.group, kind: values.kind, query: values.query,
      before: integer(values.before, '--before'), limit: integer(values.limit, '--limit'),
    };
  }

  if (!root) {
    allow();
    return { help };
  }
  const [child, ...args] = rest;
  if (root === 'codex' && child === 'send') {
    return CodexHost.sendFromShell(sendInput(args), signal);
  }
  if (root === 'agy') {
    if (!isAgyCommand(child)) throw new IntercomError('INVALID_REQUEST', 'Unknown AGY command. Run intercom --help for usage.');
    let input: Record<string, unknown>;
    switch (child) {
      case 'join':
        allow('name');
        count(args, 0, values.name === undefined ? 1 : 0);
        input = { name: values.name ?? args[0] };
        break;
      case 'list':
        allow('include-offline');
        count(args, 0);
        input = { includeOffline: values['include-offline'] };
        break;
      case 'send':
        input = sendInput(args);
        break;
      case 'capabilities':
        allow('skills', 'capacity');
        count(args, 0);
        if (values.skills === undefined) throw new IntercomError('INVALID_REQUEST', 'capabilities requires --skills');
        input = { skills: skills(), capacity: integer(values.capacity, '--capacity') };
        break;
      case 'recommend':
        allow('group', 'skills', 'limit');
        count(args, 0);
        if (!values.group) throw new IntercomError('INVALID_REQUEST', 'recommend requires --group');
        input = { groupId: values.group, requiredSkills: skills(), limit: integer(values.limit, '--limit') };
        break;
      case 'tasks':
        input = taskFilters(args);
        break;
      case 'create-task':
        allow('group', 'description', 'skills', 'assignee', 'auto-assign', 'client-request-id');
        count(args, 1);
        if (!values.group) throw new IntercomError('INVALID_REQUEST', 'create-task requires --group');
        input = {
          title: args[0], groupId: values.group, description: values.description,
          requiredSkills: skills(), autoAssign: values['auto-assign'],
          assigneeId: values.assignee, clientRequestId: values['client-request-id'],
        };
        break;
      case 'update-task':
        allow('version', 'progress', 'checkpoint', 'note', 'result', 'assignee', 'usage', 'client-request-id', 'evidence-summary');
        count(args, 2);
        if (!values.version) throw new IntercomError('INVALID_REQUEST', 'update-task requires --version');
        input = {
          taskId: args[0], action: args[1], version: integer(values.version, '--version'),
          progress: integer(values.progress, '--progress'), checkpoint: values.checkpoint, note: values.note, result: values.result,
          usage: jsonOption(values.usage, '--usage'), evidenceSummary: values['evidence-summary'],
          assigneeId: values.assignee, clientRequestId: values['client-request-id'],
        };
        break;
      case 'task-artifact':
        allow();
        count(args, 1);
        input = { taskId: args[0] };
        break;
      case 'workflows':
        input = workflowFilters(args);
        break;
      case 'worker-profiles':
        allow('group');
        count(args, 0);
        if (!values.group) throw new IntercomError('INVALID_REQUEST', 'worker-profiles requires --group');
        input = { groupId: values.group };
        break;
      case 'workflow-templates':
        input = templateFilters(args);
        if (!values.group) throw new IntercomError('INVALID_REQUEST', 'workflow-templates requires --group');
        break;
      case 'save-workflow-template':
        allow('client-request-id');
        count(args, 2);
        input = { workflowId: args[0], name: args[1], clientRequestId: values['client-request-id'] };
        break;
      case 'run-workflow-template':
        allow('group', 'worker-profiles', 'budget', 'client-request-id');
        count(args, 2);
        if (!values.group) throw new IntercomError('INVALID_REQUEST', 'run-workflow-template requires --group');
        input = { templateId: args[0], goal: args[1], ...workflowOptions() };
        break;
      case 'create-workflow':
        allow('group', 'steps', 'timeout-ms', 'worker-profiles', 'budget', 'client-request-id');
        count(args, 1);
        if (!values.group) throw new IntercomError('INVALID_REQUEST', 'create-workflow requires --group');
        input = {
          goal: args[0], steps: jsonOption(values.steps, '--steps'),
          timeoutMs: integer(values['timeout-ms'], '--timeout-ms'), ...workflowOptions(),
        };
        break;
      case 'plan-workflow':
        allow('steps', 'usage', 'client-request-id');
        count(args, 1);
        if (values.steps === undefined) throw new IntercomError('INVALID_REQUEST', 'plan-workflow requires --steps');
        input = {
          workflowId: args[0], steps: jsonOption(values.steps, '--steps'),
          usage: jsonOption(values.usage, '--usage'), clientRequestId: values['client-request-id'],
        };
        break;
      case 'revise-workflow':
        allow('revision', 'add-steps', 'dependencies', 'reassign', 'client-request-id');
        count(args, 1);
        if (!values.revision) throw new IntercomError('INVALID_REQUEST', 'revise-workflow requires --revision');
        input = {
          workflowId: args[0], revision: integer(values.revision, '--revision'),
          addSteps: jsonOption(values['add-steps'], '--add-steps'), dependencies: jsonOption(values.dependencies, '--dependencies'),
          reassign: jsonOption(values.reassign, '--reassign'), clientRequestId: values['client-request-id'],
        };
        break;
      case 'cancel-workflow':
        allow('client-request-id');
        count(args, 1);
        input = { workflowId: args[0], clientRequestId: values['client-request-id'] };
        break;
      case 'retry-workflow-step':
        allow('attempt', 'assignee', 'client-request-id');
        count(args, 2);
        if (!values.attempt) throw new IntercomError('INVALID_REQUEST', 'retry-workflow-step requires --attempt');
        input = {
          workflowId: args[0], stepKey: args[1], attempt: integer(values.attempt, '--attempt'),
          assigneeId: values.assignee, clientRequestId: values['client-request-id'],
        };
        break;
      case 'save-memory':
        allow('group', 'kind', 'text', 'task', 'client-request-id');
        count(args, 1);
        if (!values.group || !values.kind) throw new IntercomError('INVALID_REQUEST', 'save-memory requires --group and --kind');
        input = {
          title: args[0], groupId: values.group, kind: values.kind, clientRequestId: values['client-request-id'],
        };
        if (values.text !== undefined) input.text = values.text;
        if (values.task !== undefined) input.taskId = values.task;
        break;
      case 'memories':
        input = memoryFilters(args);
        if (!values.group) throw new IntercomError('INVALID_REQUEST', 'memories requires --group');
        break;
      case 'inbox':
        allow('group', 'all', 'before', 'limit');
        count(args, 0);
        input = {
          groupId: values.group, unreadOnly: !values.all,
          before: integer(values.before, '--before'), limit: integer(values.limit, '--limit'),
        };
        break;
      case 'mark-read':
        allow();
        count(args, 1, Infinity);
        input = { messageIds: args };
        break;
      case 'history':
        allow('group', 'thread', 'task-id', 'query', 'pending-only', 'before', 'after', 'limit');
        count(args, 0);
        input = {
          groupId: values.group, query: values.query, pendingOnly: values['pending-only'],
          threadId: values.thread, taskId: values['task-id'],
          before: integer(values.before, '--before'), after: integer(values.after, '--after'), limit: integer(values.limit, '--limit'),
        };
        break;
      case 'ask':
        allow('group', 'timeout-ms');
        count(args, 2);
        input = { to: args[0], text: args[1], groupId: values.group, timeoutMs: integer(values['timeout-ms'], '--timeout-ms') };
        break;
      case 'reply':
        allow('client-request-id');
        count(args, 2);
        input = { replyTo: args[0], text: args[1], clientRequestId: values['client-request-id'] };
        break;
      case 'broadcast':
        allow('group', 'thread', 'task-id', 'client-request-id');
        count(args, 1);
        input = {
          text: args[0], groupId: values.group, threadId: values.thread, taskId: values['task-id'],
          clientRequestId: values['client-request-id'],
        };
        break;
      default:
        allow();
        count(args, 0);
        input = {};
    }
    return await callAgyBridge(child, input, { signal });
  }

  if (root === 'daemon' && child === 'start') {
    allow();
    count(args, 0);
    return daemonStart(signal);
  }
  if (root === 'status' || (root === 'daemon' && child === 'status')) {
    allow();
    count(root === 'daemon' ? args : rest, 0);
    return createLocalControlSdk().status();
  }
  if (root === 'list' || (root === 'sessions' && child === 'list')) {
    allow('group', 'online', 'offline');
    count(root === 'sessions' ? args : rest, 0);
    if (values.online && values.offline) throw new IntercomError('INVALID_REQUEST', 'Choose either --online or --offline');
    return createLocalControlSdk().listSessions({ groupId: values.group, online: values.offline ? false : values.online });
  }
  if ((root === 'group' || root === 'groups') && child === 'list') {
    allow();
    count(args, 0);
    return createLocalControlSdk().listGroups();
  }
  if ((root === 'group' || root === 'groups') && (child === 'create' || child === 'move' || child === 'add' || child === 'remove')) {
    allow('expected', 'operation-id');
    count(args, child === 'create' ? 1 : 2, 101);
    const [destination, ...sessionIds] = args;
    const expected: [string, number][] = [];
    for (const value of values.expected ?? []) {
      const separator = value.lastIndexOf('=');
      const version = separator > 0 ? integer(value.slice(separator + 1), '--expected version') : undefined;
      if (!version) throw new IntercomError('INVALID_REQUEST', '--expected requires SESSION_ID=VERSION');
      expected.push([value.slice(0, separator), version]);
    }
    const membership = {
      sessionIds,
      expectedMembershipVersions: expected.length ? Object.fromEntries(expected) : undefined,
      operationId: values['operation-id'],
    };
    const sdk = createLocalControlSdk();
    if (child === 'create') return sdk.createGroup({ ...membership, name: destination! });
    const input = { ...membership, groupId: destination! };
    if (child === 'add') return sdk.addGroupMembers(input);
    if (child === 'remove') return sdk.removeGroupMembers(input);
    return sdk.moveGroup(input);
  }
  if (root === 'tasks' && (child === undefined || child === 'list')) {
    const input = parseInput('listTasks', taskFilters(args));
    return createLocalControlSdk().listTasks(input);
  }
  if (root === 'workflows' && (child === undefined || child === 'list')) {
    const input = parseInput('listWorkflows', workflowFilters(args));
    return createLocalControlSdk().listWorkflows(input);
  }
  if (root === 'workflow-templates' && (child === undefined || child === 'list')) {
    const input = parseInput('listWorkflowTemplates', templateFilters(args));
    return createLocalControlSdk().listWorkflowTemplates(input, signal);
  }
  if (root === 'memories' && (child === undefined || child === 'list')) {
    const input = parseInput('listMemories', memoryFilters(args));
    return createLocalControlSdk().listMemories(input);
  }
  if (root === 'messages' && (child === undefined || child === 'list')) {
    allow('group', 'thread', 'task-id', 'query', 'view', 'before', 'limit');
    count(args, 0);
    const input = parseInput('listMessages', {
      groupId: values.group, query: values.query, view: values.view,
      threadId: values.thread, taskId: values['task-id'],
      before: integer(values.before, '--before'), limit: integer(values.limit, '--limit'),
    });
    return createLocalControlSdk().listMessages(input);
  }
  if (root === 'messages' && child === 'get') {
    allow();
    count(args, 1);
    return createLocalControlSdk().getMessage({ messageId: args[0]! });
  }
  throw new IntercomError('INVALID_REQUEST', 'Unknown command. Run intercom --help for usage.');
}

function availability(session: Results['recommend'][number]): string {
  return `${session.activeTasks}/${session.capacity} active\t${JSON.stringify(session.skills)}`;
}

function human(value: Value): string {
  if ('help' in value) return value.help;
  if (Array.isArray(value)) {
    if (!value.length) return 'No results.';
    return value.map(row => {
      if ('adapterKind' in row) {
        const identity = `${row.id}\t${JSON.stringify(row.name)}\t${row.adapterKind}`;
        if (!('online' in row)) return `${identity}\t${availability(row)}`;
        return `${identity}\t${(row.groupIds ?? [row.groupId]).join(', ')}\t${row.online ? 'online' : 'offline'}\t${availability(row)}`;
      }
      if ('concurrency' in row) {
        return `${JSON.stringify(row.name)}\t${row.remote ? 'remote' : 'local'}${row.development ? ' development' : ''}\t${row.active}/${row.concurrency} active\t${JSON.stringify(row.skills)}`;
      }
      if ('members' in row) return `${row.id}\t${JSON.stringify(row.name)}\t${row.members.length} members`;
      if ('version' in row) return `${row.id}\t${JSON.stringify(row.name)}`;
      return `${row.id}\t${JSON.stringify(row.fromName)}\t${JSON.stringify(row.text)}`;
    }).join('\n');
  }
  if ('onlineSessions' in value) {
    const status = `Intercom protocol v${value.protocolVersion}, ${value.onlineSessions} online session(s)`;
    return value.dashboardUrl ? `${status}\nDashboard ${value.dashboardUrl}` : status;
  }
  if ('adapterKind' in value) return `${JSON.stringify(value.name)} (${value.id}) is ${value.online ? 'online' : 'offline'} in ${(value.groupIds ?? [value.groupId]).join(', ')}\t${availability(value)}`;
  return JSON.stringify(value, null, 2);
}

const argv = process.argv.slice(2);
const endFlags = argv.indexOf('--');
const json = argv.slice(0, endFlags < 0 ? argv.length : endFlags).includes('--json');
const controller = new AbortController();
const cancel = () => controller.abort();
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
try {
  const result = await run(argv, controller.signal);
  console.log(json ? JSON.stringify({ ok: true, result }) : human(result));
} catch (error) {
  const failure = controller.signal.aborted ? new IntercomError('CANCELLED', 'Intercom command cancelled') : error;
  const payload = errorPayload(failure);
  if (json) console.log(JSON.stringify({ ok: false, error: payload }));
  else console.error(`${payload.code} ${payload.message}`);
  switch (payload.code) {
    case 'INVALID_REQUEST':
    case 'CODEX_CONTEXT_REQUIRED':
    case 'AGY_CONTEXT_REQUIRED':
    case 'AGY_INVALID_CONTEXT':
    case 'AGY_SUBAGENT': process.exitCode = 2; break;
    case 'UNAVAILABLE':
    case 'NOT_JOINED':
    case 'AGY_HOST_GONE':
    case 'AGY_CONVERSATION_GONE': process.exitCode = 3; break;
    case 'TIMEOUT':
    case 'TIMED_OUT':
    case 'ASK_TIMEOUT': process.exitCode = 4; break;
    case 'CANCELLED': process.exitCode = 130; break;
    default: process.exitCode = 1;
  }
} finally {
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
}
