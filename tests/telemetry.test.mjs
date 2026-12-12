import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { Store } from '../dist/apps/daemon/store.js';
import { createNativeTelemetry, maxTelemetryQueue } from '../dist/apps/daemon/telemetry.js';

function openStore(t, telemetry) {
  const store = new Store(':memory:', telemetry);
  t.after(() => store.db.close());
  return store;
}

function peers(store) {
  return ['sender', 'target'].map(name => store.bind({ adapterKind: 'omp', hostInstanceId: 'private-host',
    nativeSessionId: `private-${name}`, name: `private-name-${name}`, cwd: '/private-directory' }));
}

test('only committed transitions reach the observer in order, even when an observer fails', t => {
  const observed = [];
  const store = openStore(t, { event(event) {
    observed.push([store.db.isTransaction, event]);
    if (event.type === 'message') throw new Error('collector failed');
  } });
  const [from, to] = peers(store);
  const create = () => store.createMessage(from, from.groupId, 'private-body', 'ask', null, [{ id: to.id, generation: 'g' }]);
  assert.throws(() => store.atomic(() => { create(); throw new Error('abort'); }), /abort/);
  assert.deepEqual(observed, []);
  const send = () => store.atomic(() => store.once(from.id, 'one', {}, create));
  const { message, deliveries: [delivery] } = send();
  assert.equal(send().message.id, message.id);
  store.atomic(() => {
    store.receipt(delivery.id, message.id, 'adapter_received', 'private-source', 'private-detail');
    store.finishAsk(message.id, 'cancelled');
    assert.equal(observed.length, 2);
  });
  store.event('task', { taskId: 'task', state: 'in_progress', detail: 'checkpoint' });
  assert.deepEqual(observed.map(([active, e]) => [active, e.type, e.state, e.sessionId]), [
    [false, 'message', 'ask', from.id], [false, 'delivery', 'queued', to.id],
    [false, 'delivery', 'adapter_received', to.id], [false, 'ask', 'cancelled', from.id],
    [false, 'task', 'in_progress', undefined],
  ]);
  assert.equal(observed.at(-1)[1].checkpoint, true);
  assert.doesNotMatch(JSON.stringify(observed), /private-/);
  const history = store.events({ after: 0 }).events;
  assert.deepEqual(observed.map(([, event]) => event.cursor), history.map(event => event.cursor));
  assert.equal(history[2].detail, 'private-detail');
  assert.equal(store.message(message.id).askState, 'cancelled');
});

test('a relative or unavailable SDK disables telemetry without changing storage', async t => {
  assert.equal(await createNativeTelemetry('./relative-sdk'), undefined);
  const missing = await createNativeTelemetry(`${import.meta.filename}/index.mjs`);
  assert.equal(missing, undefined);
  const store = openStore(t, missing);
  const [from, to] = peers(store);
  const { message } = store.atomic(() => store.createMessage(from, from.groupId, 'text', 'send', null, [{ id: to.id }]));
  assert.equal(store.record(message.id).deliveries[0].state, 'deferred');
});

// Exercise the actual optional SDK whenever configured or installed. Never contact the user's collector.
let skip = false;
if (process.env.INTERCOM_TELEMETRY_SDK === undefined) {
  try { import.meta.resolve('@agent-telemetry/sdk'); }
  catch { skip = 'Set INTERCOM_TELEMETRY_SDK to run the SDK transport cases'; }
}

async function receiver(t, respond) {
  const bodies = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    bodies.push(body);
    respond(response, bodies.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const telemetry = await createNativeTelemetry(undefined, `http://127.0.0.1:${server.address().port}/v1/logs`);
  assert.ok(telemetry, 'Expected the configured Agent Telemetry SDK for schema 1.0.0 or 1.1.0');
  return { bodies, telemetry, store: openStore(t, telemetry) };
}

const attributes = entries => Object.fromEntries(entries.map(({ key, value }) => [key, Object.values(value)[0]]));

test('the SDK exports IDs and actual states without contents, and retries the same batch unchanged', { skip }, async t => {
  const { bodies, telemetry, store } = await receiver(t, (res, attempt) => res.writeHead(attempt === 1 ? 503 : 200).end('{}'));
  const [from, to] = peers(store);
  const ask = () => store.createMessage(from, from.groupId, 'private-question', 'ask', null, [{ id: to.id, generation: 'g' }]);
  const { message, deliveries: [delivery] } = store.atomic(ask);
  store.atomic(() => {
    for (const state of ['adapter_received', 'host_accepted']) {
      store.receipt(delivery.id, message.id, state, 'private-source', 'private-receipt');
    }
    store.createMessage(to, to.groupId, 'private-reply', 'reply', message.id, [{ id: from.id, generation: 'g' }]);
    store.finishAsk(message.id, 'replied');
    store.finishAsk(message.id, 'cancelled');
    store.finishAsk(ask().message.id, 'timed_out');
    for (let i = 0; i < 2; i++) store.event('task', { taskId: 'task', state: 'in_progress', detail: 'checkpoint' });
    store.event('task', { taskId: 'task', state: 'done', detail: 'private-note' });
    store.event('message', { messageId: message.id, state: 'private-state' });
  });
  await telemetry.close();
  assert.equal(telemetry.dropped, 0);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.doesNotMatch(bodies[0], /private-|agent\.run\.id/);
  const [logs] = JSON.parse(bodies[0]).resourceLogs;
  const resource = attributes(logs.resource.attributes);
  assert.equal(resource['service.name'], 'intercom.native');
  assert.equal(resource['service.version'], JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.match(resource['agent.config.hash'], /^[0-9a-f]{64}$/);
  const events = logs.scopeLogs[0].logRecords.map(record => ({ name: record.eventName, ...attributes(record.attributes) }));
  assert.ok(events.every(e => ['1.0.0', '1.1.0'].includes(e['agent.schema.version'])));
  assert.equal(new Set(events.map(e => e['agent.event.id'])).size, events.length);
  assert.deepEqual(events.filter(e => e['agent.data.message_id'] === message.id).map(e =>
    [e.name, e['agent.data.state'], e['agent.session.id'], e['agent.data.delivery_id']]), [
    ['intercom.message', 'ask', from.id, undefined], ['intercom.ask', 'waiting', from.id, undefined],
    ['intercom.delivery', 'queued', to.id, delivery.id], ['intercom.delivery', 'adapter_received', to.id, delivery.id],
    ['intercom.delivery', 'host_accepted', to.id, delivery.id], ['intercom.ask', 'replied', from.id, undefined],
  ]);
  assert.ok(events.some(e => e.name === 'intercom.message' && e['agent.data.state'] === 'reply'));
  assert.ok(events.some(e => e.name === 'intercom.ask' && e['agent.data.state'] === 'timed_out'));
  const tasks = events.filter(e => e.name === 'experimental.intercom.task');
  assert.deepEqual(tasks.map(e => [e['agent.data.in_progress'], e['agent.data.done'], e['agent.data.checkpoint']]),
    [[true, undefined, true], [true, undefined, true], [undefined, true, false]]);
});

test('connection loss, rejection and queue pressure leave the committed store intact', { skip }, async t => {
  const { bodies, telemetry, store } = await receiver(t, (res, attempt) => {
    if (attempt <= 2) res.destroy();
    else res.writeHead(400).end();
  });
  const count = maxTelemetryQueue + 1;
  for (let i = 0; i < count; i++) store.atomic(() => store.event('task', { taskId: `task-${i}`, state: 'assigned' }));
  assert.equal(store.events({ after: 0, limit: count }).events.length, count);
  assert.equal(telemetry.dropped, 1);
  await telemetry.close();
  assert.equal(telemetry.dropped, count);
  assert.equal(bodies[0], bodies[1]);
  assert.ok(bodies.length > 2);
  assert.equal(new Set(bodies).size, bodies.length - 1);
});

test('replaying one delivery state uses the same ID across collector instances', { skip }, async t => {
  async function replay() {
    const { bodies, telemetry, store } = await receiver(t, res => res.end('{}'));
    store.event('delivery', { messageId: 'message-1', deliveryId: 'delivery-1', state: 'host_accepted' });
    await telemetry.close();
    const [logs] = JSON.parse(bodies[0]).resourceLogs;
    const [record] = logs.scopeLogs[0].logRecords;
    return attributes(record.attributes)['agent.event.id'];
  }
  const id = await replay();
  assert.ok(id);
  assert.equal(await replay(), id);
});
