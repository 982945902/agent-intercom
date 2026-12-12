import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  maxFrameBytes, protocolVersion, type AskState, type DeliveryState, type IntercomEvent, type Message, type Task,
} from '../../packages/protocol/index.js';

export const maxTelemetryQueue = 128;
const transport = { maxQueue: maxTelemetryQueue, timeoutMs: 250, maxRetries: 1 };
// Store events also have free-form states. Only protocol states may reach the collector.
const states = {
  message: { send: true, broadcast: true, ask: true, reply: true, late_reply: true } satisfies Record<Message['kind'], true>,
  ask: { waiting: true, replied: true, timed_out: true, cancelled: true } satisfies Record<AskState, true>,
  delivery: {
    deferred: true, queued: true, adapter_received: true, host_accepted: true, rejected: true, delivery_unknown: true, expired: true,
  } satisfies Record<DeliveryState, true>,
  task: {
    open: true, assigned: true, in_progress: true, review: true, done: true, failed: true, cancelled: true,
  } satisfies Record<Task['state'], true>,
};

export type NativeEvent = Pick<IntercomEvent, 'cursor' | 'messageId' | 'deliveryId' | 'sessionId' | 'taskId'> & {
  type: 'message' | 'delivery' | 'ask' | 'task';
  state: string;
  checkpoint: boolean;
};

export interface NativeTelemetry {
  event(event: NativeEvent): void;
  close(): Promise<void>;
  readonly dropped: number;
}

// Only the subset of the optional SDK used here. Keep the build independent of its installation.
interface Collector {
  event(name: string, data: Record<string, string | boolean>, context: { eventId: string; sessionId?: string }): boolean;
  close(): Promise<void>;
  readonly dropped: number;
}

function enqueue(client: Collector, event: NativeEvent) {
  const { type, state, sessionId, messageId, deliveryId, taskId } = event;
  if (!Object.hasOwn(states[type], state)) return;
  if (type === 'task') {
    // The same task can revisit a state, including multiple checkpoints while in progress.
    if (taskId) client.event('experimental.intercom.task',
      { [state]: true, checkpoint: event.checkpoint }, { eventId: `intercom.task:${taskId}:${event.cursor}`, sessionId });
    return;
  }
  if (!messageId) return;
  if (type === 'delivery') {
    if (deliveryId) client.event('intercom.delivery', { state, message_id: messageId, delivery_id: deliveryId },
      { eventId: `intercom.delivery:${deliveryId}:${state}`, sessionId });
    return;
  }
  client.event(`intercom.${type}`, { state, message_id: messageId },
    { eventId: `intercom.${type}:${messageId}:${state}`, sessionId });
  // Creating an ask enters waiting in the same insert. Only its terminal state has a separate store event.
  if (type === 'message' && state === 'ask') client.event('intercom.ask', { state: 'waiting', message_id: messageId },
    { eventId: `intercom.ask:${messageId}:waiting`, sessionId });
}

export async function createNativeTelemetry(sdkPath = process.env.INTERCOM_TELEMETRY_SDK,
  endpoint = process.env.AGENT_TELEMETRY_ENDPOINT): Promise<NativeTelemetry | undefined> {
  try {
    let specifier = '@agent-telemetry/sdk';
    if (sdkPath !== undefined) {
      if (!isAbsolute(sdkPath)) return;
      specifier = pathToFileURL(statSync(sdkPath).isDirectory() ? join(sdkPath, 'index.mjs') : sdkPath).href;
    }
    // The optional SDK location is chosen at runtime and may not exist on this machine.
    const sdk = await import(specifier);
    if (sdk.SCHEMA_VERSION !== '1.0.0' && sdk.SCHEMA_VERSION !== '1.1.0') return;
    const manifest = findPackageJSON(import.meta.url);
    if (!manifest) return;
    const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
    // Fingerprint only public effective settings. Exclude paths, endpoint, credentials and runtime identifiers.
    const configHash = createHash('sha256').update(JSON.stringify({ protocolVersion, maxFrameBytes, ...transport })).digest('hex');
    const client: Collector = sdk.createTelemetry({ component: 'intercom.native', version, configHash, endpoint, ...transport });
    return {
      event(event) { enqueue(client, event); },
      get dropped() { return client.dropped; },
      async close() {
        try { await client.close(); }
        catch { /* Collector shutdown is best effort. */ }
      },
    };
  } catch {
    // Missing or unusable optional SDKs must not prevent daemon startup.
    return;
  }
}
