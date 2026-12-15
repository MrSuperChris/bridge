/* ============================================================================
   BRIDGE — live console for the Claude Queue board.

   Talks straight to the TickTick Open API from the browser. That works because
   the API answers `Access-Control-Allow-Origin: *` and its preflight allows the
   `authorization` header on GET and POST alike (verified, not assumed) — so this
   needs no server, no proxy, and runs identically on desktop, Android and iPad.

   WRITE DISCIPLINE — copied deliberately from automation/ticktick_api.py, which
   encodes hazards that already cost something once:
     · POST a PARTIAL task ({id, projectId, ...changed}). TickTick merges fields,
       but REPLACES list fields wholesale. Inbox tag edits apply only the user's
       additions and removals to a fresh read of the task.
     · Content is read-then-appended. Never POST bare new content over a card, or
       prior "⚙claude:" / OUTCOME lines are gone.
     · A 200 proves nothing. Every write GETs the task back and confirms the value
       actually stored, and reports a real failure when it did not.
     · State is the kanban COLUMN. A state change preserves the title; legacy
       emoji prefixes are read only as a fallback for old, unfiled cards.
   ========================================================================= */

'use strict';

const API      = 'https://api.ticktick.com/open/v1';
const QUEUE_ID = '6a5061b78f0822486929571e';
const INBOX_ID = 'inbox122211300';
const BRIDGE_DATA_ID = '6b20b8808f08c8ec3e94de8f';
const TT_WEB   = 'https://ticktick.com/webapp/#p/' + QUEUE_ID + '/tasks/';

const LS = { token: 'bridge.token', poll: 'bridge.poll', red: 'bridge.redline', log: 'bridge.log' };

/* Workflow state is the kanban COLUMN a card sits in.

   ECOSYSTEM.md constraint F4 says the Open API "can't write tags or kanban
   columns". For columns that is FALSE in both directions — probed 2026-08-25
   against api.ticktick.com/open/v1, the same surface this app uses:
     · a partial POST CAN set columnId, and TickTick resolves columnName from it
     · a partial POST CAN move a card between columns
     · a title-only POST leaves an existing columnId untouched
   That last one is why the old design was worse than it looked. Writing only the
   title prefix never ejected a card from its column — it left the column STALE,
   so the two encodings drifted apart silently with nothing on screen to say so.

   `col` is an id, never a name: renaming a column in the TickTick UI must not
   silently re-bucket the board. Ids confirmed against the project's own column
   listing, not copied from a doc. */
const COLUMNS = {
  queued:  '6a8e3dc38f086ae6e266333d',   // "Queued"
  active:  '6a8e3dc58f086ae6e2663358',   // "Working"
  review:  '6a8e3dc68f0800ee150f8fe1',   // "Needs Review"
  blocked: '6a8e3dc88f08b397ec1c1f09',   // "Blocked"
  done:    '6a8e3dca8f0800ee150f902a',   // "Done"
  hold:    '6aa609568f084b1907fe4872',   // "Hold" — parked by Chris, not lost, not nagging
};
/* TickTick's own default bucket. A card here is UNFILED — it has a column but
   that column carries no state. NOT the same as a card with no columnId at all
   (run output, never filed); see classify() for why the difference matters. */
const UNFILED_COL = '6a665dfdad29ee62acac4bac';   // "Not Sectioned"

const STATES = [
  { key: 'queued',  glyph: '⬜', label: 'INTAKE',  color: 'var(--intake)',  cap: 8,  col: COLUMNS.queued  },
  { key: 'active',  glyph: '🔄', label: 'ACTIVE',  color: 'var(--active)',  cap: 1,  col: COLUMNS.active  },
  { key: 'review',  glyph: '👀', label: 'REVIEW',  color: 'var(--review)',  cap: 12, col: COLUMNS.review  },
  { key: 'blocked', glyph: '⛔', label: 'BLOCKED', color: 'var(--blocked)', cap: 3,  col: COLUMNS.blocked },
];
/* Reverse lookup, derived from STATES so the two cannot drift apart. */
const COL_STATE = Object.fromEntries(STATES.map(s => [s.col, s.key]));

/* Workflow writes use columns only. Legacy prefixes remain a read fallback
   for old unfiled cards; changing a state never renames a card. */

/* Not work — the system talking about itself. These belong in the log, not the
   manifest, or 16 daily digests bury the one card that needs a decision.
   🚨 was missing here and is in no STATE either, so the five "Sleeper Service is
   DOWN" cards matched nothing and were filtered out of BOTH lanes: the one alarm
   that says the automation stopped was the one thing the console could not show. */
const LOG_GLYPHS = { '☀': 'REPORT', '📋': 'TRIAGE', '✅': 'ALERT', '✔': 'DONE', '🚨': 'ALARM' };

const PRIORITIES = [ { v: 5, label: 'FIRST · 5' }, { v: 3, label: 'MID · 3' }, { v: 1, label: 'LAST · 1' }, { v: 0, label: 'NONE' } ];

const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ───────────────────────────── state ───────────────────────────── */

const app = {
  token: localStorage.getItem(LS.token) || '',
  poll:  +localStorage.getItem(LS.poll) || 60,
  red:   +localStorage.getItem(LS.red)  || 12,
  tasks: [], cards: [], logs: [], telemetry: null,
  filter: 'all', open: null,
  view: 'queue', timer: null, lastSync: null, inflight: new Set(),
};

/* ───────────────────────────── api ───────────────────────────── */

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      'Authorization': 'Bearer ' + app.token,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) throw new Error('401 — token rejected. Re-enter it in settings.');
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 160));
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const getBoard = ()    => call('GET', `/project/${QUEUE_ID}/data`);
const getInbox = ()    => call('GET', `/project/${INBOX_ID}/data`);
const getBridgeData = () => call('GET', `/project/${BRIDGE_DATA_ID}/data`);
const getTask  = (id)  => call('GET', `/project/${QUEUE_ID}/task/${id}`);

/* Partial POST — merges. Never include list fields (tags/items) here. */
const patch = (id, fields) => call('POST', `/task/${id}`, { id, projectId: QUEUE_ID, ...fields });

/* A 200 is not evidence. Read the value back and prove it stored. */
async function verify(id, checks) {
  const after = await getTask(id);
  const bad = Object.entries(checks)
    .filter(([f, want]) => after[f] !== want)
    .map(([f, want]) => `${f}: wanted ${JSON.stringify(want)}, stored ${JSON.stringify(after[f])}`);
  if (bad.length) throw new Error('Write did not stick (silent-drop):\n' + bad.join('\n'));
  return after;
}

async function writeField(id, fields) {
  await patch(id, fields);
  return verify(id, fields);
}

/* ───────────────────────────── parsing ───────────────────────────── */

/* These prefixes are written inconsistently: ☀️ and ✔️ carry a trailing U+FE0F
   variation selector, 👀 ⛔ 📋 🚨 do not. Slicing one code point off the front
   therefore leaves a stray U+FE0F behind on 30 of the live cards, and .trim()
   does not remove it — U+FE0F is a nonspacing mark, not whitespace. So it rode
   into every title the console printed and into every title it rewrote. */
const VS16 = '\uFE0F';   // spelled as an escape; the literal character is invisible

function firstGlyph(title) {
  const c = Array.from((title || '').trim())[0] || '';
  return c;
}

/* -> { glyph, rest }: the leading code point, and everything after it with any
   variation selector and surrounding whitespace stripped. */
function splitGlyph(title) {
  const t = (title || '').trim();
  let rest = Array.from(t).slice(1).join('');
  if (rest.startsWith(VS16)) rest = rest.slice(VS16.length);
  return { glyph: firstGlyph(t), rest: rest.trim() };
}

function classify(t) {
  const title = (t.title || '').trim();
  const { glyph: g, rest: afterGlyph } = splitGlyph(title);
  const glyphState = STATES.find(s => s.glyph === g) || null;
  const glyphLog = LOG_GLYPHS[g] || null;

  /* COLUMN FIRST — the column is the state. The prefix is a legacy fallback and
     only gets a vote when there is no column to ask. Three distinct cases:
       · a state column        -> that state, whatever the prefix claims
       · the Done column       -> finished work; belongs in the log, not the
                                  manifest, or the board never appears to drain
       · UNFILED_COL, or no columnId at all -> fall back to the prefix
     Unfiled and absent are NOT interchangeable. "Not Sectioned" is a real column
     a card can be dragged into; absent means never filed, which is every one of
     the run-output cards the workers post. The trap is treating "has a columnId"
     as "is filed" — that maps a Not-Sectioned card to no state AND skips the
     prefix fallback, and a real work card silently vanishes off the console. */
  const col = t.columnId || '';
  const stateKey = COL_STATE[col] || null;
  const inDone = col === COLUMNS.done;
  /* Hold is work Chris has consciously parked — real, his to act on, not now. It
     shares the log lane with Done for the same reason Done does: it must stay
     READABLE without joining the manifest, the gauges or the "waiting on you"
     counts, because a parked card that still nags is the thing Hold exists to fix.
     It is NOT in STATES on purpose. Every STATES entry gets a pressure gauge, and
     a gauge needs a cap; a cap of 0 makes `n > cap` true the moment a single card
     is parked, so Hold would sit permanently redlined — the exact opposite of a
     quiet lane. Handling it here costs one branch and gets it right.
     WITHOUT this, a Hold card matches no state and no log glyph, so BOTH filters
     in render() drop it and the card disappears from the console altogether. That
     is not a cosmetic bug: it is the graveyard, arrived on day one. */
  const inHold = col === COLUMNS.hold;
  const columnSpoke = Boolean(stateKey) || inDone || inHold;

  const st = stateKey ? STATES.find(s => s.key === stateKey)
           : columnSpoke ? null
           : glyphState;
  /* A Done card is finished work rather than a run report, but it shares the log
     lane, so it carries a logKind instead of a state. */
  /* A card in a column this build has never heard of used to match no state and no
     log glyph, so both filters in render() dropped it and it vanished from the
     console. Verified 2026-09-12 against a synthetic card. That is how adding the
     Hold column would have silently hidden six real cards, and it would happen
     again for the next column anyone creates. An unknown FILED column now falls
     into the log lane rather than off the board: worse placement is recoverable,
     invisibility is not. Not Sectioned is excluded because it is genuinely
     "unfiled" and already has its own prefix fallback above. */
  const inUnknownCol = Boolean(col) && !stateKey && !inDone && !inHold
                       && col !== UNFILED_COL;
  /* Not Sectioned falls back to the prefix — which worked until the prefixes were
     stripped from every work card on 2026-09-05. A work card dragged there now
     carries no glyph, matches nothing, and disappears. Three real cards were in
     exactly that state when this was written, two of them genuine captures.
     Deliberately narrow: it fires only for Not Sectioned with no recognised
     glyph. The telemetry card (📡, no column at all) is meant to match nothing
     and stay out of both lanes, and that is left intact. */
  const unfiledNoGlyph = col === UNFILED_COL && !glyphState && !glyphLog;
  const logKind = inDone ? (glyphLog || 'DONE')
                : inHold ? 'HOLD'
                : inUnknownCol ? 'FILED'
                : unfiledNoGlyph ? 'UNFILED'
                : st ? null
                : columnSpoke ? null
                : glyphLog;

  /* Strip the prefix only when the leading code point is a glyph we recognise —
     that is what makes it a prefix rather than the first letter of the title. */
  const rest = (glyphState || glyphLog) ? afterGlyph : title;
  const kindMatch = rest.match(/^\[([a-z]+)\]/i);
  const created = t.createdTime ? new Date(t.createdTime) : null;
  const modified = t.modifiedTime ? new Date(t.modifiedTime) : created;
  const content = t.content || '';
  return {
    raw: t, id: t.id, title,
    /* Show the glyph for the actual lane. An old title prefix may disagree with
       the current column; it must not affect the displayed workflow state. */
    glyph: st ? st.glyph : g,
    state: st ? st.key : null,
    stateDef: st || null,
    logKind: logKind || null,
    clean: kindMatch ? rest.slice(kindMatch[0].length).trim() : rest,
    kind: kindMatch ? kindMatch[1].toLowerCase() : null,
    priority: t.priority || 0,
    created, modified, content,
    /* The playbook parks cards on purpose and says explicitly not to keep
       surfacing them. A parked card is blocked by choice — it gets no beacon. */
    parked: /---\s*PARKED/i.test(content),
  };
}

/* Local time with the zone spelled out. Everything else that writes to these
   cards stamps local ("CLAIMED 2026-08-18 ~21:05 CDT"), so a UTC stamp from here
   would silently misorder the trail a later run reads back. */
function localStamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  let zone = '';
  try {
    zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(d).find(x => x.type === 'timeZoneName').value;
  } catch { /* fall back to no zone label rather than failing the write */ }
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}${zone ? ' ' + zone : ''}`;
}

const HOUR = 3600e3;
function ageMs(d) { return d ? Date.now() - d.getTime() : 0; }
function rel(d) {
  if (!d) return '—';
  const m = ageMs(d) / 60000;
  if (m < 1) return 'just now';
  if (m < 60) return Math.round(m) + 'm ago';
  const h = m / 60;
  if (h < 48) return Math.round(h) + 'h ago';
  return Math.round(h / 24) + 'd ago';
}

/* ───────────────────────────── render ───────────────────────────── */

function render() {
  app.cards = app.tasks.map(classify).filter(c => c.state);
  app.logs  = app.tasks.map(classify).filter(c => c.logKind);
  /* The heartbeat card wears a glyph in neither STATES nor LOG_GLYPHS, so the two
     filters above drop it on their own — it can never reach the manifest, the
     counts, or the ship's log. It is read here and nowhere else. */
  app.telemetry = parseTelemetry(app.tasks);
  renderNeedsYou();
  renderCore();
  renderGauges();
  renderSys();
  renderPause();
  renderFilters();
  renderList();
  renderLog();
}

function renderCore() {
  const panel = $('#corePanel');
  const active = app.cards.filter(c => c.state === 'active')
    .sort((a, b) => ageMs(b.modified) - ageMs(a.modified));
  const c = active[0];

  if (!c) {
    panel.dataset.core = 'idle';
    $('#coreState').textContent = 'BANKED';
    $('#coreTitle').textContent = 'Nothing claimed';
    $('#coreMeta').innerHTML = 'No run holds a card right now.';
    $('#coreOpen').hidden = true;
    return;
  }

  /* Held-for is the load-bearing number: a 🔄 card that nobody released is the
     system's classic silent failure — it looks busy and is actually stuck. */
  const hrs = ageMs(c.modified) / HOUR;
  const level = hrs > 12 ? 'stuck' : hrs > 6 ? 'warm' : 'run';
  panel.dataset.core = level;
  /* Slower pulse = staler claim. The console visibly loses urgency as it hangs. */
  panel.style.setProperty('--pulse', Math.min(9, 2.2 + hrs * 0.35).toFixed(2) + 's');

  $('#coreState').textContent = level === 'stuck' ? 'HELD LONG' : level === 'warm' ? 'RUNNING LONG' : 'RUNNING';
  $('#coreTitle').textContent = c.clean;
  $('#coreMeta').innerHTML =
    `${c.kind ? c.kind.toUpperCase() + ' · ' : ''}held <b>${hrs < 1 ? Math.round(hrs * 60) + 'm' : Math.round(hrs) + 'h'}</b>` +
    (active.length > 1 ? ` · <b>${active.length}</b> cards claimed at once` : '') +
    (level === 'stuck' ? '<br>Past 12h — check whether that run actually finished.' : '');
  const btn = $('#coreOpen');
  btn.hidden = false;
  btn.onclick = () => openCard(c.id);
}

function renderGauges() {
  const el = $('#gauges');
  el.innerHTML = '';
  const counts = {};
  STATES.forEach(s => counts[s.key] = app.cards.filter(c => c.state === s.key).length);
  $('#totalTag').textContent = app.cards.length + ' OPEN';

  STATES.forEach(s => {
    const n = counts[s.key];
    const cap = s.key === 'review' ? app.red : s.cap;
    const over = n > cap;
    const d = document.createElement('div');
    d.className = 'gauge' + (over ? ' redline' : '');
    d.style.setProperty('--c', s.color);
    d.style.setProperty('--fill', Math.min(100, cap ? (n / cap) * 100 : 0) + '%');
    d.innerHTML =
      `<div class="gauge-top"><span>${s.label}</span><span class="gauge-n">${n}</span></div>` +
      `<div class="gauge-track"><div class="gauge-fill"></div></div>` +
      `<div class="gauge-note">${over ? 'OVER' : 'OF'} ${cap}${over ? ' — BACK-PRESSURE' : ''}</div>`;
    d.onclick = () => { app.filter = app.filter === s.key ? 'all' : s.key; renderFilters(); renderList(); };
    el.appendChild(d);
  });
}

/* ─────────────────────────── "Needs you" (design part C) ───────────────────────────

   A daily "what needs me" list at the very top: the machine's own health verdict
   first, then one row per open card whose LATEST NEEDS band asks Chris for something.

   Item 1 reads part A's status card (automation/watchdog/watchdog.py) — a single
   card titled "🩺 System status", updated in place, whose first line is the verdict
   ("OK: …" / "PROBLEM …: …") and whose last data line is "updated <local time>".
   That stamp doubles as a dead-man's switch: stale means the machine itself is off.
   The card does not exist until part A merges, so its ABSENCE is a quiet neutral,
   never an alarm — the one thing this whole design exists to avoid is a false one.

   Item 2 is built from the four STATE columns only (app.cards). Hold and Done are
   Chris's own lanes — a parked card must not nag and a card he filed into Done is
   his call — so neither surfaces here, which app.cards already gives us for free. */

const STATUS_TITLE = '\u{1FA7A} System status';   // part A's watchdog status card
const STATUS_STALE_MS = 15 * 60e3;                // "updated" older than this ⇒ offline

/* Parse the status card if it is on the board. The "updated" stamp is written in the
   machine's LOCAL time with no zone (watchdog.py fmt_local: "YYYY-MM-DD HH:MM"), so it
   is read back as local time here — correct on Chris's own devices, which share that
   zone. Parsed by hand, not with new Date(): a space-separated stamp is not ISO and
   Safari (the iPad) returns Invalid Date for it. */
function parseStatus(tasks) {
  const t = (tasks || []).find(x => (x.title || '').trim().startsWith(STATUS_TITLE));
  if (!t) return null;
  const content = t.content || '';
  const first = (content.split('\n').find(l => l.trim()) || '').trim();
  const level = /^PROBLEM/i.test(first) ? 'problem' : /^OK/i.test(first) ? 'ok' : 'unknown';
  const needsChris = /NEEDS CHRIS/i.test(content);
  const fix = (content.match(/^\s*Fix:\s*(.+?)\s*$/mi) || [])[1] || null;
  const um = content.match(/^\s*updated\s+(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})/mi);
  const updated = um ? new Date(+um[1], +um[2] - 1, +um[3], +um[4], +um[5]) : null;
  return { id: t.id, verdict: first, level, needsChris, fix, updated };
}

/* answer (a question, blocking) reads loudest, then approve (a merge), then tick
   (finished — one gesture and it is gone). Same colour language as the NEEDS band. */
const NEEDY_VERBS = { answer: 0, approve: 1, tick: 2 };

function renderNeedsYou() {
  $('#needsYou').hidden = false;

  /* On a phone the list can run 50+ rows and many screens tall, which buries
     everything below it on the page — the SYSTEM panel's REMOTE PAUSE control most
     of all. So at phone width the list starts collapsed to its count (health and the
     count stay visible); a tap opens it. Desktop is unaffected — it defaults open.
     Decided once, then left to the toggle. matchMedia is absent under the test
     harness, which reads as desktop (open). */
  if (app.nyCollapsed === undefined) {
    const mq = typeof window !== 'undefined' && window.matchMedia
      && window.matchMedia('(max-width: 620px)');
    app.nyCollapsed = Boolean(mq && mq.matches);
  }

  /* ── health verdict, from part A's status card ── */
  const hEl = $('#nyHealth');
  const st = parseStatus(app.tasks);
  if (!st) {
    /* No status card yet (part A not merged). Say so quietly; never alarm. */
    hEl.hidden = false;
    hEl.dataset.level = 'none';
    hEl.innerHTML = `<span class="ny-h-label">MACHINE</span>` +
                    `<span class="ny-h-text">status not reported yet</span>`;
  } else {
    const stale = st.updated && (Date.now() - st.updated.getTime()) > STATUS_STALE_MS;
    const level = stale ? 'offline'
                : st.level === 'problem' ? (st.needsChris ? 'needs' : 'problem')
                : st.level === 'ok' ? 'ok' : 'none';
    const text = stale ? 'machine offline — last heard ' + rel(st.updated)
               : st.verdict + (st.level === 'problem' && st.fix ? ' — Fix: ' + st.fix : '');
    hEl.hidden = false;
    hEl.dataset.level = level;
    hEl.innerHTML = `<span class="ny-h-label">MACHINE</span>` +
                    `<span class="ny-h-text">${esc(text)}</span>` +
                    (st.updated && !stale ? `<span class="ny-h-age">${esc(rel(st.updated))}</span>` : '');
  }

  /* ── one row per card whose latest NEEDS band asks for something ── */
  const needy = app.cards
    .filter(c => !c.parked)
    .map(c => ({ c, nb: needsBand(c.content) }))
    .filter(x => x.nb && x.nb.verb && x.nb.verb in NEEDY_VERBS)
    .sort((a, b) => {
      const w = NEEDY_VERBS[a.nb.verb] - NEEDY_VERBS[b.nb.verb];
      return w !== 0 ? w : sortCards(a.c, b.c);
    });

  $('#nyCount').textContent = needy.length ? needy.length + ' WAITING' : 'CLEAR';
  const lEl = $('#nyList');
  lEl.innerHTML = '';

  /* The collapse toggle only earns its place when there is a list to hide. With
     nothing waiting there is nothing to bury, so hide the toggle, show the list
     open, and bail. */
  const toggle = $('#nyToggle');
  if (!needy.length) {
    toggle.hidden = true;
    lEl.hidden = false;
    lEl.innerHTML = `<p class="ny-empty">Nothing on the board is waiting on you.</p>`;
    return;
  }
  toggle.hidden = false;
  toggle.textContent = app.nyCollapsed ? 'SHOW ▾' : 'HIDE ▴';
  toggle.setAttribute('aria-expanded', String(!app.nyCollapsed));
  toggle.onclick = () => { app.nyCollapsed = !app.nyCollapsed; renderNeedsYou(); };
  lEl.hidden = app.nyCollapsed;

  needy.forEach(({ c, nb }) => {
    const b = document.createElement('button');
    b.className = 'ny-row';
    b.dataset.verb = nb.verb;
    b.innerHTML =
      `<span class="needs-chip" data-verb="${nb.verb}">${esc(nb.verb)}</span>` +
      `<span class="ny-row-title">${esc(c.clean || c.title)}</span>` +
      `<span class="ny-row-ask">${esc(nb.ask)}</span>`;
    b.onclick = () => openCard(c.id);
    lEl.appendChild(b);
  });
}

/* ─────────────────────────── telemetry (the G4 half-close) ───────────────────────────

   Sleeper Service cannot be reached from here — no port, no tunnel, G4 stands. But it
   can SPEAK, outbound, into the one place both ends already share: a card on this
   board (SleeperService/heartbeat.py, ~once a minute). So the system panel stops
   guessing "a run must have happened, there's a report card" and reads the machine's
   own words instead.

   Freshness comes from the payload's `written` field, NOT the task's modifiedTime:
   VERIFIED 2026-09-01 that TickTick's Open API does NOT bump modifiedTime on a
   content-only update — the content changes and modifiedTime stays frozen at
   creation. Trusting modifiedTime here would peg the age at "hours" forever and
   report a healthy dispatcher as dead. (A pleasant side effect: the card does not
   churn in TickTick's own UI, and TRIAGE's modified-since checks ignore it.)

   Silence must read as silence. No card, unparseable card, or a stale one all fall
   back to the old inferred rows with the panel honestly labelled — never to a
   cheerful default. That is the failure the System Console had. */

const TELEMETRY_GLYPH = '\u{1F4E1}';
const TELEM_OK_MS = 3 * 60e3;    // written within 3 min: the writer is alive
const TELEM_WARN_MS = 15 * 60e3; // the watchdog relaunches within ~5, so 15 is real trouble

/* The inbound half of the pause (see index.html #pauseCtl and SleeperService/
   heartbeat.py). A one-line marker appended to the telemetry card; heartbeat reads
   it, calls remote_pause, and the result returns in the next payload's `pause`.
   The marker carries a DURATION so the PC clock is authoritative (no device skew),
   and a NONCE so the PC applies each tap exactly once even if its own rewrite of
   the card lagged. Must stay byte-compatible with heartbeat.parse_pause_marker:
   `@@REMOTE-PAUSE@@ {json}` on ONE line, action "set" (hours, note) or "clear". */
const PAUSE_MARKER = '@@REMOTE-PAUSE@@';
const PAUSE_HOURS = [1, 2, 4];   // the quick-pick durations offered on the control

function parseTelemetry(tasks) {
  const t = (tasks || []).find(x => (x.title || '').trim().startsWith(TELEMETRY_GLYPH));
  if (!t) return null;
  const m = (t.content || '').match(/```json\s*([\s\S]*?)```/);
  if (!m) return null;
  let p;
  try { p = JSON.parse(m[1]); } catch { return null; }
  if (!p || typeof p.written_epoch !== 'number') return null;
  return { id: t.id, payload: p, age: Date.now() - p.written_epoch * 1000 };
}

/* Next time an armed rule's window opens. Days are the rule's own short names, and
   the window's left half is the start — same shape presence.py gates on. */
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function nextFire(rule, from = new Date()) {
  const start = (rule.window || '').split('-')[0];
  const hm = /^(\d{1,2}):(\d{2})$/.exec(start || '');
  if (!hm || !(rule.days || []).length) return null;
  for (let i = 0; i < 8; i++) {
    const d = new Date(from);
    d.setDate(d.getDate() + i);
    d.setHours(+hm[1], +hm[2], 0, 0);
    if (d > from && rule.days.includes(DAYS[d.getDay()])) return d;
  }
  return null;
}

function renderSys() {
  const el = $('#sysStrip');
  const tag = $('#sysTag');
  const needAnswer = app.cards.filter(c => c.state === 'blocked' && !c.parked).length;
  const needRow = ['NEEDS YOU', needAnswer ? needAnswer + ' blocked' : 'nothing blocked',
                   needAnswer ? 'warn' : 'ok'];
  const syncRow = ['SYNCED', app.lastSync ? rel(app.lastSync) : '—', 'ok'];

  const t = app.telemetry;
  if (t && t.age < TELEM_WARN_MS) {
    const p = t.payload;
    const live = t.age < TELEM_OK_MS;
    tag.textContent = live ? 'LIVE' : 'LATE';
    tag.title = live
      ? 'Read from the dispatcher’s own heartbeat card, written on the machine'
      : 'The dispatcher’s heartbeat is late — it may have stopped';

    const armed = (p.routines || []).filter(r => r.enabled);
    const next = armed.map(r => ({ r, at: nextFire(r) })).filter(x => x.at)
      .sort((a, b) => a.at - b.at)[0];
    /* Real last-fired from the machine, not "a report card exists, so probably". */
    const fired = (p.routines || []).map(r => r.last_fired && new Date(r.last_fired))
      .filter(d => d && !isNaN(d)).sort((a, b) => b - a)[0];

    const idleMin = Math.round((p.idle_seconds || 0) / 60);
    const where = p.present
      ? 'at the machine' + (p.presence_source === 'manual' ? ' (manual)' : '')
      : 'away ' + idleMin + 'm' + (p.presence_source === 'manual' ? ' (manual)' : '');

    el.innerHTML = [
      ['DISPATCHER', live ? 'UP · heard ' + relMs(t.age) : 'LATE · ' + relMs(t.age),
       live ? 'ok' : 'warn'],
      ['CHRIS', where + ' — as this PC sees it', 'ok'],
      ['LAST RUN', fired ? rel(fired) : 'never', fired && ageMs(fired) > 30 * HOUR ? 'warn' : 'ok'],
      ['NEXT RUN', next ? next.r.name + ' ' + whenShort(next.at) : 'nothing armed',
       next ? 'ok' : 'warn'],
      needRow, syncRow,
    ].map(([k, v, ok]) =>
      `<div class="sys-row" data-ok="${ok}"><span>${k}</span><b>${esc(v)}</b></div>`).join('');
    return;
  }

  /* No usable telemetry. Fall back to the original board-derived inference, and say
     so — including WHY, when a heartbeat card exists but has gone quiet. */
  const runs = app.logs
    .filter(c => c.logKind === 'REPORT' || c.logKind === 'TRIAGE')
    .sort((a, b) => (b.created || 0) - (a.created || 0));
  const last = runs[0];
  const hrs = last ? ageMs(last.created) / HOUR : Infinity;
  const runOk = hrs > 30 ? 'bad' : hrs > 18 ? 'warn' : 'ok';

  tag.textContent = t ? 'NO SIGNAL' : 'INFERRED';
  tag.title = t
    ? 'The dispatcher stopped writing its heartbeat — these rows are guesses from the board'
    : 'Derived from cards on the board, not from the machine';

  const rows = [];
  if (t) rows.push(['DISPATCHER', 'SILENT ' + relMs(t.age), 'bad']);
  rows.push(
    ['LAST RUN', last ? rel(last.created) : 'none on board', runOk],
    ['DISPATCH', hrs > 30 ? 'NO RUN 30h+' : hrs > 18 ? 'QUIET' : 'NOMINAL', runOk],
    needRow, syncRow);
  el.innerHTML = rows.map(([k, v, ok]) =>
    `<div class="sys-row" data-ok="${ok}"><span>${k}</span><b>${esc(v)}</b></div>`).join('');
}

/* Ages here are seconds-to-minutes, where rel()'s "just now" hides exactly the
   detail that matters — whether the last write was 40s or 4 minutes ago. */
function relMs(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return s + 's ago';
  const m = Math.round(s / 60);
  return m < 60 ? m + 'm ago' : Math.round(m / 60) + 'h ago';
}

function whenShort(d) {
  const p = n => String(n).padStart(2, '0');
  const days = Math.floor((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5);
  const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : DAYS[d.getDay()];
  return `${when} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ─────────────────────────── remote-work pause ───────────────────────────
   The pause the PC reads from remote-pause.json can only be set at the keyboard,
   which is where Chris is NOT when he picks up the iPad. This is the off-machine
   setter: write a marker to the telemetry card, let heartbeat apply it, read the
   result back from the dispatcher's own next payload. The write is not the proof —
   the `pause` block the PC publishes is, and that is a genuinely different path
   (PC wrote the file, heartbeat republished it) than the marker this sent. */

/* The telemetry card id: preferred from a parsed heartbeat, but fall back to a
   glyph scan so the control still works when the payload is briefly unparseable
   (the card exists; only its JSON is momentarily off). null = no card at all. */
function telemetryCardId() {
  if (app.telemetry && app.telemetry.id) return app.telemetry.id;
  const t = (app.tasks || []).find(x => (x.title || '').trim().startsWith(TELEMETRY_GLYPH));
  return t ? t.id : null;
}

function pauseMarkerLine(action, hours) {
  const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const req = action === 'set'
    ? { action: 'set', hours, note: 'via Bridge', nonce }
    : { action: 'clear', nonce };
  return PAUSE_MARKER + ' ' + JSON.stringify(req);   // one line: parser reads {…} up to \n
}

async function sendPause(action, hours) {
  const id = telemetryCardId();
  if (!id) {
    status('#pauseStatus', 'No telemetry card on the board yet — the dispatcher has not published one, so there is nothing to write a pause to.', 'err');
    return;
  }
  const human = action === 'set' ? `Pause the collision-sensitive routines for ${hours}h?`
                                 : 'Resume now — clear the remote pause?';
  const live = app.telemetry && app.telemetry.age < TELEM_WARN_MS;
  const warn = live ? '' : '\n\nThe dispatcher looks SILENT right now — it will only apply this once its heartbeat is back, so it may not take effect immediately.';
  if (!confirm(human + '\n\nBridge writes a marker to the telemetry card; the PC applies it within about a minute. Nothing happens on your device.' + warn)) return;

  await guarded(async () => {
    /* Read-then-append, the house rule — but do NOT strict-verify the content back:
       heartbeat may already have consumed the marker (that is the design), so a
       read-back that no longer shows it is success, not failure. The real check is
       the `pause` block the dispatcher publishes next, surfaced by renderPause. */
    const fresh = await getTask(id);
    const next = (fresh.content || '').replace(/\s*$/, '') + '\n' + pauseMarkerLine(action, hours) + '\n';
    const saved = await patch(id, { content: next });
    if (!saved) throw new Error('No response to the write — nothing was sent.');
    return action === 'set'
      ? `Pause request sent — the dispatcher applies it within ~1 min. Watch REMOTE PAUSE.`
      : `Resume request sent — the pause clears within ~1 min.`;
  }, '#pauseStatus');
}

function renderPause() {
  const stateEl = $('#pauseState');
  const btns = $('#pauseBtns');
  const hint = $('#pauseHint');
  if (!stateEl || !btns) return;
  btns.innerHTML = '';

  const pause = app.telemetry && app.telemetry.payload && app.telemetry.payload.pause;
  const live = app.telemetry && app.telemetry.age < TELEM_WARN_MS;
  const mk = (label, on) => {
    const b = document.createElement('button');
    b.className = 'btn btn-ghost pause-btn';
    b.textContent = label;
    b.onclick = on;
    return b;
  };

  if (pause && typeof pause.seconds_left === 'number' && pause.seconds_left > 0) {
    const mins = Math.max(1, Math.round(pause.seconds_left / 60));
    stateEl.textContent = 'ON · ' + (mins < 60 ? mins + 'm left' : Math.round(mins / 60) + 'h left');
    stateEl.dataset.on = 'yes';
    const resume = mk('RESUME NOW', () => sendPause('clear'));
    resume.className = 'btn btn-primary pause-btn';
    btns.appendChild(resume);
    PAUSE_HOURS.forEach(h => btns.appendChild(mk('+' + h + 'h', () => sendPause('set', h))));
    hint.hidden = false;
    hint.textContent = pause.note
      ? 'Set ' + (pause.note) + '. Builds that could collide with your remote work are suppressed until it lapses or you resume.'
      : 'Builds that could collide with your remote work are suppressed until it lapses or you resume.';
  } else {
    stateEl.textContent = 'off';
    stateEl.dataset.on = 'no';
    PAUSE_HOURS.forEach(h => btns.appendChild(mk('PAUSE ' + h + 'h', () => sendPause('set', h))));
    hint.hidden = live;   // only explain the caveat when the dispatcher is quiet
    if (!live) hint.textContent = 'The dispatcher is silent — a pause set now applies only once its heartbeat returns.';
  }
}

function renderFilters() {
  const el = $('#filters');
  const mk = (key, label, color) => {
    const b = document.createElement('button');
    b.className = 'filter';
    b.textContent = label;
    b.setAttribute('aria-pressed', app.filter === key);
    if (color) b.style.setProperty('--c', color);
    b.onclick = () => { app.filter = key; renderFilters(); renderList(); };
    return b;
  };
  el.innerHTML = '';
  el.appendChild(mk('all', 'ALL ' + app.cards.length));
  STATES.forEach(s => {
    const n = app.cards.filter(c => c.state === s.key).length;
    if (n) el.appendChild(mk(s.key, `${s.glyph} ${s.label} ${n}`, s.color));
  });
  $('#filterTag').textContent = app.filter === 'all' ? 'ALL'
    : (STATES.find(s => s.key === app.filter) || {}).label || 'ALL';
}

/* Pick order first (priority 5 goes first — it is order, not urgency), then
   oldest first inside a band, because the oldest is what is actually rotting. */
function sortCards(a, b) {
  if (b.priority !== a.priority) return b.priority - a.priority;
  return (a.created || 0) - (b.created || 0);
}

function rowFor(c) {
  const b = document.createElement('button');
  b.className = 'row';
  const def = c.stateDef;
  b.style.setProperty('--c', def ? def.color : 'var(--log)');
  /* Edge thickness carries pick order: the card a run takes next is the fattest. */
  b.style.setProperty('--edge', c.priority >= 5 ? '4px' : c.priority >= 3 ? '2px' : '1px');

  if (c.state === 'blocked' && !c.parked) {
    b.classList.add('beacon');
    const days = ageMs(c.modified) / (24 * HOUR);
    /* More insistent the longer it has sat unanswered. */
    b.style.setProperty('--beat', Math.max(1.4, 6 - days * 0.5).toFixed(1) + 's');
  }

  const bits = [];
  if (c.kind) bits.push(`<span class="kind">${esc(c.kind.toUpperCase())}</span>`);
  bits.push(esc(rel(c.created)));
  if (c.parked) bits.push('PARKED');
  /* The verb alone, so a lane can be triaged without opening anything. "nothing"
     is styled quiet rather than loud: the whole value is that those cards stop
     competing for attention with the ones that actually want something. */
  const need = needsBand(c.content);
  if (need && need.verb) {
    bits.push(`<span class="needs-chip" data-verb="${need.verb}">${esc(need.verb)}</span>`);
  }
  const pri = PRIORITIES.find(p => p.v === c.priority);

  b.innerHTML =
    `<span class="row-glyph">${c.glyph}</span>` +
    `<span class="row-main"><span class="row-title">${esc(c.clean || c.title)}</span>` +
    `<span class="row-sub">${bits.join('<span></span>')}</span></span>` +
    `<span class="row-pri">${c.priority ? 'P' + c.priority : '—'}</span>`;
  b.title = pri ? pri.label : '';
  b.onclick = () => openCard(c.id);
  return b;
}

function renderList() {
  const el = $('#cardList');
  el.innerHTML = '';
  let cards = app.cards.slice();
  if (app.filter !== 'all') cards = cards.filter(c => c.state === app.filter);

  if (!cards.length) { el.innerHTML = '<p class="empty">NOTHING IN THIS LANE</p>'; return; }

  if (app.filter === 'all') {
    STATES.forEach(s => {
      const grp = cards.filter(c => c.state === s.key).sort(sortCards);
      grp.forEach(c => el.appendChild(rowFor(c)));
    });
  } else {
    cards.sort(sortCards).forEach(c => el.appendChild(rowFor(c)));
  }
}

function renderLog() {
  const el = $('#logList');
  $('#logCount').textContent = app.logs.length;
  el.innerHTML = '';
  app.logs
    .sort((a, b) => (b.created || 0) - (a.created || 0))
    .slice(0, 40)
    .forEach(c => {
      const r = rowFor(c);
      r.querySelector('.row-pri').textContent = c.logKind;
      el.appendChild(r);
    });
}

/* ───────────────────────────── projects ───────────────────────────── */

function projectsMessage(message) {
  $('#projectsStatus').textContent = message;
  $('#projectsList').innerHTML = '';
}

function projectRow({ name, live, state, decision }) {
  // Both destinations come from the note. Escaping alone would allow javascript: URLs.
  const webLink = url => typeof url === 'string' && /^https?:\/\/\S+$/i.test(url);
  const launch = webLink(live)
    ? `<a href="${esc(live)}" target="_blank" rel="noopener" aria-label="Launch ${esc(name)}">Launch</a>`
    : '';
  let ask = '';
  if (decision) {
    const title = esc(decision.title);
    const link = webLink(decision.url)
      ? `<a href="${esc(decision.url)}" target="_blank" rel="noopener">${title}</a>`
      : title;
    ask = `<div class="project-decision"><span>${decision.kind === 'pr' ? 'PR' : 'Issue'}</span> ${link}</div>`;
  }
  return `<li><div><strong>${esc(name)}</strong><div class="project-state">${esc(state)}</div></div>
    ${launch}${ask}</li>`;
}

function renderProjects(tasks) {
  const note = tasks.find(task => task.title === 'Projects');
  if (!note) return projectsMessage('Projects note missing from Bridge data.');

  let data;
  try { data = JSON.parse(note.content); }
  catch { return projectsMessage('The Projects note contains invalid JSON.'); }
  if (typeof data?.generated !== 'string' || !Number.isFinite(Date.parse(data.generated)) ||
      !Array.isArray(data.projects) || !data.projects.every(p => typeof p?.name === 'string')) {
    return projectsMessage('The Projects note has an invalid format.');
  }

  const stamp = localStamp(new Date(data.generated));
  $('#projectsStatus').innerHTML = `Generated <time datetime="${esc(data.generated)}">${esc(stamp)}</time>` +
    (data.projects.length ? '' : ' · No projects listed.');
  $('#projectsList').innerHTML = data.projects.map(projectRow).join('');
}

/* ───────────────────────────── personal ───────────────────────────── */

/* One row per open task. The first tag names its group, the rest stay on the
   row. Inbox titles and glyphs have no Queue workflow meaning. */
function groupInbox(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    if (task.status != null && task.status !== 0) continue;
    const tag = task.tags?.[0] || '';
    if (!groups.has(tag)) groups.set(tag, []);
    groups.get(tag).push(task);
  }
  // Alphabetical groups, with untagged tasks last.
  return [...groups].sort(([a], [b]) => a && b ? a.localeCompare(b) : Number(!a) - Number(!b));
}

function inboxDue(task, forInput = false) {
  if (!task.dueDate) return forInput ? '' : 'No due date';
  const date = new Date(task.dueDate);
  // The picker uses YYYY-MM-DD, in the same zone as the displayed date.
  const format = timeZone => forInput
    ? date.toLocaleDateString('sv-SE', { timeZone })
    : 'Due ' + date.toLocaleDateString(undefined, { dateStyle: 'medium', timeZone });
  if (!task.isAllDay) {
    if (forInput) return format();
    return 'Due ' + date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
  // Keep the task's calendar day when travelling. A missing or unsupported
  // time zone should never prevent the rest of the Inbox from loading.
  if (task.timeZone) {
    try {
      return format(task.timeZone);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
    }
  }
  return (forInput ? '' : 'Due ') + task.dueDate.slice(0, 10);
}

// Chris's own titles and tags, shown exactly as he wrote them.
function inboxText(text) {
  return esc(text);
}

let inboxTasks = [];

function renderInbox(tasks) {
  inboxTasks = tasks;
  const groups = groupInbox(tasks);
  const count = groups.reduce((n, [, rows]) => n + rows.length, 0);
  $('#inboxCount').textContent = count + ' OPEN';
  const priority = { 5: 'High priority', 3: 'Medium priority', 1: 'Low priority', 0: 'No priority' };
  $('#inboxList').innerHTML = groups.map(([tag, rows]) =>
    `<h3>${inboxText(tag || 'Untagged')}</h3><ul>` +
    rows.map(task => {
      const extra = (task.tags || []).slice(1).map(inboxText);
      const meta = [inboxText(inboxDue(task)), priority[task.priority] || 'No priority', ...extra];
      return `<li><div class="inbox-task"><span>${inboxText(task.title)}</span><div>${meta.join(' · ')}</div></div>
        <div class="inbox-actions" data-id="${esc(task.id)}">
          <button class="btn" data-action="tags">TAGS</button>
          <button class="btn" data-action="date">DUE</button>
          <button class="btn btn-done" data-action="done">DONE</button>
        </div></li>`;
    }).join('') + '</ul>'
  ).join('') || '<p class="empty">NO OPEN INBOX TASKS</p>';
}

async function getInboxTask(id) {
  const task = await call('GET', `/project/${INBOX_ID}/task/${id}`);
  if (task?.id !== id) throw new Error('Could not read the Inbox task.');
  return task;
}

// TickTick lowercases and reorders tags. Only apply the difference between
// the editor's original and edited values, even if the listing is stale.
function tagSet(tags) {
  return new Set((tags || []).map(t => t.trim().toLowerCase()).filter(Boolean));
}

async function updateInboxTags(task, text) {
  const original = tagSet(task.tags);
  const edited = tagSet(text.split('\n'));
  const tags = tagSet((await getInboxTask(task.id)).tags);
  for (const tag of original) if (!edited.has(tag)) tags.delete(tag);
  for (const tag of edited) if (!original.has(tag)) tags.add(tag);
  await call('POST', `/task/${task.id}`, { id: task.id, projectId: INBOX_ID, tags: [...tags] });
  const after = await getInboxTask(task.id);
  const stored = tagSet(after.tags);
  if (tags.size !== stored.size || [...tags].some(tag => !stored.has(tag))) {
    throw new Error('TickTick did not save the expected tags.');
  }
  return after;
}

async function updateInboxDate(id, day) {
  const fields = day === null ? { dueDate: null, startDate: null } : {
    dueDate: new Date(day + 'T00:00:00').toISOString().replace('Z', '+0000'),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, isAllDay: true,
  };
  await call('POST', `/task/${id}`, { id, projectId: INBOX_ID, ...fields });
  const after = await getInboxTask(id);
  if (day) {
    if (!after.isAllDay || inboxDue(after, true) !== day) throw new Error('TickTick did not save the due date.');
  } else if (after.dueDate || after.startDate) {
    throw new Error('TickTick did not clear both the due date and start date.');
  }
  return after;
}

async function completeInboxTask(id) {
  await call('POST', `/project/${INBOX_ID}/task/${id}/complete`);
  const inbox = await getInbox();
  if (!Array.isArray(inbox?.tasks)) throw new Error('Could not verify the Inbox listing.');
  if (inbox.tasks.some(t => t.id === id)) throw new Error('The task is still in the Inbox.');
  return inbox.tasks;
}

function openInboxEditor(task, action) {
  const editor = $('#inboxEditor');
  const date = $('#inboxDate');
  const tags = $('#inboxTags');
  $('#inboxTitle').textContent = task.title;
  $('#inboxTagField').hidden = action !== 'tags';
  $('#inboxDateField').hidden = $('#inboxClear').hidden = action !== 'date';
  date.required = action === 'date';
  date.value = inboxDue(task, true);
  tags.value = (task.tags || []).join('\n');
  $('#inboxSave').textContent = action === 'done' ? 'MARK DONE' : 'SAVE';
  status('#inboxStatus', null);
  $('#inboxCancel').onclick = () => editor.close();
  $('#inboxForm').onsubmit = async e => {
    e.preventDefault();
    const controls = $$('#inboxForm button, #inboxDate, #inboxTags');
    controls.forEach(el => el.disabled = true);
    editor.oncancel = event => event.preventDefault();
    status('#inboxStatus', 'Saving…');
    try {
      if (action === 'done') {
        renderInbox(await completeInboxTask(task.id));
      } else {
        const after = action === 'tags'
          ? await updateInboxTags(task, tags.value)
          : await updateInboxDate(task.id, e.submitter?.value === 'clear' ? null : date.value);
        renderInbox(inboxTasks.map(t => t.id === task.id ? after : t));
      }
      editor.close();
      toast(action === 'done' ? 'Task completed.' : 'Task updated.', 'ok');
    } catch (error) {
      status('#inboxStatus', error.message, 'err');
    } finally {
      controls.forEach(el => el.disabled = false);
      editor.oncancel = null;
    }
  };
  editor.showModal();
}

/* ───────────────────────────── detail ───────────────────────────── */

/* Quotes MUST be escaped, not just angle brackets. renderBody() interpolates
   matched URLs into href="…", so an unescaped " in card text closes the
   attribute and injects a live event handler — verified exploitable before this
   was added. Escaping quotes leaves them as &quot; inside the attribute, which
   decodes harmlessly and cannot break out. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* Card bodies follow the worker's own conventions — "--- OUTCOME ---" bands,
   Repo:/Source: lines, absolute Windows paths, URLs. Rendering those as
   structure is the difference between a wall of text and something readable on
   a phone at 6am. */
/* The last `--- NEEDS: <verb> — <ask> ---` band in a card body, or null.
   LAST one wins, matching the worker rule and TRIAGE 7b's positional convention:
   runs append a fresh band rather than editing the old one, so the newest is the
   current ask and everything above it is history. Returns the verb separately
   because the list row shows only that — the whole point is that a card needing
   nothing can be recognised without opening it. */
function needsBand(text) {
  const all = [...(text || '').matchAll(/^---\s*NEEDS:\s*(.+?)\s*---\s*$/gm)];
  if (!all.length) return null;
  const ask = all[all.length - 1][1].trim();
  /* tick is its own verb, not a flavour of nothing: completing a card is Chris's
     act alone, so finished work still needs one gesture from him. Calling that
     'nothing' once made the board announce "28 to review, 25 need nothing". */
  const verb = (ask.match(/^(approve|answer|tick|nothing)\b/i) || [])[1];
  return { ask, verb: verb ? verb.toLowerCase() : null };
}

function renderBody(text) {
  let h = esc(text || '(no body)');
  h = h.replace(/^---\s*(.+?)\s*---\s*$/gm, (_, t) => `<span class="sec">${t}</span>`);
  h = h.replace(/(https?:\/\/[^\s<)]+)/g, u => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
  h = h.replace(/([A-Z]:\\[^\s<]+|(?:^|\s)[\w.-]+\/[\w./-]+\.(?:md|py|ts|tsx|js|json|html))/g,
    m => `<span class="path">${m}</span>`);
  return h;
}

function segButtons(host, opts, current, onPick) {
  host.innerHTML = '';
  opts.forEach(o => {
    const b = document.createElement('button');
    b.textContent = o.label;
    b.setAttribute('aria-pressed', o.value === current);
    if (o.color) b.style.setProperty('--c', o.color);
    b.onclick = () => onPick(o.value);
    host.appendChild(b);
  });
}

function openCard(id) {
  const c = app.cards.concat(app.logs).find(x => x.id === id);
  if (!c) return;
  app.open = c;

  const def = c.stateDef;
  const sheet = $('#detail');
  sheet.hidden = false;
  status('#dStatus', null);

  const dState = $('#dState');
  dState.textContent = def ? def.glyph + ' ' + def.label : (c.logKind || 'CARD');
  dState.style.setProperty('--c', def ? def.color : 'var(--log)');
  const dPri = $('#dPri');
  dPri.textContent = c.priority ? 'PICK ' + c.priority : 'NO PRIORITY';
  dPri.style.setProperty('--c', def ? def.color : 'var(--log)');
  $('#dAge').textContent = 'created ' + rel(c.created) + ' · changed ' + rel(c.modified);
  $('#dTitle').textContent = c.clean || c.title;
  /* Hoist the ask to the top. It stays in the body too — the body is the source
     of truth several consumers read, and stripping it there would break them. */
  const needs = needsBand(c.content);
  const dNeeds = $('#dNeeds');
  dNeeds.hidden = !needs;
  if (needs) {
    dNeeds.dataset.verb = needs.verb || 'other';
    dNeeds.innerHTML = `<span class="needs-verb">${esc(needs.verb || 'needs')}</span>` +
                       `<span class="needs-ask">${esc(needs.ask)}</span>`;
    /* A tick card is finished work waiting on the one gesture only Chris can make:
       the completing tap. That control (COMPLETE CARD) lives at the very bottom of
       the sheet — on a phone, several screens below this band — so on mobile the ask
       and the action are a long scroll apart and worded differently. Put the action
       right here beside the ask, worded to match "tick", so they are one tap apart. */
    if (needs.verb === 'tick') {
      const tickBtn = document.createElement('button');
      tickBtn.id = 'dNeedsTick';
      tickBtn.className = 'btn btn-done needs-tick';
      tickBtn.textContent = 'TICK OFF CARD';
      tickBtn.onclick = () => completeCard(c);
      dNeeds.appendChild(tickBtn);
    }
  }
  $('#dBody').innerHTML = renderBody(c.content);
  $('#dEdit').value = c.content || '';
  $('#dAppend').value = '';
  $('#dTickTick').href = TT_WEB + c.id;

  /* State controls belong only to work cards. A run-output card (☀️/📋/✅/✔️,
     classified with state === null) has no workflow state, and offering it the
     buttons is exactly how a report gets promoted into the work manifest — the
     detail view opens cards and logs alike, so the guard has to live here. Hide
     the buttons and show a note for anything with no state. */
  const isWork = Boolean(c.state);
  const stateBtns = $('#dStateBtns');
  stateBtns.hidden = !isWork;
  $('#dStateNote').hidden = isWork;
  if (isWork) {
    segButtons(stateBtns,
      STATES.map(s => ({ value: s.key, label: s.glyph + ' ' + s.label, color: s.color })),
      c.state, v => setState(c, v));
  } else {
    stateBtns.innerHTML = '';
  }

  segButtons($('#dPriBtns'),
    PRIORITIES.map(p => ({ value: p.v, label: p.label, color: def ? def.color : null })),
    c.priority, v => setPriority(c, v));

  /* Offer the merge approval only when the card's own ask can be acted on. */
  const merge = mergeAsk(c.content);
  $('#dMergeGroup').hidden = !merge;
  if (merge) {
    const live = !INERT_ON_MERGE.includes(merge.repo);
    $('#dMergeHint').textContent =
      `${merge.branch} → ${merge.repo} @ ${merge.sha}. Merged by the next run`
      + (live ? ', and this repo goes live on merge.' : '.');
    $('#dApproveMerge').onclick = () => approveMerge(c, merge);
  }

  $('#dAppendBtn').onclick = () => appendNote(c);
  $('#dEditBtn').onclick   = () => saveBody(c);
  /* Keep the bottom control's wording in step with the ask: on a tick card both
     complete controls (this one and the inline one in the band above) read "TICK
     OFF CARD", so the word in the band and the button plainly match. Every other
     card keeps the generic label. */
  const dComplete = $('#dComplete');
  dComplete.textContent = (needs && needs.verb === 'tick') ? 'TICK OFF CARD' : 'COMPLETE CARD';
  dComplete.onclick  = () => completeCard(c);
}

function closeDetail() { $('#detail').hidden = true; app.open = null; }

function status(sel, msg, kind) {
  const el = $(sel);
  if (!msg) { el.hidden = true; return; }
  el.hidden = false; el.textContent = msg; el.dataset.kind = kind || 'busy';
}

function toast(msg, kind) {
  const t = $('#toast');
  t.hidden = false; t.textContent = msg; t.dataset.kind = kind || '';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 3400);
}

/* ───────────────────────────── writes ───────────────────────────── */

async function guarded(fn, statusSel) {
  try {
    status(statusSel, 'Writing…', 'busy');
    const msg = await fn();
    status(statusSel, msg, 'ok');
    toast(msg, 'ok');
    await refresh(true);
    return true;
  } catch (e) {
    status(statusSel, e.message, 'err');
    toast('Write failed', 'err');
    return false;
  }
}

/* State changes write only the column and preserve the existing title.
   writeField() then re-reads and strict-compares every field it sent, which
   quietly turns each state tap into a live probe of the columnId write path: if
   TickTick ever starts dropping columnId the way it drops tags, this raises a
   red "Write did not stick" on screen instead of silently rotting the board. */
async function setState(c, key) {
  const s = STATES.find(x => x.key === key);
  /* Refuse outright for a card with no workflow state (run output). The old
     guard only caught `key === c.state`; a log card's state is null, so that
     comparison was never true and the write went ahead, stamping a work glyph
     onto a report. Post-columns that got worse, not better: the same write now
     also files the report into a work COLUMN, where anything reading columns
     treats it as real work. The buttons are hidden for these cards — this is the
     matching refusal, so setState cannot be reached by any other path either. */
  if (!s || !c.state || key === c.state) return;
  const fields = { columnId: s.col };
  const ok = await guarded(async () => {
    await writeField(c.id, fields);
    return `State → ${s.glyph} ${s.label}, column confirmed on read-back.`;
  }, '#dStatus');
  /* Only re-open on success. openCard() clears #dStatus, so re-opening after a
     failure wiped the one message saying WHICH field did not stick, leaving a
     3-second "Write failed" toast as the entire report. That guts the probe
     above: a silently dropped columnId would read as a shrug. Verified by
     forcing a drop client-side — the sheet now holds and keeps
     "columnId: wanted X, stored Y".
     setPriority/appendNote/saveBody guard the same way, for the same reason. */
  if (ok && app.open) openCard(c.id);
}

async function setPriority(c, v) {
  if (v === c.priority) return;
  const ok = await guarded(async () => {
    await writeField(c.id, { priority: v });
    return `Pick order → ${v || 'none'}, confirmed on read-back.`;
  }, '#dStatus');
  /* Success only — see setState: openCard() would wipe the failure message. */
  if (ok && app.open) openCard(c.id);
}

/* Read-then-append. The card body is shared memory between Chris and every
   worker run; overwriting it loses the OUTCOME trail. */
/* ── Approve a merge from the card ────────────────────────────────────────────
   Chris taps approve here; automation/merge_approved.py performs that one merge
   on the next run and reports back. HE still makes the decision, per card, per
   commit — this only removes the trip to the desktop, which is the actual reason
   seven finished branches sat unmerged for up to two months.

   The button appears ONLY when the card's live NEEDS band names all three of
   repo, branch and commit. No sha, no button: approval binds to a commit, never
   to a branch name, or "approve" silently authorises whatever the branch happens
   to hold later. The executor enforces the same rule and refuses a moved tip;
   this just declines to offer a gesture that would be refused. */
const MERGE_REPOS = ['automation', 'bridge', 'voice-tasker', 'habitica-notes', 'iching',
                     'tachometer', 'journal', 'cloudding', 'uplift-project-handoff',
                     'RouteKeeper', 'primer', 'decisions', 'narrator', 'minecraft'];

/* Merging is LIVE for most of these, so the warning defaults to on and only a
   known-inert repo turns it off. tiers.json is the authority; this is a UI hint
   and is deliberately fail-loud — if the two ever drift, this over-warns rather
   than under-warns. */
const INERT_ON_MERGE = ['habitica-notes', 'cloudding'];

function mergeAsk(content) {
  const bands = [...(content || '').matchAll(/^---\s*NEEDS:\s*(.+?)\s*---\s*$/gm)];
  if (!bands.length) return null;
  const ask = bands[bands.length - 1][1];
  if (!/^approve\b/i.test(ask.trim()) || !/merge/i.test(ask)) return null;
  const branch = (ask.match(/\bclaude\/[A-Za-z0-9._\/-]+/) || [])[0];
  const sha = (ask.match(/\b(?:commit\s+)([0-9a-f]{7,40})\b/i) || [])[1];
  /* Two backslashes, not one: inside a JS STRING literal \b is a BACKSPACE
     character, not a word boundary, so this never matched and the button never
     appeared. The identical trap cost a Python regex earlier the same night. */
  /* Look for the repo only AFTER removing the branch name. A plain word-boundary search
     found 'bridge' inside 'claude/open-bridge-button' — a hyphen counts as a boundary —
     and since 'bridge' is listed before 'voice-tasker', it won. The approval for a
     voice-tasker branch was written against bridge, and the executor refused it (safely:
     that branch does not exist in bridge). Prefer the explicit 'in <repo>' phrasing the
     runs use; fall back to a search of the ask with the branch cut out. */
  const rest = ask.replace(/claude\/[A-Za-z0-9._\/-]+/g, ' ');
  const explicit = (rest.match(/\bin\s+([A-Za-z0-9._-]+)/i) || [])[1];
  const repo = MERGE_REPOS.find(r => explicit && r.toLowerCase() === explicit.toLowerCase())
            || MERGE_REPOS.find(r => new RegExp('(^|[^A-Za-z0-9_-])' + r + '($|[^A-Za-z0-9_-])').test(rest));
  if (!branch || !sha || !repo) return null;
  return { repo, branch: branch.replace(/[.,)]+$/, ''), sha, ask };
}

async function approveMerge(c, m) {
  const live = !INERT_ON_MERGE.includes(m.repo);
  const warn = live
    ? `

This repo goes LIVE on merge — the change is running within minutes, unattended.`
    : '';
  if (!confirm(`Approve merging

  ${m.branch}
  into ${m.repo}
  at commit ${m.sha}

`
             + `The next run performs it and reports back. Nothing happens right now.`
             + `${warn}

Approve?`)) return;

  const ok = await guarded(async () => {
    const fresh = await getTask(c.id);
    /* Appended BELOW the last NEEDS band on purpose: that ordering is what the
       executor reads as "Chris wrote this after the run did". */
    const block = `

--- CHRIS ${localStamp()} (via Bridge) ---
`
                + `Approved for merge.
`
                + `--- APPROVED-MERGE: ${m.repo} ${m.branch} ${m.sha} ---`;
    await writeField(c.id, { content: (fresh.content || '') + block });
    return `Approved — ${m.branch} merges on the next run.`;
  }, '#dStatus');
  if (ok && app.open) openCard(c.id);
}

async function appendNote(c) {
  const text = $('#dAppend').value.trim();
  if (!text) { status('#dStatus', 'Nothing to append.', 'err'); return; }
  const ok = await guarded(async () => {
    const fresh = await getTask(c.id);
    const block = `\n\n--- CHRIS ${localStamp()} (via Bridge) ---\n${text}`;
    const next = (fresh.content || '') + block;
    await writeField(c.id, { content: next });
    return 'Appended and verified — earlier content intact.';
  }, '#dStatus');
  /* Success only — see setState: openCard() would wipe the failure message. */
  if (ok && app.open) openCard(c.id);
}

async function saveBody(c) {
  const next = $('#dEdit').value;
  if (next === (c.content || '')) { status('#dStatus', 'No change.', 'err'); return; }
  if (!confirm('Replace the entire card body? Anything removed here is gone from the card.')) return;
  const ok = await guarded(async () => {
    await writeField(c.id, { content: next });
    return 'Body replaced and verified.';
  }, '#dStatus');
  /* Success only — see setState: openCard() would wipe the failure message. */
  if (ok && app.open) openCard(c.id);
}

async function completeCard(c) {
  if (!confirm(`Tick off "${c.clean || c.title}"?\n\nThis marks the card complete and clears it from the board. Its content stays readable in TickTick's completed-task history.`)) return;
  try {
    status('#dStatus', 'Completing…', 'busy');
    await call('POST', `/project/${QUEUE_ID}/task/${c.id}/complete`);
    /* Verify by absence: a completed card drops out of the open-task list. */
    const board = await getBoard();
    const still = (board.tasks || []).some(t => t.id === c.id);
    if (still) throw new Error('Card still shows as open after completing — nothing was changed.');
    app.tasks = board.tasks || [];
    app.lastSync = new Date();
    render();
    closeDetail();
    toast('Card completed.', 'ok');
  } catch (e) {
    status('#dStatus', e.message, 'err');
    toast('Complete failed', 'err');
  }
}

async function createCard() {
  const title = $('#nTitle').value.trim();
  if (!title) { status('#nStatus', 'A card needs a title.', 'err'); return; }
  const s = STATES.find(x => x.key === app.newState);
  /* Everything that carries state, in one object, so the same values are asked
     for and checked. A new card unfiled into no column would land nowhere on the
     kanban or the workflow list in this console. */
  const want = {
    columnId: s.col,
    title,
    priority: app.newPri,
  };
  try {
    status('#nStatus', 'Creating…', 'busy');
    const made = await call('POST', '/task', {
      projectId: QUEUE_ID,
      content: $('#nBody').value,
      ...want,
    });
    if (!made || !made.id) throw new Error('No card id came back — nothing was created.');
    /* This used to GET the card and throw the response away, which proved only
       that an id resolved — not that the card landed where it was sent. */
    await verify(made.id, want);
    toast(`Card created in ${s.label}, confirmed on read-back.`, 'ok');
    status('#nStatus', null);
    $('#newCard').hidden = true;
    $('#nTitle').value = ''; $('#nBody').value = '';
    await refresh(true);
  } catch (e) {
    status('#nStatus', e.message, 'err');
  }
}

/* ───────────────────────────── polling ───────────────────────────── */

function setLink(kind, label) {
  const el = $('#linkState');
  el.dataset.link = kind;
  $('#linkLabel').textContent = label;
}

/* The sweep bar runs the length of one poll interval, so the next refresh is
   visible arriving rather than surprising you mid-read. */
function armSweep() {
  const bar = $('#sweepBar');
  bar.style.transition = 'none';
  bar.style.width = '0%';
  void bar.offsetWidth;
  bar.style.transition = `width ${app.poll}s linear`;
  bar.style.width = '100%';
}

// Queue writes always refresh the Queue, even if the user switched tabs mid-write.
// Polls and manual refreshes pass the active view explicitly.
async function refresh(quiet, view = 'queue') {
  if (view === 'gallery') return; // The pieces are part of the app shell.
  if (!quiet && view === app.view) setLink('sync', 'SYNC');
  if (app.inflight.has(view)) return;
  app.inflight.add(view);
  const previousInbox = inboxTasks;
  try {
    if (view === 'personal') {
      const inbox = await getInbox();
      // A verified edit can land while an older poll is still in flight.
      if (inboxTasks === previousInbox) renderInbox(inbox.tasks || []);
    } else if (view === 'projects') {
      const data = await getBridgeData();
      renderProjects(data?.tasks || []);
    } else {
      const board = await getBoard();
      app.tasks = board.tasks || [];
      app.lastSync = new Date();
      render();
    }
    // A late response from the other tab must not change the visible link.
    if (view === app.view) setLink('ok', 'LIVE');
  } catch (e) {
    if (view !== app.view || (view === 'personal' && inboxTasks !== previousInbox)) return;
    setLink('down', 'DOWN');
    if (view === 'personal') {
      $('#inboxCount').textContent = 'UNAVAILABLE';
      $('#inboxList').textContent = 'Could not load the Inbox. Refresh to retry.';
    } else if (view === 'projects') {
      projectsMessage('Could not load projects. Refresh to retry.');
    } else {
      toast(e.message.slice(0, 90), 'err');
    }
  } finally {
    app.inflight.delete(view);
    if (view === app.view) armSweep();
  }
}

function startPolling() {
  clearInterval(app.timer);
  if (app.view === 'gallery') return;
  app.timer = setInterval(() => refresh(true, app.view), app.poll * 1000);
  armSweep();
}

const VIEWS = { queue: 'Claude Queue', personal: 'Personal', projects: 'Projects', gallery: 'Gallery' };

function selectView(view) {
  if (view === app.view) return;
  app.view = view;
  for (const key of Object.keys(VIEWS)) {
    $('#' + key + 'Tab').setAttribute('aria-pressed', key === view);
    $('#' + key + 'View').hidden = key !== view;
  }
  $('#btnNew').hidden = view !== 'queue';
  for (const selector of ['#btnRefresh', '#linkState', '.sweep']) {
    $(selector).hidden = view === 'gallery';
  }
  document.title = 'Bridge — ' + VIEWS[view];
  startPolling();
  return refresh(false, view);
}

/* ───────────────────────────── boot ───────────────────────────── */

function showConsole() {
  $('#setup').hidden = true;
  $('#console').hidden = false;
  refresh();
  startPolling();
}

function initSettings() {
  segButtons($('#sPoll'),
    [15, 30, 60, 300].map(v => ({ value: v, label: v < 60 ? v + 's' : (v / 60) + 'm' })),
    app.poll, v => { app.poll = v; localStorage.setItem(LS.poll, v); startPolling(); initSettings(); });
  segButtons($('#sRed'),
    [6, 9, 12, 20].map(v => ({ value: v, label: String(v) })),
    app.red, v => { app.red = v; localStorage.setItem(LS.red, v); render(); initSettings(); });
  $('#sTokenState').textContent = app.token
    ? 'Token stored on this device (' + app.token.length + ' chars, never displayed).'
    : 'No token stored.';
}

/* One-scan setup: qr-setup.py renders a QR of <site>#t=<token>, you scan it with the
   device camera, and the app configures itself. Typing 35 characters on a tablet
   keyboard is miserable enough that people give up, which is its own security problem.

   The token rides in the URL *fragment*, which browsers never transmit — GitHub Pages
   never sees it. It is consumed and stripped from the address bar immediately via
   replaceState so it does not sit on screen or survive a share-sheet. */
function takeTokenFromUrl() {
  const m = (location.hash || '').match(/[#&]t=([^&]+)/);
  if (!m) return null;
  const tok = decodeURIComponent(m[1]).trim();
  history.replaceState(null, '', location.pathname + location.search);
  return tok || null;
}

function init() {
  app.newState = 'queued';
  app.newPri = 3;

  $('#setupSave').onclick = async () => {
    const v = $('#tokenInput').value.trim();
    if (!v) return;
    app.token = v;
    $('#setupErr').hidden = true;
    try {
      await getBoard();                       // prove it works before storing it
      localStorage.setItem(LS.token, v);
      showConsole();
    } catch (e) {
      app.token = '';
      $('#setupErr').hidden = false;
      $('#setupErr').textContent = e.message;
    }
  };
  $('#tokenInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#setupSave').click(); });
  $('#tokenReveal').onclick = () => {
    const i = $('#tokenInput');
    const show = i.type === 'password';
    i.type = show ? 'text' : 'password';
    $('#tokenReveal').textContent = show ? 'HIDE' : 'SHOW';
  };

  for (const key of Object.keys(VIEWS)) {
    $('#' + key + 'Tab').onclick = () => selectView(key);
  }
  $('#inboxList').onclick = e => {
    const button = e.target.closest('button[data-action]');
    if (!button) return;
    const task = inboxTasks.find(t => t.id === button.parentElement.dataset.id);
    if (task) openInboxEditor(task, button.dataset.action);
  };
  $('#btnRefresh').onclick  = () => refresh(false, app.view);
  $('#btnSettings').onclick = () => { initSettings(); $('#settings').hidden = false; };
  $('#btnNew').onclick = () => {
    status('#nStatus', null);
    segButtons($('#nStateBtns'), STATES.map(s => ({ value: s.key, label: s.glyph + ' ' + s.label, color: s.color })),
      app.newState, v => { app.newState = v; $('#btnNew').onclick(); });
    segButtons($('#nPriBtns'), PRIORITIES.map(p => ({ value: p.v, label: p.label })),
      app.newPri, v => { app.newPri = v; $('#btnNew').onclick(); });
    $('#newCard').hidden = false;
  };
  $('#nCreate').onclick = createCard;

  $$('[data-close]').forEach(el => el.onclick = closeDetail);
  $$('[data-close-new]').forEach(el => el.onclick = () => $('#newCard').hidden = true);
  $$('[data-close-set]').forEach(el => el.onclick = () => $('#settings').hidden = true);
  $('#sForget').onclick = () => {
    if (!confirm('Forget the token on this device? The board is untouched.')) return;
    localStorage.removeItem(LS.token);
    location.reload();
  };
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    closeDetail(); $('#newCard').hidden = true; $('#settings').hidden = true;
  });

  $('#logToggle').onclick = () => {
    const l = $('#logList');
    l.hidden = !l.hidden;
    $('#logToggle').innerHTML = `SHIP&rsquo;S LOG <span id="logCount">${app.logs.length}</span> ` + (l.hidden ? '▾' : '▴');
  };

  /* Coming back to the tab after it slept should not show a stale board. */
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(true, app.view); });

  const fromUrl = takeTokenFromUrl();
  if (fromUrl) {
    app.token = fromUrl;
    $('#setup').hidden = false;
    $('#setupErr').hidden = true;
    getBoard()
      .then(() => { localStorage.setItem(LS.token, fromUrl); showConsole(); })
      .catch(e => {
        app.token = localStorage.getItem(LS.token) || '';
        $('#setupErr').hidden = false;
        $('#setupErr').textContent = 'Scanned token rejected: ' + e.message;
        if (app.token) showConsole();
      });
    return;
  }

  if (app.token) showConsole(); else $('#setup').hidden = false;

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();
