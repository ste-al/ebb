// Group lightweight references first. Only the visible page needs URLs parsed, status
// labels calculated and complete row objects sent from the worker to the side panel.
import { huntLabel } from './hunts.js';
import { isWebUrl } from './util.js';

export const TAB_PAGE_SIZE = 60;

export function tabPage(rows, hunts, { windowId, q, offset, paged }, makeRow) {
  const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  const byWindow = new Map();
  let total = 0;
  for (const row of rows) {
    const { tab, rec, stage } = row;
    const hunt = hunts[rec.huntId];
    if (terms.length) {
      const text = [tab.title || rec.title, tab.url || rec.url, hunt && huntLabel(hunt)].join(' ').toLowerCase();
      if (!terms.every((term) => text.includes(term))) continue;
    }
    if (!byWindow.has(tab.windowId)) {
      byWindow.set(tab.windowId, { windowId: tab.windowId, current: tab.windowId === windowId, count: 0, steady: [], hunts: new Map() });
    }
    const w = byWindow.get(tab.windowId);
    w.count++;
    total++;
    if (tab.pinned || rec.kind === 'app' || rec.keep === 'always' || !isWebUrl(tab.url || rec.url)) {
      w.steady.push(row);
      continue;
    }
    const key = hunt?.id ?? null;
    if (!w.hunts.has(key)) {
      w.hunts.set(key, {
        id: key, name: hunt ? huntLabel(hunt) : 'Loose tabs', origin: hunt?.origin || 'loose',
        lastActiveAt: hunt?.lastActiveAt || 0, tabs: [], counts: { live: 0, resting: 0, shelved: 0 },
      });
    }
    const group = w.hunts.get(key);
    group.tabs.push(row);
    group.counts[stage]++;
    if (tab.active) group.active = true;
  }

  const limit = paged ? TAB_PAGE_SIZE : Math.max(1, total);
  const requested = Number.isSafeInteger(offset) && offset > 0 ? Math.floor(offset / limit) : 0;
  const start = Math.min(requested, Math.max(0, Math.ceil(total / limit) - 1)) * limit;
  let pos = 0;
  function take(list) {
    const from = Math.max(0, start - pos);
    const to = Math.min(list.length, start + limit - pos);
    pos += list.length;
    if (from >= to) return [];
    list.sort((a, b) => (total > limit && Number(b.tab.active) - Number(a.tab.active)) || a.tab.index - b.tab.index);
    return list.slice(from, to).map(makeRow);
  }

  const windows = [];
  for (const w of [...byWindow.values()].sort((a, b) => Number(b.current) - Number(a.current))) {
    if (pos >= start + limit) break;
    if (pos + w.count <= start) {
      pos += w.count;
      continue;
    }
    const groups = [...w.hunts.values()].sort((a, b) =>
      Number(!!b.active) - Number(!!a.active) || b.lastActiveAt - a.lastActiveAt);
    // Keep the active task on the first page even with hundreds of pinned tabs.
    const steadyFirst = total <= limit || !groups[0]?.active;
    const steady = steadyFirst ? take(w.steady) : [];
    const visible = [];
    for (const group of groups) {
      if (pos >= start + limit) break;
      const tabs = take(group.tabs);
      if (tabs.length) visible.push({ ...group, tabs });
    }
    windows.push({ ...w, steady: steadyFirst ? steady : take(w.steady), hunts: visible });
  }
  return { windows, page: { total, offset: start, limit, filtered: terms.length > 0, multipleWindows: byWindow.size > 1 } };
}
