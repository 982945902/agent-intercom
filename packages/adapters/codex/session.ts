import { setTimeout as delay } from 'node:timers/promises';
import { formatIncoming, IntercomError, type IncomingDelivery, type SessionSdk } from '../../sdk/index.js';
import { openLocalSession, type LocalSession } from '../../sdk/node.js';
import { CodexHost } from './host.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function callerThread(meta: { threadId?: unknown } | undefined): string {
  const threadId = meta?.threadId;
  if (typeof threadId !== 'string' || !uuid.test(threadId)) {
    throw new IntercomError('CODEX_CONTEXT_REQUIRED', 'Codex must supply the caller thread in MCP metadata');
  }
  return threadId;
}

async function deliver(host: CodexHost, threadId: string, event: IncomingDelivery, sdk: SessionSdk): Promise<void> {
  const receipt = { deliveryId: event.delivery.id, source: 'codex' };
  try {
    if (!await host.loaded(threadId)) throw new IntercomError('CODEX_THREAD_NOT_LOADED', 'The original Codex thread is no longer loaded');
  } catch (error) {
    const detail = error instanceof IntercomError ? error.message.slice(0, 1024) : 'Could not verify the original Codex thread';
    await sdk.receipt({ ...receipt, state: 'rejected', detail });
    return;
  }
  try {
    await host.enqueue(threadId, event.message.id, formatIncoming(event));
  } catch (error) {
    // A dropped response might follow a successful enqueue. Never enqueue twice.
    const rejected = error instanceof IntercomError && error.code === 'CODEX_HOST_REJECTED';
    await sdk.receipt({ ...receipt, state: rejected ? 'rejected' : 'delivery_unknown',
      detail: rejected ? error.message.slice(0, 1024) : 'Codex did not confirm native queue admission' });
    return;
  }
  await sdk.receipt({ ...receipt, state: 'host_accepted' });
}

interface Binding {
  threadId: string;
  stop: AbortController;
  host?: CodexHost;
  session?: Promise<LocalSession>;
}

export class CodexSession {
  private binding?: Binding;
  private closed = false;

  async join(meta: { threadId?: unknown } | undefined, name?: string) {
    const threadId = callerThread(meta);
    if (this.closed) throw new IntercomError('UNAVAILABLE', 'The Intercom MCP server has closed');
    let binding = this.binding;
    if (binding) {
      const sdk = await this.sdk(meta);
      return name ? sdk.rename({ name }) : sdk.sessionStatus();
    }
    binding = { threadId, stop: new AbortController() };
    this.binding = binding;
    binding.session = this.open(binding, name);
    return (await binding.session).sdk.sessionStatus();
  }

  async sdk(meta: { threadId?: unknown } | undefined): Promise<SessionSdk> {
    const threadId = callerThread(meta);
    const binding = this.binding;
    if (!binding?.session) throw new IntercomError('NOT_JOINED', 'Call intercom_join from this Codex conversation first');
    if (binding.threadId !== threadId) throw new IntercomError('CODEX_THREAD_MISMATCH', 'This MCP connection belongs to a different Codex thread');
    const session = await binding.session;
    binding.stop.signal.throwIfAborted();
    return session.sdk;
  }

  close(): void {
    this.closed = true;
    if (this.binding) this.release(this.binding);
  }

  private release(binding: Binding): void {
    if (this.binding !== binding) return;
    this.binding = undefined;
    binding.stop.abort();
    binding.host?.close();
  }

  private async open(binding: Binding, name?: string): Promise<LocalSession> {
    const { threadId, stop: { signal } } = binding;
    try {
      const host = await CodexHost.open(signal, () => this.release(binding));
      binding.host = host;
      const cwd = await host.verify(threadId);
      signal.throwIfAborted();
      const session = await openLocalSession({ adapterKind: 'codex', hostInstanceId: 'codex', nativeSessionId: threadId, name, cwd },
        (event, sdk) => deliver(host, threadId, event, sdk), { signal });
      void this.watch(binding, host);
      return session;
    } catch (error) {
      this.release(binding);
      throw error;
    }
  }

  private async watch(binding: Binding, host: CodexHost): Promise<void> {
    const { signal } = binding.stop;
    try {
      while (!signal.aborted) {
        await delay(15000, undefined, { signal, ref: false });
        if (!await host.loaded(binding.threadId)) break;
      }
    } catch {
      // A failed liveness check ends registration until the original host joins again.
    } finally { this.release(binding); }
  }
}
