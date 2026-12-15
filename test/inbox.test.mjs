import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const projectId = 'inbox122211300';
const inbox = {
  project: { id: projectId, name: 'Inbox' }, columns: [],
  tasks: [
    { id: 'a', projectId, title: 'Buy milk', status: 0, priority: 0, tags: [] },
    { id: 'b', projectId, title: '📋 Call <office>', status: 0, priority: 5,
      tags: ['work', 'calls & errands'], dueDate: '2026-12-25T06:00:00.000+0000',
      isAllDay: true, timeZone: 'America/Chicago' },
    { id: 'c', projectId, title: 'Book train', status: 0, priority: 3, tags: ['<travel>'],
      dueDate: '2026-12-16T14:30:00.000+0000', isAllDay: false },
    { id: 'd', projectId, title: 'Order #42', status: 0, priority: 1, tags: ['work'] },
    { id: 'e', projectId, title: 'Unsorted' },
    { id: 'f', projectId, title: 'Finished', status: 2, tags: ['work'] },
  ],
};

// Run the real tab handlers and request helper without touching TickTick.
const elements = new Map();
function element() {
  return {
    style: { setProperty() {} }, dataset: {}, addEventListener() {}, appendChild() {},
    setAttribute(name, value) { this[name] = String(value); },
  };
}
function select(selector) {
  if (!elements.has(selector)) elements.set(selector, element());
  return elements.get(selector);
}
const requests = [];
let poll;
let inboxResponse = () => inbox;
const sandbox = vm.createContext({
  document: { querySelector: select, querySelectorAll: () => [], createElement: element, addEventListener() {} },
  localStorage: { getItem: key => key === 'bridge.token' ? 'fixture' : null },
  location: { hash: '' }, navigator: {},
  setInterval(fn) { poll = fn; }, clearInterval() {},
  async fetch(url, options) {
    requests.push({ url, ...options });
    const data = url.includes(projectId) ? await inboxResponse() : { tasks: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(data) };
  },
});
vm.runInContext(readFileSync(new URL('../app.js', import.meta.url), 'utf8'), sandbox);

const groups = sandbox.groupInbox(inbox.tasks);
assert.deepEqual(Array.from(groups, ([tag, rows]) => [tag, ...rows.map(t => t.id)]), [
  ['<travel>', 'c'], ['work', 'b', 'd'], ['', 'a', 'e'],
]);

assert.equal(requests.length, 1);
assert.match(requests[0].url, /\/project\/6a5061b78f0822486929571e\/data$/);
await select('#personalTab').onclick();
assert.equal(select('#queueView').hidden, true);
assert.equal(select('#btnNew').hidden, true);
assert.equal(select('#personalView').hidden, false);
assert.equal(select('#personalTab')['aria-pressed'], 'true');
assert.equal(select('#inboxCount').textContent, '5 OPEN');
assert.equal(select('#totalTag').textContent, '0 OPEN');
const html = select('#inboxList').innerHTML;
assert.equal(html.match(/<li>/g).length, 5);
assert.match(html, /<h3>Untagged<\/h3>.*Buy milk.*Unsorted/);
assert.match(html, /&lt;travel&gt;.*Book train/);
assert.match(html, /📋 Call &lt;office&gt;.*calls &amp; errands/);
assert.doesNotMatch(html, /Finished|<button/);
assert.match(html, /Order #42/);   // titles verbatim, never rewritten
assert.match(html, /No due date · No priority/);
for (const label of ['High', 'Medium', 'Low']) assert.ok(html.includes(label + ' priority'));
const allDay = new Date(inbox.tasks[1].dueDate).toLocaleDateString(undefined,
  { dateStyle: 'medium', timeZone: 'America/Chicago' });
assert.ok(html.includes('Due ' + allDay + ' · High priority'));
assert.equal(sandbox.inboxDue({ ...inbox.tasks[1], timeZone: 'unknown' }), 'Due 2026-12-25');
const timed = new Date(inbox.tasks[2].dueDate).toLocaleString(undefined,
  { dateStyle: 'medium', timeStyle: 'short' });
assert.ok(html.includes('Due ' + timed + ' · Medium priority'));

inboxResponse = () => { throw new Error('offline'); };
await poll();
assert.equal(select('#linkLabel').textContent, 'DOWN');
assert.equal(select('#inboxCount').textContent, 'UNAVAILABLE');
inboxResponse = () => ({ ...inbox, tasks: [] });
await select('#btnRefresh').onclick();
assert.match(select('#inboxList').innerHTML, /NO OPEN INBOX TASKS/);
assert.equal(select('#linkLabel').textContent, 'LIVE');

// A failed Inbox poll arriving after a tab switch cannot mark the Queue down.
let rejectInbox;
inboxResponse = () => new Promise((_, reject) => { rejectInbox = reject; });
const pending = poll();
await select('#queueTab').onclick();
rejectInbox(new Error('late failure'));
await pending;
assert.equal(select('#linkLabel').textContent, 'LIVE');
assert.equal(select('#queueView').hidden, false);
assert.equal(select('#btnNew').hidden, false);
assert.equal(requests.at(-1).url, requests[0].url);
assert.equal(requests.length, 6);
for (const request of requests.slice(1, -1)) {
  assert.equal(request.url, 'https://api.ticktick.com/open/v1/project/inbox122211300/data');
  assert.equal(request.method, 'GET');
  assert.equal(request.headers.Authorization, 'Bearer fixture');
}
