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
    showModal() { this.open = true; }, close() { this.open = false; },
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
  setTimeout() {}, clearTimeout() {},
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
assert.match(html, /<h3>Untagged<\/h3>.*Buy milk.*Unsorted/s);
assert.match(html, /&lt;travel&gt;.*Book train/);
assert.match(html, /📋 Call &lt;office&gt;.*calls &amp; errands/);
assert.doesNotMatch(html, /Finished/);
for (const row of html.split('<li>').slice(1)) {
  assert.deepEqual([...row.matchAll(/data-action="(.*?)"/g)].map(m => m[1]), ['tags', 'date', 'done']);
}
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

// Exercise the row click and editor submission with scripted TickTick replies.
const listing = `/project/${projectId}/data`;
const read = `/project/${projectId}/task/b`;
const task = inbox.tasks[1];
const editor = select('#inboxEditor');
const status = select('#inboxStatus');
function open(action) {
  const button = { dataset: { action }, parentElement: { dataset: { id: task.id } } };
  select('#inboxList').onclick({ target: { closest: () => button } });
  assert.equal(editor.open, true);
  assert.equal(select('#inboxTitle').textContent, task.title);
}
async function submit(replies, value = '') {
  const log = [];
  sandbox.fetch = async (url, options) => {
    log.push([options.method, url.replace('https://api.ticktick.com/open/v1', ''),
      options.body && JSON.parse(options.body)]);
    const data = replies.shift();
    if (data instanceof Error) throw data;
    return { ok: true, status: 200, text: async () => data ? JSON.stringify(data) : '' };
  };
  await select('#inboxForm').onsubmit({ preventDefault() {}, submitter: { value } });
  assert.equal(replies.length, 0);
  return log;
}
function failed(message) {
  assert.equal(editor.open, true);
  assert.equal(status.hidden, false);
  assert.equal(status.dataset.kind, 'err');
  assert.match(status.textContent, message);
}

inboxResponse = () => inbox;
await select('#personalTab').onclick();
let finishPoll;
inboxResponse = () => new Promise(resolve => { finishPoll = resolve; });
const oldPoll = poll();
open('tags');
assert.equal(select('#inboxTags').value, 'work\ncalls & errands');
select('#inboxTags').value = 'work\nHome\nhome';
// Another device added "new" while the editor was open. TickTick may reorder the result.
const current = { ...task, tags: [...task.tags, 'new'] };
const tagged = { ...task, tags: ['home', 'new', 'work'] };
assert.deepEqual(await submit([current, null, tagged]), [
  ['GET', read, undefined],
  ['POST', '/task/b', { id: 'b', projectId, tags: ['work', 'new', 'home'] }],
  ['GET', read, undefined],
]);
assert.equal(editor.open, false);
finishPoll(inbox);
await oldPoll;  // A stale poll cannot undo the verified edit.
assert.match(select('#inboxList').innerHTML, /<h3>home<\/h3>.*📋 Call &lt;office&gt;/);

open('tags');
select('#inboxTags').value = 'home';
await submit([tagged, null, tagged]);
failed(/tags/);
select('#inboxCancel').onclick();

open('date');
assert.equal(select('#inboxDate').value, '2026-12-25');
select('#inboxDate').value = '2027-07-15';
await submit([null, tagged]);
failed(/due date/);
const midnight = new Date('2027-07-15T00:00:00').toISOString();
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dated = { ...tagged, timeZone, dueDate: midnight, startDate: task.dueDate };
assert.deepEqual(await submit([null, dated]), [
  ['POST', '/task/b', { id: 'b', projectId, dueDate: midnight.replace('Z', '+0000'), isAllDay: true, timeZone }],
  ['GET', read, undefined],
]);
assert.equal(editor.open, false);
open('date');
assert.equal(select('#inboxDate').value, '2027-07-15');
await submit([null, { ...dated, dueDate: null }], 'clear');
failed(/start date/);
assert.deepEqual(await submit([null, { ...tagged, dueDate: null }], 'clear'), [
  ['POST', '/task/b', { id: 'b', projectId, dueDate: null, startDate: null }],
  ['GET', read, undefined],
]);
assert.equal(editor.open, false);
assert.match(select('#inboxList').innerHTML, /No due date · High priority/);

open('done');
await submit([new Error('offline')]);
failed(/offline/);
await submit([null, inbox]);
failed(/still in the Inbox/);
assert.deepEqual(await submit([null, { tasks: inbox.tasks.filter(t => t.id !== 'b') }]), [
  ['POST', read + '/complete', undefined], ['GET', listing, undefined],
]);
assert.equal(editor.open, false);
assert.equal(select('#inboxCount').textContent, '4 OPEN');
assert.doesNotMatch(select('#inboxList').innerHTML, /📋 Call/);
