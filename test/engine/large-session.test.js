import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../../extension/lib/engine.js';
import { injectOpenPages } from '../../extension/lib/wiring.js';
import { FakeBrowser } from '../fakes/fake-browser.js';
import { setup } from '../fakes/harness.js';

// Use a single Chrome-like snapshot instead of simulating thousands of tab creations.
function fixture(n = 2500) {
  const ports = new FakeBrowser().ports();
  const tabs = Array.from({ length: n }, (_, index) => ({
    id: index + 1, index, url: `https://reading.test/book/${index}`, title: `Book ${index}`,
    windowId: 1, groupId: -1, active: index === n - 1, status: 'complete',
  }));
  ports.tabs.query = async () => tabs;
  ports.tabs.get = async (id) => tabs[id - 1];
  ports.storage.set = async () => {};
  return { tabs, ports, engine: new Engine(ports) };
}

test('install prioritizes active pages and skips unloaded, discarded and internal tabs', async () => {
  const { engine, tabs } = fixture();
  tabs[0].status = 'unloaded';
  tabs[1].discarded = true;
  tabs[2].url = 'chrome://settings/';
  tabs[3].favIconUrl = 'data:image/png;base64,' + 'a'.repeat(50000);
  const { webTabIds } = await engine.dispatch('install', 'install');
  assert.equal(webTabIds.length, tabs.length - 3);
  assert.equal(webTabIds[0], tabs.at(-1).id);
  assert.equal(engine.state.tabs[1].stage, 'resting');
  assert.equal(engine.state.tabs[4].favIconUrl, '');
  assert.equal(Object.keys(engine.state.tabs).length, tabs.length);
});

test('injection has at most eight requests in flight and one slow page does not block the rest', async () => {
  const ids = Array.from({ length: 2500 }, (_, i) => i);
  const seen = new Set();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let busy = 0;
  let peak = 0;
  const done = injectOpenPages(ids, async (id) => {
    seen.add(id);
    peak = Math.max(peak, ++busy);
    await (id === 0 ? gate : Promise.resolve());
    busy--;
    if (id === 1) throw new Error('page closed');
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.size, ids.length);
  assert.equal(peak, 8);
  release();
  await done;
  assert.equal(busy, 0);
});

test('paged Now covers every tab exactly once across tasks, windows, pins and the Shelf', async () => {
  const { engine, ports, tabs } = fixture();
  for (const t of tabs) {
    if (t.id <= 800) t.windowId = 2;
    if (t.id === 1) t.active = true;
    if (t.id % 7 === 0) t.pinned = true;
    else if (!t.active && t.id % 3 === 0) t.groupId = t.windowId + 10;
  }
  await engine.dispatch('install', 'install');
  engine.state.shelf = { 1: 11, 2: 12 };
  const group = engine.createHunt({ name: 'Deep reading' });
  for (const t of tabs) if (t.id % 2 === 0) engine.assignHunt(engine.state.tabs[t.id], group.id);
  ports.repo.getAll = ports.repo.getAllSince = () => assert.fail('inactive views must not read Later or Ledger data');
  const page = (offset, q) => engine.viewModel({ view: 'now', windowId: 1, offset, q });
  const rows = (vm) => vm.windows.flatMap((w) => [...w.steady, ...w.hunts.flatMap((h) => h.tabs)]);
  const found = [];
  for (let offset = 0; offset < tabs.length; offset += 60) {
    const vm = await page(offset);
    assert.equal(vm.page.total, tabs.length);
    assert.equal(vm.totals.live + vm.totals.shelved, tabs.length);
    const visible = rows(vm);
    assert.equal(visible.length, Math.min(60, tabs.length - offset));
    if (!offset) assert.ok(visible.some((row) => row.active && row.windowId === 1));
    found.push(...visible.map((row) => row.tabId));
  }
  assert.deepEqual(found.sort((a, b) => a - b), tabs.map((t) => t.id));
  assert.equal((await page(3000)).page.offset, 2460);
  assert.deepEqual(rows(await page(2000, 'deep 2499')).map((r) => r.tabId), [2500]);
  assert.deepEqual(rows(await page(0, 'no-such-tab')), []);
  const settings = await engine.viewModel({ view: 'settings' });
  assert.equal(settings.windows, undefined);
  assert.equal(settings.ledger, undefined);
});

test('a restart reuses the initial snapshot and lets new draft warnings interrupt pending discards', async () => {
  const { engine, tabs, ports } = fixture();
  for (const t of tabs) t.status = 'unloaded';
  await engine.dispatch('install', 'install');
  const saved = structuredClone(engine.state);
  const restored = tabs.map((t) => ({ ...t, id: t.id + tabs.length, status: 'complete' }));
  let queries = 0;
  ports.session.get = async () => null;
  ports.storage.get = async () => ({ 'ebb:state': saved });
  ports.tabs.query = async () => { queries++; return restored; };
  ports.tabs.get = async (id) => restored[id - tabs.length - 1];
  const discarded = new Set();
  ports.tabs.discard = async (id) => { discarded.add(id); return { id }; };
  const next = new Engine(ports);
  await next.dispatch('startup');
  const draft = restored.at(-2);
  await next.dispatch('onMessage', { type: 'ebb:dirty', dirty: true }, { tab: draft });
  assert.ok(discarded.size < tabs.length / 2);
  await next.idle();
  assert.equal(queries, 1);
  assert.equal(discarded.has(draft.id), false);
  assert.equal(discarded.size, tabs.length - 2);
});

test('a worker wake and a browser restart count each matched tab once, including normalized addresses', async () => {
  const { engine, tabs, ports } = fixture(3);
  await engine.dispatch('install', 'install');
  const hunt = engine.createHunt({ name: 'Books' });
  for (const rec of Object.values(engine.state.tabs)) engine.assignHunt(rec, hunt.id);
  ports.storage.get = async () => ({ 'ebb:state': structuredClone(engine.state) });
  const awake = new Engine(ports);
  await awake.load();
  assert.equal(awake.huntSizes.get(hunt.id), 3);
  const next = new Engine(ports);
  ports.session.get = async () => null;
  ports.tabs.query = async () => tabs.map((tab) => ({
    ...tab, id: tab.id + 100, url: tab.id === 1 ? tab.url + '?utm_source=restore#section' : tab.url,
  }));
  await next.dispatch('startup');
  assert.equal(next.huntSizes.get(hunt.id), 3);
  assert.equal(next.state.tabs[101].huntId, hunt.id);
  assert.deepEqual(next.state.startup.prev, {});
});

test('page checks skip unrelated tasks and follow task changes after closing and reopening tabs', async () => {
  const t = await setup();
  const source = await t.open('https://reading.test/home');
  const one = await t.background(source, 'https://reading.test/one');
  const two = await t.background(source, 'https://reading.test/two');
  const hunt = t.rec(source).huntId;
  assert.equal(t.engine.huntSizes.get(hunt), 3);
  const { id } = await t.act('archive-tab', { tabId: two });
  assert.equal(t.engine.huntSizes.get(hunt), 2);
  await t.act('restore-item', { id });
  assert.equal(t.engine.huntSizes.get(hunt), 3);
  await t.navigate(one, 'https://other.test/', { transition: 'typed' });
  assert.equal(t.engine.huntSizes.get(hunt), 2);
  t.rec(source).signalsUrl = '';
  t.engine.p.tabs.get = () => assert.fail('no browser lookup for a small hunt');
  assert.equal(await t.engine.takePageWork(source), null);
});

test('one Shelf count update per batch and no redundant budget scan when nothing moved', async () => {
  const t = await setup({ settings: { budget: 50 } });
  for (let i = 0; i < 30; i++) await t.open(`https://reading.test/book/${i}`, { active: i === 29 });
  await t.skip(200);
  const query = t.engine.p.tabs.query;
  const queries = [];
  t.engine.p.tabs.query = async (q) => {
    queries.push(q);
    return query(q);
  };
  await t.stepAway();
  const id = t.state.shelf[t.browser.focusedWindow];
  assert.equal(t.browser.groups.get(id).title, 'Shelf · 25');
  assert.equal(queries.filter((q) => q.groupId === id).length, 0);
  await t.use(1);
  assert.equal(t.browser.groups.get(id).title, 'Shelf · 29');
  queries.length = 0;
  await t.use(1);
  assert.equal(queries.filter((q) => q.windowType === 'normal').length, 1);
});

test('ordinary loads in one very large task use no extra tab queries or full-page reference scans', async () => {
  const { engine, ports, tabs } = fixture();
  await engine.dispatch('install', 'install');
  const hunt = engine.createHunt({ name: 'Books' });
  for (const rec of Object.values(engine.state.tabs)) engine.assignHunt(rec, hunt.id);
  ports.tabs.get = ports.tabs.query = () => assert.fail('the load event already provided the tab');
  let signals = 0;
  ports.tabs.sendMessage = async (id, msg) => {
    assert.equal(msg.type, 'ebb:signals');
    assert.equal(msg.reference, undefined);
    assert.equal(msg.url, tabs[id - 1].url);
    signals++;
    return { title: tabs[id - 1].title, headings: ['Reading'] };
  };
  for (const t of tabs) await engine.pageLoaded(t.id);
  assert.equal(signals, tabs.length);
});

test('an old task survives daily cleanup while waiting for the browser to restore its windows', async () => {
  const { engine, tabs } = fixture(2);
  await engine.dispatch('install', 'install');
  const hunt = engine.createHunt({ name: 'Research', lastActiveAt: 1 });
  engine.assignHunt(engine.state.tabs[1], hunt.id);
  await engine.dispatch('startup', [tabs[1]]);
  await engine.dispatch('daily', engine.now());
  assert.ok(engine.state.hunts[hunt.id]);
  assert.equal(engine.ensureRecord({ ...tabs[0], id: 501 }).huntId, hunt.id);
  assert.equal(engine.huntSizes.get(hunt.id), 1);
});
