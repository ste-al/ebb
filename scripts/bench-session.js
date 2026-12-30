// Repeatable engine-only benchmark. Browser snapshots are in memory. Wall times exclude
// browser IPC, storage and page loading. The Chrome panel is tested separately in test/e2e.
import { Engine } from '../extension/lib/engine.js';
import { FakeBrowser } from '../test/fakes/fake-browser.js';

const n = Number(process.argv[2] || 2500);
if (!Number.isSafeInteger(n) || n < 1) throw new Error('Expected a positive tab count');
const tabs = Array.from({ length: n }, (_, index) => ({
  id: index + 1, index, windowId: 1, active: index === 0, groupId: -1,
  url: `https://reading.test/book/${index}`, title: `Book number ${index}`, status: 'complete',
}));

async function sample() {
  const ports = new FakeBrowser().ports();
  let gets = 0;
  let queries = 0;
  ports.tabs.query = async () => { queries++; return tabs; };
  ports.tabs.get = async (id) => { gets++; return tabs[id - 1]; };
  ports.storage.set = async () => {};
  const engine = new Engine(ports);
  const start = performance.now();
  await engine.dispatch('install', 'install');
  const installed = performance.now();
  for (const { id, url } of tabs) {
    await engine.onNavCommitted({ tabId: id, url, frameId: 0, transitionType: 'typed' });
  }
  gets = 0;
  const loaded = performance.now();
  for (const tab of tabs) await engine.takePageWork(tab.id);
  const finished = performance.now();
  const page = await engine.viewModel({ view: 'now', windowId: 1 });
  const panel = performance.now();
  const saved = structuredClone(engine.state);
  ports.storage.get = async () => ({ 'ebb:state': saved });
  ports.session.get = async () => null;
  const restored = tabs.map((tab) => ({ ...tab, id: tab.id + n, status: 'unloaded' }));
  ports.tabs.query = async () => { queries++; return restored; };
  queries = 0;
  const restart = performance.now();
  await new Engine(ports).dispatch('startup');
  const restartMs = performance.now() - restart;
  return {
    installMs: installed - start, pageWorkMs: finished - loaded, pageLookups: gets,
    panelMs: panel - finished, replyBytes: Buffer.byteLength(JSON.stringify(page)),
    restartMs, restartQueries: queries,
  };
}

await sample(); // warm up
const samples = [];
for (let i = 0; i < 5; i++) samples.push(await sample());
console.log(`Median of five runs with ${n} simulated tabs`);
for (const key of Object.keys(samples[0])) {
  const median = samples.map((s) => s[key]).sort((a, b) => a - b)[2];
  console.log(key, Number(median.toFixed(2)));
}
