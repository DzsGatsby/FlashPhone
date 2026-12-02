import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8');
const from = html.indexOf('function summaryDetails(result){');
const script = html.slice(from, html.indexOf('async function startDashboard(){', from));
const element = () => ({
  open: false, disabled: false, value: '', children: [], events: {},
  classList: { add() {}, remove() {}, contains() { return false; } },
  replaceChildren(...children) { this.children = children; },
  showModal() { this.open = true; },
  close() { this.open = false; this.events.close?.(); },
  addEventListener(event, cb) { this.events[event] = cb; },
  reset() {},
});
function setup() {
  const elements = new Map(), requests = [], messages = [];
  const $ = id => elements.get(id) ?? (elements.set(id, element()), elements.get(id));
  const vmCtx = vm.createContext({
    $, el: (tag, attrs, children) => ({ tag, ...attrs, children }),
    empty: text => ({ text }),
    toast: msg => messages.push(msg),
    confirm: () => false,
    state: { devices: [{ id: 'android', name: 'Android', status: { sims: [{ id:'sim2', label:'SIM 2' }] } }] },
    deviceName: id => id, time: value => String(value), detailBlock: (title, text) => ({ title, text }),
    api: async (path, opts) => {
      requests.push([path, opts?.method, opts?.body]);
      if (path === '/api/agent-tokens' && !opts) return { tokens: [] };
      if (path === '/api/agent-calls') return { calls: [] };
      if (path === '/api/agent-tokens') return { token: 'synthetic-token' };
      return { task: { id: 'existing-task' } };
    },
    openTask: async id => messages.push(id),
  });
  vm.runInContext(script, vmCtx);
  return { $, requests, messages, call: str => vm.runInContext(str, vmCtx) };
}

test('shows exact immutable call details without sending until an explicit decision', async () => {
  const { $, requests, messages, call } = setup();
  call(`reviewAgentCall({id:'draft/1',agent_label:'Agent',device_id:'android',sim_id:'sim2',number:'+12025550100',
    task:{goal:'<img src=x>',questions:['First?'],context:'Context',constraints:'No surprises'},expires_at:20})`);
  assert.equal(requests.length, 0);
  assert.equal($('agentCallReview').children.find(x => x.title === '本次目标').text, '<img src=x>');
  assert.equal($('agentCallReview').children.find(x => x.title === '线路').text, 'SIM 2');
  assert.equal($('agentCallReview').children.find(x => x.title === '限制与不能承诺').text, 'No surprises');
  await call('decideAgentCall(true)');
  assert.deepEqual(requests[0], ['/api/agent-calls/draft%2F1/approve', 'POST', '{}']);
  assert.equal($('agentCallDialog').open, false);
  assert.ok(messages.includes('existing-task'));
  await call('decideAgentCall(true)');
  assert.equal(requests.filter(([p]) => p.endsWith('/approve')).length, 1);
});

test('agent credential is shown only in its open modal and erased on close', async () => {
  const { $, requests, call } = setup();
  $('newAgentToken').onclick();
  $('agentLabel').value = 'My Agent';
  $('agentDevice').value = 'android';
  $('agentDays').value = '7';
  await $('agentTokenForm').events.submit({ preventDefault() {} });
  assert.deepEqual(JSON.parse(requests[0][2]), { label:'My Agent', device_id:'android', expires_in_days:7 });
  assert.equal($('agentTokenValue').value, 'synthetic-token');
  $('agentTokenDialog').close();
  assert.equal($('agentTokenValue').value, '');
  assert.equal(call("summaryDetails({summary_status:'pending'})[0].title"), '通话总结');
  assert.equal(call("summaryDetails({summary_status:'ready', call_summary:{confirmed:[{text:'已确认'}]}})[0].children[1].text"), '已确认');
});
