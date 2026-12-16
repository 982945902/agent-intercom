import { createInterface } from 'node:readline';
import { errorPayload, formatIncoming, IntercomError, type IncomingDelivery, type SessionSdk } from '../../sdk/index.js';
import { openLocalSession } from '../../sdk/node.js';
import { registerIntercomTools, type OmpTool } from '../omp/tools.js';

const tools = new Map<string, OmpTool<SessionSdk>>();
registerIntercomTools<SessionSdk>(tool => tools.set(tool.name, tool), sdk => sdk);

function write(frame: unknown): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

// Each Hermes conversation owns a private pair of pipes. Never take a session ID from tool arguments.
async function serve(hostInstanceId: string, nativeSessionId: string, cwd: string): Promise<void> {
  const calls = new Map<string, AbortController>();
  type Admission = 'host_accepted' | 'rejected' | 'delivery_unknown';
  const admissions = new Map<string, (state: Admission) => void>();
  async function deliver(event: IncomingDelivery, sdk: SessionSdk) {
    const deliveryId = event.delivery.id;
    const result = Promise.withResolvers<Admission>();
    admissions.set(deliveryId, result.resolve);
    const timeout = setTimeout(() => result.resolve('delivery_unknown'), 10000);
    try {
      write({ deliveryId, text: formatIncoming(event) });
      await sdk.receipt({ deliveryId, source: 'hermes', state: await result.promise });
    } finally {
      clearTimeout(timeout);
      admissions.delete(deliveryId);
    }
  }

  const session = await openLocalSession({ adapterKind: 'hermes', hostInstanceId, nativeSessionId, cwd }, deliver);
  async function call(id: string, name: string, args: unknown) {
    const controller = new AbortController();
    calls.set(id, controller);
    try {
      if (name === 'alias') {
        write({ id, result: await session.sdk.rename({ name: String(args) }) });
        return;
      }
      const tool = tools.get(name);
      if (!tool) throw new IntercomError('INVALID_REQUEST', 'Unknown Intercom tool');
      const result = await tool.execute(id, args, controller.signal, undefined, session.sdk);
      write({ id, result: result.details });
    } catch (error) {
      write({ id, error: errorPayload(error) });
    } finally {
      calls.delete(id);
    }
  }

  const input = createInterface({ input: process.stdin });
  input.on('line', line => {
    const frame = JSON.parse(line);
    if (frame.deliveryId) {
      const state = frame.state === 'host_accepted' || frame.state === 'rejected' ? frame.state : 'delivery_unknown';
      admissions.get(frame.deliveryId)?.(state);
    } else if (frame.cancel) calls.get(frame.cancel)?.abort();
    else void call(frame.id, frame.name, frame.args);
  });
  input.on('close', () => {
    session.close();
    for (const resolve of admissions.values()) resolve('delivery_unknown');
  });
}

if (process.argv[2] === '--tools') {
  write(Array.from(tools.values(), ({ name, description, parameters }) => ({ name, description, parameters })));
} else {
  const [, , host, session, cwd] = process.argv;
  await serve(host, session, cwd).catch(error => {
    write({ error: errorPayload(error) });
    process.exitCode = 1;
  });
}
