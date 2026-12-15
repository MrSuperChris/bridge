import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
assert.match(html, /id="galleryTab" aria-controls="galleryView" aria-pressed="false">GALLERY/);
const gallery = html.match(/<section id="galleryView" aria-labelledby="galleryTab" hidden>(.*?)<\/section>/s)[1];
assert.doesNotMatch(gallery, /#\d/);
const rows = gallery.match(/<li>.*?<\/li>/gs);
assert.equal(rows.length, 4);
assert.match(rows[0], /Phyllotaxis Garden.*href="https:\/\/mrsuperchris.github.io\/phyllotaxis\/"/s);
for (const [i, title] of ['Deep Time', 'Daydreaming Simulator', 'Taliesin'].entries()) {
  const row = rows[i + 1];
  assert.ok(row.includes(title));
  assert.match(row, />not published</);
  assert.doesNotMatch(row, /<a\b|href=|<button/);
}

// Switching to Gallery pauses TickTick reads, including when the app wakes up.
const elements = new Map();
function select(selector) {
  if (!elements.has(selector)) elements.set(selector, {
    style: {}, dataset: {}, addEventListener() {},
    setAttribute(name, value) { this[name] = String(value); },
  });
  return elements.get(selector);
}
const events = {};
let poll;
let requests = 0;
const sandbox = vm.createContext({
  document: { querySelector: select, querySelectorAll: () => [],
    addEventListener(name, fn) { events[name] = fn; } },
  localStorage: { getItem: () => null }, location: { hash: '' }, navigator: {},
  setInterval(fn) { poll = fn; }, clearInterval() { poll = null; },
  async fetch() {
    requests++;
    return { ok: true, text: async () => '{"tasks":[]}' };
  },
});
vm.runInContext(readFileSync(new URL('../app.js', import.meta.url), 'utf8'), sandbox);
await select('#projectsTab').onclick();
await select('#galleryTab').onclick();
assert.equal(select('#galleryTab')['aria-pressed'], 'true');
assert.equal(select('#galleryView').hidden, false);
for (const selector of ['#queueView', '#personalView', '#projectsView', '#btnNew', '#btnRefresh', '#linkState', '.sweep']) {
  assert.equal(select(selector).hidden, true, selector);
}
events.visibilitychange();
assert.equal(poll, null);
assert.equal(requests, 1);

await select('#projectsTab').onclick();
assert.equal(select('#galleryTab')['aria-pressed'], 'false');
assert.equal(select('#galleryView').hidden, true);
assert.equal(select('#btnRefresh').hidden, false);
await poll();
assert.equal(requests, 3);
