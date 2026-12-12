import {
  IntercomError, parseInput, protocolVersion,
  type ControlOperation, type EventsPage, type IncomingDelivery, type Input, type NativeIdentity,
  type Operation, type Results,
} from '../protocol/index.js';
export * from '../protocol/index.js';

export interface Transport {
  request<K extends Operation>(operation: K, input: unknown, signal?: AbortSignal): Promise<Results[K]>;
  events?(after: number | undefined, signal: AbortSignal): AsyncIterable<EventsPage>;
}

export interface ControlSdk {
  status(): Promise<Results['status']>;
  listSessions(input?: Input<'listSessions'>): Promise<Results['listSessions']>;
  listGroups(): Promise<Results['listGroups']>;
  createGroup(input: Input<'createGroup'>): Promise<Results['createGroup']>;
  moveGroup(input: Input<'moveGroup'>): Promise<Results['moveGroup']>;
  addGroupMembers(input: Input<'addGroupMembers'>): Promise<Results['addGroupMembers']>;
  removeGroupMembers(input: Input<'removeGroupMembers'>): Promise<Results['removeGroupMembers']>;
  listMessages(input?: Input<'listMessages'>): Promise<Results['listMessages']>;
  getMessage(input: Input<'getMessage'>, signal?: AbortSignal): Promise<Results['getMessage']>;
  listTasks(input?: Input<'listTasks'>): Promise<Results['listTasks']>;
  listWorkflows(input?: Input<'listWorkflows'>): Promise<Results['listWorkflows']>;
  dispatchWorkflow(input: Input<'dispatchWorkflow'>): Promise<Results['dispatchWorkflow']>;
  reassignWorkflowStep(input: Input<'reassignWorkflowStep'>): Promise<Results['reassignWorkflowStep']>;
  reviewWorkflowStep(input: Input<'reviewWorkflowStep'>): Promise<Results['reviewWorkflowStep']>;
  stopWorkflow(input: Input<'stopWorkflow'>): Promise<Results['stopWorkflow']>;
  listWorkflowTemplates(input?: Input<'listWorkflowTemplates'>, signal?: AbortSignal): Promise<Results['listWorkflowTemplates']>;
  listMemories(input?: Input<'listMemories'>): Promise<Results['listMemories']>;
  readEvents(input?: Input<'readEvents'>): Promise<EventsPage>;
  events(after: number | undefined, signal: AbortSignal): AsyncIterable<EventsPage>;
}

export function createSdk(transport: Transport): ControlSdk {
  const call = <K extends ControlOperation>(op: K, input: Input<K>, signal?: AbortSignal) =>
    transport.request(op, parseInput(op, input), signal);
  return {
    status: () => call('status', {}),
    listSessions: (input: Input<'listSessions'> = {}) => call('listSessions', input),
    listGroups: () => call('listGroups', {}),
    createGroup: (input: Input<'createGroup'>) => call('createGroup', input),
    moveGroup: (input: Input<'moveGroup'>) => call('moveGroup', input),
    addGroupMembers: input => call('addGroupMembers', input),
    removeGroupMembers: input => call('removeGroupMembers', input),
    listMessages: (input: Input<'listMessages'> = {}) => call('listMessages', input),
    getMessage: (input, signal) => call('getMessage', input, signal),
    listTasks: (input = {}) => call('listTasks', input),
    listWorkflows: (input = {}) => call('listWorkflows', input),
    dispatchWorkflow: input => call('dispatchWorkflow', input),
    reassignWorkflowStep: input => call('reassignWorkflowStep', input),
    reviewWorkflowStep: input => call('reviewWorkflowStep', input),
    stopWorkflow: input => call('stopWorkflow', input),
    listWorkflowTemplates: (input = {}, signal) => call('listWorkflowTemplates', input, signal),
    listMemories: (input = {}) => call('listMemories', input),
    readEvents: (input: Input<'readEvents'> = {}) => call('readEvents', input),
    events: (after: number | undefined, signal: AbortSignal) => {
      if (!transport.events) throw new IntercomError('UNSUPPORTED', 'This transport cannot subscribe to events');
      return transport.events(after, signal);
    },
  };
}

export interface SessionSdk {
  join(identity: NativeIdentity, serviceToken?: string, signal?: AbortSignal): Promise<Results['join']>;
  sessionStatus(): Promise<Results['sessionStatus']>;
  rename(input: Input<'rename'>): Promise<Results['rename']>;
  listPeers(signal?: AbortSignal, input?: Input<'listPeers'>): Promise<Results['listPeers']>;
  myGroups(): Promise<Results['myGroups']>;
  send(input: Input<'send'>, signal?: AbortSignal): Promise<Results['send']>;
  broadcast(input: Input<'broadcast'>): Promise<Results['broadcast']>;
  ask(input: Input<'ask'>, signal?: AbortSignal): Promise<Results['ask']>;
  reply(input: Input<'reply'>, signal?: AbortSignal): Promise<Results['reply']>;
  pending(): Promise<Results['pending']>;
  history(input?: Input<'history'>, signal?: AbortSignal): Promise<Results['history']>;
  inbox(input?: Input<'inbox'>, signal?: AbortSignal): Promise<Results['inbox']>;
  markRead(input: Input<'markRead'>, signal?: AbortSignal): Promise<Results['markRead']>;
  tasks(input?: Input<'tasks'>, signal?: AbortSignal): Promise<Results['tasks']>;
  createTask(input: Input<'createTask'>, signal?: AbortSignal): Promise<Results['createTask']>;
  updateTask(input: Input<'updateTask'>, signal?: AbortSignal): Promise<Results['updateTask']>;
  taskArtifact(input: Input<'taskArtifact'>, signal?: AbortSignal): Promise<Results['taskArtifact']>;
  workflows(input?: Input<'workflows'>, signal?: AbortSignal): Promise<Results['workflows']>;
  workerProfiles(input: Input<'workerProfiles'>, signal?: AbortSignal): Promise<Results['workerProfiles']>;
  workflowTemplates(input: Input<'workflowTemplates'>, signal?: AbortSignal): Promise<Results['workflowTemplates']>;
  saveWorkflowTemplate(input: Input<'saveWorkflowTemplate'>, signal?: AbortSignal): Promise<Results['saveWorkflowTemplate']>;
  runWorkflowTemplate(input: Input<'runWorkflowTemplate'>, signal?: AbortSignal): Promise<Results['runWorkflowTemplate']>;
  createWorkflow(input: Input<'createWorkflow'>, signal?: AbortSignal): Promise<Results['createWorkflow']>;
  planWorkflow(input: Input<'planWorkflow'>, signal?: AbortSignal): Promise<Results['planWorkflow']>;
  reviseWorkflow(input: Input<'reviseWorkflow'>, signal?: AbortSignal): Promise<Results['reviseWorkflow']>;
  cancelWorkflow(input: Input<'cancelWorkflow'>, signal?: AbortSignal): Promise<Results['cancelWorkflow']>;
  retryWorkflowStep(input: Input<'retryWorkflowStep'>, signal?: AbortSignal): Promise<Results['retryWorkflowStep']>;
  saveMemory(input: Input<'saveMemory'>, signal?: AbortSignal): Promise<Results['saveMemory']>;
  memories(input: Input<'memories'>, signal?: AbortSignal): Promise<Results['memories']>;
  setCapabilities(input: Input<'setCapabilities'>, signal?: AbortSignal): Promise<Results['setCapabilities']>;
  recommend(input: Input<'recommend'>, signal?: AbortSignal): Promise<Results['recommend']>;
  receipt(input: Input<'receipt'>, signal?: AbortSignal): Promise<Results['receipt']>;
}

export function createSessionSdk(transport: Transport): SessionSdk {
  const call = <K extends Exclude<Operation, ControlOperation>>(op: K, input: Input<K>, signal?: AbortSignal) =>
    transport.request(op, parseInput(op, input), signal);
  return {
    join: (identity, serviceToken, signal) => call('join', { ...identity, protocolVersion, serviceToken }, signal),
    sessionStatus: () => call('sessionStatus', {}),
    rename: (input: Input<'rename'>) => call('rename', input),
    listPeers: (signal, input = {}) => call('listPeers', input, signal),
    myGroups: () => call('myGroups', {}),
    send: (input, signal) => call('send', input, signal),
    broadcast: (input: Input<'broadcast'>) => call('broadcast', input),
    ask: (input: Input<'ask'>, signal?: AbortSignal) => call('ask', input, signal),
    reply: (input, signal) => call('reply', input, signal),
    pending: () => call('pending', {}),
    history: (input = {}, signal) => call('history', input, signal),
    inbox: (input = {}, signal) => call('inbox', input, signal),
    markRead: (input, signal) => call('markRead', input, signal),
    tasks: (input = {}, signal) => call('tasks', input, signal),
    createTask: (input, signal) => call('createTask', input, signal),
    updateTask: (input, signal) => call('updateTask', input, signal),
    taskArtifact: (input, signal) => call('taskArtifact', input, signal),
    workflows: (input = {}, signal) => call('workflows', input, signal),
    workerProfiles: (input, signal) => call('workerProfiles', input, signal),
    workflowTemplates: (input, signal) => call('workflowTemplates', input, signal),
    saveWorkflowTemplate: (input, signal) => call('saveWorkflowTemplate', input, signal),
    runWorkflowTemplate: (input, signal) => call('runWorkflowTemplate', input, signal),
    createWorkflow: (input, signal) => call('createWorkflow', input, signal),
    planWorkflow: (input, signal) => call('planWorkflow', input, signal),
    reviseWorkflow: (input, signal) => call('reviseWorkflow', input, signal),
    cancelWorkflow: (input, signal) => call('cancelWorkflow', input, signal),
    retryWorkflowStep: (input, signal) => call('retryWorkflowStep', input, signal),
    saveMemory: (input, signal) => call('saveMemory', input, signal),
    memories: (input, signal) => call('memories', input, signal),
    setCapabilities: (input, signal) => call('setCapabilities', input, signal),
    recommend: (input, signal) => call('recommend', input, signal),
    receipt: (input, signal) => call('receipt', input, signal),
  };
}
export type OnDelivery = (event: IncomingDelivery) => void;

const paths: Record<Exclude<ControlOperation, 'moveGroup' | 'addGroupMembers' | 'removeGroupMembers' | 'getMessage'>, [string, string]> = {
  status: ['GET', '/status'],
  listSessions: ['GET', '/sessions'],
  listGroups: ['GET', '/groups'],
  createGroup: ['POST', '/groups'],
  listMessages: ['GET', '/messages'],
  listTasks: ['GET', '/tasks'],
  listWorkflows: ['GET', '/workflows'],
  dispatchWorkflow: ['POST', '/workflows'],
  reassignWorkflowStep: ['POST', '/workflows:reassign'],
  reviewWorkflowStep: ['POST', '/workflows:review'],
  stopWorkflow: ['POST', '/workflows:stop'],
  listWorkflowTemplates: ['GET', '/workflow-templates'],
  listMemories: ['GET', '/memories'],
  readEvents: ['GET', '/events'],
};

export function controlRoute(operation: ControlOperation, input: Record<string, unknown>): [string, string] {
  if (operation === 'moveGroup') return ['POST', `/groups/${encodeURIComponent(String(input.groupId))}/members:move`];
  if (operation === 'addGroupMembers') return ['POST', `/groups/${encodeURIComponent(String(input.groupId))}/members:add`];
  if (operation === 'removeGroupMembers') return ['POST', `/groups/${encodeURIComponent(String(input.groupId))}/members:remove`];
  if (operation === 'getMessage') return ['GET', `/messages/${encodeURIComponent(String(input.messageId))}`];
  return paths[operation];
}

export function createHttpSdk(origin = '', options: { token?: string; fetch?: typeof fetch } = {}): ControlSdk {
  const fetcher = options.fetch ?? globalThis.fetch;
  const base = `${origin.replace(/\/$/, '')}/api/v1`;
  const headers: Record<string, string> = options.token ? { Authorization: `Bearer ${options.token}` } : {};
  async function checked(response: Response) {
    if (response.ok) return response;
    const payload = await response.json().catch(() => null);
    throw new IntercomError(payload?.error?.code ?? 'HTTP_ERROR',
      payload?.error?.message ?? `Intercom API returned HTTP ${response.status}`, payload?.error?.details);
  }
  return createSdk({
    async request<K extends Operation>(operation: K, raw: unknown, signal?: AbortSignal): Promise<Results[K]> {
      const input = raw as Record<string, unknown>;
      const [method, route] = controlRoute(operation as ControlOperation, input);
      const query = new URLSearchParams();
      if (method === 'GET' && operation !== 'getMessage') {
        for (const [key, value] of Object.entries(input)) if (value !== undefined) query.set(key, String(value));
      }
      const suffix = query.size ? `?${query}` : '';
      const response = await checked(await fetcher(`${base}${route}${suffix}`, {
        method,
        headers: { ...headers, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(input) } : {}),
        signal,
      }));
      return response.json() as Promise<Results[K]>;
    },
    async *events(after, signal) {
      let cursor = after;
      while (!signal.aborted) {
        try {
          const query = cursor === undefined ? '' : `?after=${cursor}`;
          const response = await checked(await fetcher(`${base}/events${query}`, {
            headers: { ...headers, Accept: 'text/event-stream' }, signal,
          }));
          if (!response.body) throw new IntercomError('INVALID_RESPONSE', 'Missing event stream body');
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = '';
          try {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              buffer += chunk.value;
              let boundary: number;
              while ((boundary = buffer.indexOf('\n\n')) >= 0) {
                const record = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                const data = record.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart());
                if (!data.length) continue;
                const page = JSON.parse(data.join('\n')) as EventsPage;
                cursor = page.cursor;
                yield page;
              }
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof IntercomError && !['HTTP_ERROR', 'UNAVAILABLE'].includes(error.code)) throw error;
        }
        if (!signal.aborted) await new Promise<void>(resolve => {
          const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 500);
          function abort() { clearTimeout(timer); resolve(); }
          signal.addEventListener('abort', abort, { once: true });
        });
      }
    },
  });
}
