import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const endpoint = 'https://api.ticktick.com/open/v1/project/6b20b8808f08c8ec3e94de8f/data';
const generated = '2026-12-14T12:30:00Z';
const projects = [
  { name: 'Bridge & Co', repo: 'bridge', live: 'https://example.org/app?a=1&b=2',
    tier: 1, state: 'In review',
    decision: { kind: 'pr', title: '👀 [build] Keep  <this> & "that"', url: 'https://example.org/pull/3' } },
  { name: 'Worker', repo: 'worker', live: null, tier: 2, state: 'Blocked',
    decision: { kind: 'issue', title: 'Which date?', url: 'https://example.org/issues/4' } },
  { name: 'Archive', repo: 'archive', live: null, tier: 3, state: 'Paused', decision: null },
];
const other = { title: 'Projects archive', content: 'unrelated' };
const note = { title: 'Projects', content: JSON.stringify({ generated, projects }) };
let tasks = [other, note];

// Run the real tab, polling and refresh handlers with a fixture TickTick response.
const elements = new Map();
function select(selector) {
  if (!elements.has(selector)) elements.set(selector, {
    style: {}, dataset: {}, addEventListener() {},
    setAttribute(name, value) { this[name] = String(value); },
  });
  return elements.get(selector);
}
const requests = [];
let poll;
const sandbox = vm.createContext({
  document: { querySelector: select, querySelectorAll: () => [], addEventListener() {} },
  localStorage: { getItem: () => null }, location: { hash: '' }, navigator: {},
  setInterval(fn) { poll = fn; }, clearInterval() {},
  async fetch(url, { method }) {
    requests.push([method, url]);
    return { ok: true, text: async () => JSON.stringify({ tasks: url === endpoint ? tasks : [] }) };
  },
});
vm.runInContext(readFileSync(new URL('../app.js', import.meta.url), 'utf8'), sandbox);

await select('#projectsTab').onclick();
assert.deepEqual(requests, [['GET', endpoint]]);
assert.equal(select('#projectsTab')['aria-pressed'], 'true');
assert.equal(select('#projectsView').hidden, false);
assert.equal(select('#queueView').hidden, true);
assert.equal(select('#personalView').hidden, true);
assert.equal(select('#btnNew').hidden, true);
const status = select('#projectsStatus');
const list = select('#projectsList');
assert.ok(status.innerHTML.includes(`datetime="${generated}"`));
assert.ok(status.innerHTML.includes(sandbox.localStamp(new Date(generated))));
const rows = list.innerHTML.split('<li>').slice(1);
assert.equal(rows.length, 3);
assert.match(rows[0], /Bridge &amp; Co.*In review/s);
assert.match(rows[0], /href="https:\/\/example.org\/app\?a=1&amp;b=2"[^>]*>Launch<\/a>/);
assert.match(rows[0], /PR.*href="https:\/\/example.org\/pull\/3"[^>]*>👀 \[build\] Keep  &lt;this&gt; &amp; &quot;that&quot;<\/a>/s);
assert.match(rows[1], /Worker.*Blocked.*Issue.*href="https:\/\/example.org\/issues\/4"[^>]*>Which date\?<\/a>/s);
assert.doesNotMatch(rows[1], /Launch/);
assert.match(rows[2], /Archive.*Paused/s);
assert.doesNotMatch(rows[2], /<a /);
assert.doesNotMatch(list.innerHTML, /<button/);

tasks = [other];
await poll();
assert.match(status.textContent, /Projects note missing/);
assert.equal(list.innerHTML, '');
tasks = [{ title: 'Projects', content: '{broken' }];
await select('#btnRefresh').onclick();
assert.match(status.textContent, /invalid JSON/);
assert.equal(list.innerHTML, '');
tasks = [note];
await poll();
assert.match(list.innerHTML, /Bridge &amp; Co/);
assert.deepEqual(requests, Array(4).fill(['GET', endpoint]));

await select('#personalTab').onclick();
assert.equal(select('#projectsView').hidden, true);
assert.equal(select('#projectsTab')['aria-pressed'], 'false');
assert.equal(select('#personalView').hidden, false);
assert.match(requests.at(-1)[1], /\/project\/inbox122211300\/data$/);

sandbox.renderProjects([{ title: 'Projects', content: JSON.stringify({ generated, projects: [
  { name: '<script>', state: '<bad>', live: 'javascript:alert(1)',
    decision: { kind: 'pr', title: 'Keep this title', url: 'data:text/html,unsafe' } },
] }) }]);
assert.doesNotMatch(list.innerHTML, /href=|<script>|<bad>/);
assert.match(list.innerHTML, /&lt;script&gt;.*&lt;bad&gt;.*Keep this title/s);
