import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';

const root = 'synthetic-only-root-' + 'a'.repeat(64);
const headers = { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' };
const origin = 'https://flash-agent-test.example';
let mf, requestNo = 0;
before(() => {
  mf = new Miniflare({
    script: readFileSync(new URL('../worker.js', import.meta.url), 'utf8'),
    modules: true,
    compatibilityDate: process.env.TEST_COMPATIBILITY_DATE || '2026-11-11',
    compatibilityFlags: ['nodejs_compat'],
    bindings: { ROOT_KEY_HASH: createHash('sha256').update(root).digest('hex') },
    durableObjects: { OWNERS: { className: 'OwnerControl', useSQLite: true } },
    r2Buckets: ['RECORDINGS'],
  });
});
after(async () => { await mf.dispose(); });

function send(path, { body, auth = root, method = body === undefined ? 'GET' : 'POST', extra = {} } = {}) {
  return mf.dispatchFetch(origin + path, {
    method,
    headers: {
      'CF-Connecting-IP': '192.0.2.' + (++requestNo % 240 + 1),
      ...(auth ? { Authorization: 'Bearer ' + auth } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extra,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}
async function value(response, status = 200) {
  const res = await response, data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}
function rpc(method, params, auth, extra) {
  return send('/mcp', {
    auth, body: { jsonrpc: '2.0', id: 'test:' + requestNo, method, ...(params === undefined ? {} : { params }) },
    extra: { ...headers, ...extra },
  });
}
const invoke = (auth, name, args) => rpc('tools/call', { name, arguments: args }, auth);
async function result(auth, name, args) {
  const data = (await value(invoke(auth, name, args))).result;
  assert.ok(!data.isError, JSON.stringify(data));
  return data.structuredContent;
}
async function toolError(auth, name, args) {
  const data = (await value(invoke(auth, name, args))).result;
  assert.equal(data.isError, true);
  return JSON.parse(data.content[0].text).error.code;
}
async function enroll(name) {
  const { code } = await value(send('/api/device-links', { body: {} }), 201);
  return value(send('/api/device-enroll', { auth: null, body: { code, platform: 'android', name, capabilities: ['calls.dial'] } }), 201);
}
async function grant(label, deviceId) {
  return value(send('/api/agent-tokens', { body: { label, device_id: deviceId, expires_in_days: 3 } }), 201);
}
async function attach(device) {
  const res = await send('/api/device/socket', { auth: device.device_token, extra: { Upgrade: 'websocket' } });
  assert.equal(res.status, 101);
  const ws = res.webSocket, queue = [], waiting = [];
  ws.accept();
  ws.addEventListener('message', event => {
    const value = JSON.parse(event.data);
    if (waiting.length) waiting.shift()(value);
    else queue.push(value);
  });
  const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No synthetic device message')), 2000);
    waiting.push(item => { clearTimeout(timer); resolve(item); });
  });
  ws.send(JSON.stringify({ v: 1, type: 'hello', capabilities: ['calls.dial'], status: { ready: true, sims: [{ id: 'test-sim' }] } }));
  assert.equal((await next()).type, 'hello_ack');
  return {
    ws, queue, next,
    event(task_id, sequence, phase, result) {
      ws.send(JSON.stringify({ v: 1, type: 'event', task_id, sequence, phase, result, call_id: 'call-synthetic', work_id: 'work-synthetic', carrier_ended: phase === 'ended', ai_active: false }));
      return next();
    },
  };
}
const draftArgs = (id, key = 'one-synthetic-intent') => ({
  device_id: id, number: '+12025550123', sim_id: 'test-sim',
  task: { goal: 'Synthetic test, no real calls', questions: ['Can you confirm?'], context: 'Protocol fixture', constraints: 'Do not use any real executor' },
  idempotency_key: key,
});
let d1, d2, a, b, phone, taskId;
test('legacy JSON-RPC handshake works, but malformed requests and notifications are inert', async () => {
  const unauth = await rpc('initialize', {}, null);
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('WWW-Authenticate'), /^Bearer/);
  assert.equal((await send('/mcp', { extra: { Accept: 'text/event-stream' } })).status, 405);
  assert.equal((await rpc('initialize', {}, root, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await rpc('initialize', {}, root, { 'MCP-Protocol-Version': '1900-01-01' })).status, 400);
  assert.equal((await rpc('initialize', {}, root, { Accept: 'text/event-stream' })).status, 406);
  const initialized = (await value(rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }))).result;
  assert.equal(initialized.protocolVersion, '2025-11-25');
  const notification = await send('/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, extra: headers });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
  assert.equal((await value(send('/mcp', { body: '{"jsonrpc":', extra: headers }), 400)).error.code, -32700);
  const unsafe = [{ jsonrpc: '2.0', id: null, method: 'tools/call' }, { jsonrpc: '2.0', method: 'tools/call' }, [{ jsonrpc: '2.0', id: 1, method: 'tools/call' }]];
  for (const body of unsafe) assert.equal((await value(send('/mcp', { body, extra: headers }), 400)).error.code, -32600);
  assert.equal((await value(rpc('tools/call', { name: 'flashphone_call_task', arguments: [] }))).error.code, -32602);
  assert.equal((await value(rpc('tools/list'))).result.tools.length, 7);
});

test('agent grants reveal token once; scope is one executor, own calls, no admin or recording', async () => {
  d1 = await enroll('Executor 1');
  d2 = await enroll('Executor 2');
  phone = await attach(d1);
  a = await grant('Agent A', d1.device_id);
  b = await grant('Agent B', d1.device_id);
  const requestedOtherDevice = await grant('Other executor', d2.device_id);
  const { tokens } = await value(send('/api/agent-tokens'));
  assert.equal(tokens.length, 3);
  assert.ok(tokens.every(token => !token.token && !token.hash));
  assert.equal(tokens.find(token => token.id === a.agent.id).device_id, d1.device_id);
  assert.deepEqual((await value(rpc('tools/list', undefined, a.token))).result.tools.map(t => t.name).sort(), ['flashphone_call_task','flashphone_devices','flashphone_task_status','flashphone_wait_task']);
  assert.deepEqual((await result(requestedOtherDevice.token, 'flashphone_devices', {})).devices.map(d => d.id), [d2.device_id]);
  assert.deepEqual((await result(a.token, 'flashphone_devices', {})).devices.map(d => d.id), [d1.device_id]);
  assert.equal(await toolError(a.token, 'flashphone_call_task', draftArgs(d2.device_id)), 'scope_denied');
  for (const path of ['/api/agent-calls', '/api/agent-tokens', '/api/devices', '/api/tasks', '/api/tasks/not-a-task/recording']) {
    assert.equal((await send(path, { auth: a.token })).status, 403);
  }
  assert.equal((await value(invoke(a.token, 'flashphone_recording', { task_id: crypto.randomUUID() }))).error.code, -32602);
  assert.equal((await value(invoke(a.token, 'flashphone_hangup_task', { task_id: crypto.randomUUID() }))).error.code, -32602);
});

test('draft payload is immutable and retry/concurrent owner approval dispatches exactly once', async () => {
  const args = draftArgs(d1.device_id), first = await result(a.token, 'flashphone_call_task', args);
  taskId = first.task_id;
  assert.equal(first.approval.state, 'pending');
  assert.equal(first.task, null);
  assert.equal(first.terminal, false);
  assert.equal((await result(a.token, 'flashphone_call_task', args)).task_id, taskId);
  assert.equal(await toolError(a.token, 'flashphone_call_task', { ...args, number: '+12025550124' }), 'idempotency_conflict');
  assert.equal(await toolError(b.token, 'flashphone_task_status', { task_id: taskId }), 'task_not_found');
  const sameKey = await result(b.token, 'flashphone_call_task', args);
  assert.notEqual(sameKey.task_id, taskId);
  const pending = await result(a.token, 'flashphone_wait_task', { task_id: taskId, timeout_seconds: 0 });
  assert.equal(pending.terminal, false);
  assert.equal(pending.timed_out, true);
  const { calls } = await value(send('/api/agent-calls'));
  assert.deepEqual(calls.find(item => item.id === taskId).task, args.task);
  assert.equal(calls.find(item => item.id === taskId).number, args.number);
  assert.equal((await value(send('/api/agent-calls/' + sameKey.task_id + '/reject', { body: {} }))).approval.state, 'rejected');
  const rejected = await result(b.token, 'flashphone_task_status', { task_id: sameKey.task_id });
  assert.equal(rejected.terminal, true);
  assert.equal(rejected.task, null);
  assert.equal((await send('/api/agent-calls/' + taskId + '/approve', { auth: a.token, body: {} })).status, 403);

  // Even a valid call payload sent as a notification is not handed to the tool.
  const bogus = await send('/mcp', { auth: a.token, body: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'flashphone_call_task', arguments: draftArgs(d1.device_id, 'must-not-create') } }, extra: headers });
  assert.equal(bogus.status, 400);
  assert.equal((await value(send('/api/agent-calls'))).calls.length, 1);
  assert.equal(phone.queue.length, 0);
  const approvePath = '/api/agent-calls/' + taskId + '/approve';
  const [approved, duplicate] = await Promise.all([
    value(send(approvePath, { body: { number: '+12025550999' } })),
    value(send(approvePath, { body: {} })),
  ]);
  assert.equal(approved.task.id, taskId);
  assert.equal(duplicate.task.id, taskId);
  const command = (await phone.next()).command;
  assert.equal(command.action, 'dial');
  assert.equal(command.task_id, taskId);
  assert.equal(command.payload.number, args.number);
  assert.deepEqual(command.payload.task, args.task);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(phone.queue.length, 0);
  assert.equal((await result(a.token, 'flashphone_call_task', args)).approval.state, 'approved');
  const approvedStatus = await result(a.token, 'flashphone_task_status', { task_id: taskId });
  assert.equal(approvedStatus.task.carrier_ended, false);
  assert.equal(approvedStatus.task.phase, 'accepted');
  assert.ok(!Object.hasOwn(approvedStatus.task, 'recording'));
});

test('true carrier end is distinct from result; delayed DeepSeek summary preserves outcome and evidence', async () => {
  assert.equal((await phone.event(taskId, 1, 'dialing', null)).type, 'ack');
  assert.equal((await phone.event(taskId, 2, 'summary_ready', { summary_status: 'failed' })).error.code, 'summary_not_pending');
  const transcript = [{ line_id: 1, role: 'callee', text: 'The appointment is not confirmed.' }];
  const ended = { summary: 'Legacy device status', outcome: 'needs_review', transcript, summary_status: 'pending' };
  assert.equal((await phone.event(taskId, 2, 'ended', ended)).type, 'ack');

  const basic = await result(a.token, 'flashphone_wait_task', { task_id: taskId, timeout_seconds: 0 });
  assert.equal(basic.terminal, true);
  assert.equal(basic.timed_out, false);
  assert.equal(basic.task.carrier_ended, true);
  assert.equal(basic.task.summary_status, 'pending');
  const enrichment = await result(a.token, 'flashphone_wait_task', { task_id: taskId, timeout_seconds: 0, wait_for_summary: true });
  assert.equal(enrichment.terminal, true);
  assert.equal(enrichment.timed_out, true);

  const summary = {
    model: 'deepseek-flash', generated_at_ms: Date.now(), highlights: [], confirmed: [], follow_ups: [],
    unknowns: [{ text: 'Appointment not confirmed', evidence: [{ line_id: 1, quote: 'The appointment is not confirmed.' }] }],
  };
  assert.equal((await phone.event(taskId, 3, 'summary_ready', { summary_status: 'ready', call_summary: { ...summary, model: 'invalid model id' } })).error.code, 'invalid_summary');
  const wait = result(a.token, 'flashphone_wait_task', { task_id: taskId, timeout_seconds: 3, wait_for_summary: true });
  assert.equal((await phone.event(taskId, 3, 'summary_ready', { summary_status: 'ready', call_summary: summary, outcome: 'spoofed-status' })).type, 'ack');
  const complete = await wait;
  assert.equal(complete.timed_out, false);
  assert.equal(complete.task.phase, 'ended');
  assert.equal(complete.task.carrier_ended, true);
  assert.equal(complete.task.terminal, true);
  assert.equal(complete.task.summary_status, 'ready');
  assert.deepEqual(complete.task.result, { ...ended, summary_status: 'ready', call_summary: summary });

  assert.equal((await phone.event(taskId, 4, 'recording_ready', null)).type, 'ack');
  assert.deepEqual((await result(a.token, 'flashphone_task_status', { task_id: taskId })).task.result.call_summary, summary);
});

test('a synthetic IVR call returns the answered question and its transcript evidence to the initiating agent', async () => {
  const args = draftArgs(d1.device_id, 'two-level-ivr');
  args.task = { goal: 'Find Sunday opening hours', questions: ['What time do you open Sunday?'], context: '', constraints: 'Synthetic test only' };
  const { task_id } = await result(a.token, 'flashphone_call_task', args);
  await value(send('/api/agent-calls/' + task_id + '/approve', { body: {} }));
  const command = (await phone.next()).command;
  assert.equal(command.task_id, task_id);
  assert.deepEqual(command.payload.task, args.task);
  assert.equal((await phone.event(task_id, 1, 'dialing', null)).type, 'ack');
  // Same two prompts as the Android bridge test; the socket is a fake phone, not a carrier.
  const transcript = ['For store hours press 2.', 'For Sunday hours press 1.', 'We open Sunday at nine.']
    .map((text, index) => ({ line_id: index + 1, role: 'callee', text }));
  assert.equal((await phone.event(task_id, 2, 'ended', { outcome: 'needs_review', transcript, summary_status: 'pending' })).type, 'ack');
  const call_summary = {
    model: 'deepseek-flash', generated_at_ms: Date.now(), highlights: [], follow_ups: [], unknowns: [],
    confirmed: [{ text: 'Opens Sunday at 9', evidence: [{ line_id: 3, quote: transcript[2].text }] }],
  };
  assert.equal((await phone.event(task_id, 3, 'summary_ready', { summary_status: 'ready', call_summary })).type, 'ack');
  const finished = await result(a.token, 'flashphone_wait_task', { task_id, timeout_seconds: 0, wait_for_summary: true });
  assert.equal(finished.timed_out, false);
  assert.equal(finished.task.id, task_id);
  assert.deepEqual(finished.task.result.transcript, transcript);
  assert.deepEqual(finished.task.result.call_summary.confirmed, call_summary.confirmed);
  assert.equal(await toolError(b.token, 'flashphone_task_status', { task_id }), 'task_not_found');
});

test('a terminal failure without carrier end can report summary unavailable', async () => {
  const { task } = await value(send('/api/tasks', { body: { ...draftArgs(d1.device_id, 'failure'), action: 'dial' } }), 201);
  assert.equal((await phone.next()).command.task_id, task.id);
  assert.equal((await phone.event(task.id, 1, 'failed', { outcome: 'not_reached', summary_status: 'unavailable' })).type, 'ack');
  const status = await result(root, 'flashphone_wait_task', { task_id: task.id, timeout_seconds: 0, wait_for_summary: true });
  assert.equal(status.task.phase, 'failed');
  assert.equal(status.task.carrier_ended, false);
  assert.equal(status.task.summary_status, 'unavailable');
  assert.equal(status.terminal, true);
  assert.equal(status.timed_out, false);
});

test('an invalid optional inline summary does not block carrier-end evidence', async () => {
  const { task } = await value(send('/api/tasks', { body: { ...draftArgs(d1.device_id, 'inline-bad-summary'), action: 'dial' } }), 201);
  assert.equal((await phone.next()).command.task_id, task.id);
  assert.equal((await phone.event(task.id, 1, 'ended', { outcome: 'needs_review', summary_status: 'ready', call_summary: { model: 'invalid model' } })).type, 'ack');
  const status = await result(root, 'flashphone_task_status', { task_id: task.id });
  assert.equal(status.task.carrier_ended, true);
  assert.deepEqual(status.task.result, { outcome: 'needs_review', summary_status: 'failed' });
});

test('revocation invalidates in-flight polling and pending approvals without another dial', async () => {
  const draft = await result(b.token, 'flashphone_call_task', draftArgs(d1.device_id, 'revocation'));
  const wait = toolError(b.token, 'flashphone_wait_task', { task_id: draft.task_id, timeout_seconds: 4 });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await value(send('/api/agent-tokens/' + b.agent.id, { method: 'DELETE' }))).ok, true);
  assert.equal(await wait, 'unauthorized');
  assert.equal((await rpc('tools/list', undefined, b.token)).status, 401);
  assert.equal((await send('/api/agent-calls/' + draft.task_id + '/approve', { body: {} })).status, 409);
  assert.equal(phone.queue.length, 0);
  phone.ws.close();
});
