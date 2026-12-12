import {
  formatIncoming, IntercomError, parseInput,
  type IncomingDelivery, type NativeIdentity, type Results, type SessionSdk,
} from '../../sdk/index.js';
import { openLocalSession, type LocalSession } from '../../sdk/node.js';
import { isAgyHostGone, sendAgyMessage, verifyAgyConversation, type AgyContext } from './host.js';

const agyOperations = {
  join: 'join', list: 'listPeers', groups: 'myGroups', status: 'sessionStatus',
  capabilities: 'setCapabilities', recommend: 'recommend',
  send: 'send', ask: 'ask', pending: 'pending', history: 'history', reply: 'reply', broadcast: 'broadcast',
  inbox: 'inbox', 'mark-read': 'markRead', tasks: 'tasks', 'create-task': 'createTask', 'update-task': 'updateTask',
  'task-artifact': 'taskArtifact', 'revise-workflow': 'reviseWorkflow',
  workflows: 'workflows', 'create-workflow': 'createWorkflow', 'plan-workflow': 'planWorkflow', 'cancel-workflow': 'cancelWorkflow',
  'worker-profiles': 'workerProfiles', 'save-workflow-template': 'saveWorkflowTemplate',
  'workflow-templates': 'workflowTemplates', 'run-workflow-template': 'runWorkflowTemplate',
  'retry-workflow-step': 'retryWorkflowStep', 'save-memory': 'saveMemory', memories: 'memories',
} as const;
export type AgyCommand = keyof typeof agyOperations;
export type AgyResult = Results[typeof agyOperations[AgyCommand]];

export function isAgyCommand(command: unknown): command is AgyCommand {
  return typeof command === 'string' && Object.hasOwn(agyOperations, command);
}

export function parseAgyInput(command: AgyCommand, input: unknown) {
  if (command === 'join') {
    return input && typeof input === 'object' && 'name' in input && input.name !== undefined
      ? parseInput('rename', input) : {};
  }
  return parseInput(agyOperations[command], input);
}

interface Conversation {
  context: AgyContext;
  identity: NativeIdentity;
  session?: LocalSession;
}

function sameHost(left: AgyContext, right: AgyContext): boolean {
  return left.lsAddress === right.lsAddress && left.csrfToken === right.csrfToken;
}

export class AgySessions {
  private readonly conversations = new Map<string, Conversation>();
  private readonly joins = new Map<string, Promise<Conversation>>();
  private readonly stop = new AbortController();

  constructor(private readonly directory: string) {}

  private remove(entry: Conversation, context: AgyContext): void {
    const id = context.conversationId;
    if (this.conversations.get(id) !== entry || !sameHost(entry.context, context)) return;
    this.conversations.delete(id);
    entry.session?.close();
  }

  private async deliver(entry: Conversation, { message, delivery }: IncomingDelivery, sdk: SessionSdk) {
    const context = entry.context;
    let attempted = false;
    let state: 'host_accepted' | 'rejected' | 'delivery_unknown' = 'host_accepted';
    let failure: unknown;
    try {
      await verifyAgyConversation(context);
      attempted = true;
      await sendAgyMessage(context, message.id, formatIncoming({ message, delivery }));
    } catch (error) {
      failure = error;
      state = !attempted || isAgyHostGone(error) || (error instanceof IntercomError && error.code === 'AGY_HOST_REJECTED')
        ? 'rejected' : 'delivery_unknown';
    }
    try {
      await sdk.receipt({
        deliveryId: delivery.id,
        state,
        source: 'agy',
        detail: failure instanceof IntercomError ? failure.message : undefined,
      });
    } finally {
      if (isAgyHostGone(failure)) this.remove(entry, context);
    }
  }

  private async verify(entry: Conversation, context: AgyContext) {
    const previousContext = entry.context;
    try {
      const cwd = await verifyAgyConversation(context);
      if (entry.context === previousContext) {
        entry.context = context;
        entry.identity.cwd = cwd;
      }
    } catch (error) {
      if (isAgyHostGone(error)) this.remove(entry, context);
      throw error;
    }
  }

  private async bind(context: AgyContext, name?: string): Promise<Conversation> {
    const cwd = await verifyAgyConversation(context);
    const identity: NativeIdentity = {
      adapterKind: 'agy', hostInstanceId: 'antigravity', nativeSessionId: context.conversationId, name, cwd,
    };
    const entry: Conversation = { context, identity };
    entry.session = await openLocalSession(identity, (event, sdk) => this.deliver(entry, event, sdk), {
      directory: this.directory, signal: this.stop.signal,
    });
    if (this.stop.signal.aborted) {
      entry.session.close();
      throw new IntercomError('CANCELLED', 'AGY bridge closed');
    }
    this.conversations.set(context.conversationId, entry);
    return entry;
  }

  async call(command: AgyCommand, input: unknown, context: AgyContext, signal: AbortSignal): Promise<AgyResult> {
    const id = context.conversationId;
    const existing = this.conversations.get(id) ?? this.joins.get(id);
    signal.throwIfAborted();
    if (command === 'join') {
      const args = parseAgyInput(command, input);
      const name = 'name' in args ? args.name : undefined;
      if (existing) {
        const entry = await existing;
        await this.verify(entry, context);
        signal.throwIfAborted();
        const sdk = entry.session!.sdk;
        if (!name) return sdk.sessionStatus();
        const session = await sdk.rename({ name });
        entry.identity.name = session.name;
        return session;
      }
      const opening = this.bind(context, name);
      this.joins.set(id, opening);
      try { return (await opening).session!.sdk.sessionStatus(); } finally { this.joins.delete(id); }
    }
    const joined = await existing;
    if (!joined) throw new IntercomError('NOT_JOINED', 'Run intercom agy join from this AGY conversation first');
    await this.verify(joined, context);
    signal.throwIfAborted();
    const sdk = joined.session!.sdk;
    const operation = agyOperations[command];
    switch (operation) {
      case 'listPeers': return sdk.listPeers(signal, parseInput(operation, input));
      case 'setCapabilities': return sdk.setCapabilities(parseInput(operation, input), signal);
      case 'recommend': return sdk.recommend(parseInput(operation, input), signal);
      case 'myGroups':
        parseInput(operation, input);
        return sdk.myGroups();
      case 'sessionStatus':
        parseInput(operation, input);
        return sdk.sessionStatus();
      case 'send': return sdk.send(parseInput(operation, input), signal);
      case 'inbox': return sdk.inbox(parseInput(operation, input), signal);
      case 'markRead': return sdk.markRead(parseInput(operation, input), signal);
      case 'tasks': return sdk.tasks(parseInput(operation, input), signal);
      case 'createTask': return sdk.createTask(parseInput(operation, input), signal);
      case 'updateTask': return sdk.updateTask(parseInput(operation, input), signal);
      case 'taskArtifact': return sdk.taskArtifact(parseInput(operation, input), signal);
      case 'workflows': return sdk.workflows(parseInput(operation, input), signal);
      case 'createWorkflow': return sdk.createWorkflow(parseInput(operation, input), signal);
      case 'planWorkflow': return sdk.planWorkflow(parseInput(operation, input), signal);
      case 'reviseWorkflow': return sdk.reviseWorkflow(parseInput(operation, input), signal);
      case 'cancelWorkflow': return sdk.cancelWorkflow(parseInput(operation, input), signal);
      case 'retryWorkflowStep': return sdk.retryWorkflowStep(parseInput(operation, input), signal);
      case 'workerProfiles': return sdk.workerProfiles(parseInput(operation, input), signal);
      case 'saveWorkflowTemplate': return sdk.saveWorkflowTemplate(parseInput(operation, input), signal);
      case 'workflowTemplates': return sdk.workflowTemplates(parseInput(operation, input), signal);
      case 'runWorkflowTemplate': return sdk.runWorkflowTemplate(parseInput(operation, input), signal);
      case 'saveMemory': return sdk.saveMemory(parseInput(operation, input), signal);
      case 'memories': return sdk.memories(parseInput(operation, input), signal);
      case 'ask': return sdk.ask(parseInput(operation, input), signal);
      case 'history': return sdk.history(parseInput(operation, input), signal);
      case 'pending':
        parseInput(operation, input);
        return sdk.pending();
      case 'reply': return sdk.reply(parseInput(operation, input));
      case 'broadcast': return sdk.broadcast(parseInput(operation, input));
    }
  }

  async sweep(): Promise<void> {
    await Promise.all([...this.conversations.values()].map(async entry => {
      const context = entry.context;
      try { await verifyAgyConversation(context); } catch (error) {
        if (isAgyHostGone(error)) this.remove(entry, context);
      }
    }));
  }

  close(): void {
    this.stop.abort();
    this.conversations.clear();
  }
}
