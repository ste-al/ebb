// Exercise Chrome's real extension worker, messaging, layout and panel with a controlled
// tab snapshot. No site is requested and no user tabs are opened or changed.
import assert from 'node:assert/strict';

export async function largeSession(browser, worker, extensionId) {
  const count = 2500;
  const page = await browser.newPage();
  await page.setViewport({ width: 400, height: 900 });
  const win = await worker.evaluate(async () => (await chrome.windows.getLastFocused()).id);
  const metrics = await worker.evaluate(async (n, windowId) => {
    const live = globalThis.ebb.engine;
    const tabs = Array.from({ length: n }, (_, index) => ({
      id: 800000 + index, windowId, index, url: `https://reading.test/book/${index}`, title: `Book number ${index}`,
      groupId: -1, active: index === 0, pinned: false, discarded: index % 5 === 1,
      status: index % 5 === 0 ? 'complete' : 'unloaded',
    }));
    const ports = {
      ...live.p,
      storage: { get: async () => ({}), set: async () => {} },
      session: null, notify: null, action: null,
      tabs: { ...live.p.tabs, query: async () => tabs, get: async (id) => tabs[id - tabs[0].id] },
    };
    const engine = new live.constructor(ports);
    const start = performance.now();
    const installed = await engine.dispatch('install', 'install');
    const installMs = performance.now() - start;
    const first = await engine.dispatch('onMessage', { type: 'panel:state', view: 'now', windowId });
    const bytes = new TextEncoder().encode(JSON.stringify(first)).length;
    // Let the real panel request this snapshot through the normal runtime message handler.
    const handle = live.onMessage.bind(live);
    live.onMessage = (msg, sender) => msg.type === 'panel:state' ? engine.dispatch('onMessage', msg) : handle(msg, sender);
    globalThis.endLargeSession = () => { live.onMessage = handle; };
    return { installMs, bytes, injectionTargets: installed.webTabIds.length };
  }, count, win);
  try {
    await page.evaluateOnNewDocument(() => localStorage.setItem('ebb:view', 'now'));
    await page.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
    await page.waitForSelector('#view-now .row');
    const layout = await page.evaluate(() => ({
      rows: document.querySelectorAll('#view-now .row').length,
      elements: document.querySelectorAll('#view-now *').length,
      summary: document.querySelector('#summary').textContent,
      readyMs: performance.now(),
    }));
    console.log('Large session', JSON.stringify({ count, ...metrics, ...layout }));
    assert.equal(metrics.injectionTargets, 500);
    assert.ok(metrics.bytes < 65000);
    assert.equal(layout.rows, 60);
    assert.match(layout.summary, /500 open · 2000 resting/);
    await page.click('#now-next');
    await page.waitForFunction(() => document.querySelector('#view-now .row-title')?.textContent === 'Book number 60');
    await page.click('#now-prev');
    await page.waitForFunction(() => document.querySelector('#view-now .row-title')?.textContent === 'Book number 0');
    await page.type('#now-q', 'book 2499');
    await page.waitForFunction(() => document.querySelectorAll('#view-now .row').length === 1);
    assert.equal(await page.$eval('#view-now .row-title', (e) => e.textContent), 'Book number 2499');
    assert.equal(await page.$eval('#now-next', (button) => button.disabled), true);
    await page.click('.tabs [data-view="ledger"]');
    await page.waitForSelector('.ledger-sentence');
    await page.click('.tabs [data-view="now"]');
    await page.waitForFunction(() => document.querySelector('#now-range').textContent === '1–1 of 1');
    await page.focus('#now-q');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('#view-now .row').length === 60);
  } finally {
    await worker.evaluate(() => {
      globalThis.endLargeSession();
      delete globalThis.endLargeSession;
    });
    await page.close();
  }
}
