import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { z } from 'zod';
import { IntercomError, parseInput, type Input, type Results } from '../../sdk/index.js';

const deadlineMs = 5000;
const responseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('result'), id: z.number(), result: z.unknown() }),
  z.object({ kind: z.literal('error'), id: z.number(), error: z.object({ code: z.number(), message: z.string() }) }),
]);
const loadedThreads = z.object({ data: z.array(z.string()), nextCursor: z.string().nullish() });
const threadInfo = z.object({ thread: z.object({ id: z.string(), cwd: z.string(), source: z.unknown().optional() }) });
const queueResult = z.object({ queuedSubmission: z.object({ clientUserMessageId: z.string() }) });
const toolResult = z.object({
  content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
  isError: z.boolean().optional(),
});
const toolError = z.object({ code: z.string(), message: z.string(), details: z.unknown() });

function socketPath() {
  return process.env.CODEX_INTERCOM_SOCKET ?? join(process.env.CODEX_HOME || join(homedir(), '.codex'),
    'app-server-control', 'app-server-control.sock');
}

type Pending = ReturnType<typeof Promise.withResolvers<unknown>>;

export class CodexHost {
  private readonly socket: WebSocket;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;

  private constructor(path: string, disconnected: () => void) {
    this.socket = new WebSocket('ws://localhost/', {
      handshakeTimeout: deadlineMs,
      maxPayload: 16 * 1024 * 1024,
      createConnection: () => createConnection({ path }),
    });
    this.socket.on('message', bytes => {
      try {
        const frame = JSON.parse(bytes.toString());
        // Server requests belong to the owning Codex client, including any approvals.
        if (frame === null || typeof frame !== 'object' || 'method' in frame) return;
        const response = responseSchema.safeParse({ ...frame, kind: 'error' in frame ? 'error' : 'result' });
        if (!response.success) return;
        const pending = this.pending.get(response.data.id);
        if (!pending) return;
        if (response.data.kind === 'error') {
          pending.reject(new IntercomError('CODEX_HOST_REJECTED', response.data.error.message, { rpcCode: response.data.error.code }));
        } else pending.resolve(response.data.result);
      } catch { this.close(); }
    });
    this.socket.on('error', () => this.close());
    this.socket.once('close', () => {
      for (const request of this.pending.values()) request.reject(new IntercomError('UNAVAILABLE', 'Codex app-server connection closed'));
      disconnected();
    });
  }

  static async open(signal: AbortSignal, disconnected: () => void): Promise<CodexHost> {
    const path = socketPath();
    signal.throwIfAborted();
    const host = new CodexHost(path, disconnected);
    try {
      await once(host.socket, 'open', { signal: AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]) });
      await host.call('initialize', {
        clientInfo: { name: 'agent_intercom', version: '2.0.0' }, capabilities: { experimentalApi: true },
      });
      signal.throwIfAborted();
      host.socket.send(JSON.stringify({ method: 'initialized', params: {} }));
      return host;
    } catch (error) {
      host.close();
      if (signal.aborted) throw error;
      throw new IntercomError('UNAVAILABLE', `Cannot connect to the local Codex app-server at ${path}`);
    }
  }

  async loaded(threadId: string): Promise<boolean> {
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = loadedThreads.parse(await this.call('thread/loaded/list', { limit: 100, cursor }));
      if (page.data.includes(threadId)) return true;
      if (!page.nextCursor || seen.has(page.nextCursor)) return false;
      cursor = page.nextCursor;
      seen.add(cursor);
    }
  }

  async verify(threadId: string): Promise<string> {
    const { thread } = threadInfo.parse(await this.call('thread/read', { threadId, includeTurns: false }));
    if (thread.id !== threadId || !await this.loaded(threadId)) {
      throw new IntercomError('CODEX_THREAD_NOT_LOADED', 'Open this thread in the local shared Codex app-server before joining Intercom');
    }
    if (thread.source === 'subAgent' || (thread.source && typeof thread.source === 'object' && 'subAgent' in thread.source)) {
      throw new IntercomError('CODEX_SUBAGENT', 'Subagent threads cannot join Intercom');
    }
    return thread.cwd;
  }

  async enqueue(threadId: string, messageId: string, text: string): Promise<void> {
    const { queuedSubmission } = queueResult.parse(await this.call('thread/queue/add', {
      threadId, clientUserMessageId: messageId, input: [{ type: 'text', text, text_elements: [] }],
    }));
    if (queuedSubmission.clientUserMessageId !== messageId) throw new Error('Codex returned a different message ID');
  }

  static async sendFromShell(input: Input<'send'>, signal: AbortSignal): Promise<Results['send']> {
    const threadId = z.uuid().safeParse(process.env.CODEX_THREAD_ID);
    if (!threadId.success) {
      throw new IntercomError('CODEX_CONTEXT_REQUIRED', 'Run this command from a Codex thread’s shell tool');
    }
    const args = parseInput('send', input);
    const host = await CodexHost.open(signal, () => {});
    const cancel = () => host.close();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const result = toolResult.parse(await host.call('mcpServer/tool/call', {
        threadId: threadId.data, server: 'intercom', tool: 'intercom_send', arguments: args,
      }));
      const payload = JSON.parse(result.content[0].text);
      if (result.isError) {
        const error = toolError.parse(payload);
        throw new IntercomError(error.code, error.message, error.details);
      }
      return payload as Results['send'];
    } finally {
      signal.removeEventListener('abort', cancel);
      host.close();
    }
  }

  close(): void { this.socket.terminate(); }

  private async call(method: string, params: object): Promise<unknown> {
    if (this.socket.readyState !== WebSocket.OPEN) throw new IntercomError('UNAVAILABLE', 'Codex app-server is disconnected');
    const id = ++this.nextId;
    const pending = Promise.withResolvers<unknown>();
    this.pending.set(id, pending);
    const timer = setTimeout(() => pending.reject(new IntercomError('TIMEOUT', `Codex ${method} timed out`)), deadlineMs);
    try {
      this.socket.send(JSON.stringify({ id, method, params }), error => {
        if (error) pending.reject(new IntercomError('UNAVAILABLE', `Codex ${method} could not be sent`));
      });
      return await pending.promise;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
}
