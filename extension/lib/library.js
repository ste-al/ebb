// The Library shows one row per page. Undo and Resume still need the exact tabs a batch closed.
import { isWebUrl, normalizeUrl } from './util.js';

function tabDetails(item) {
  const { url, title, huntId, huntName, visits, freeze, archivedAt, fromStage, windowId } = item;
  return { url, title, huntId, huntName, visits, freeze, archivedAt, fromStage, windowId };
}

/** Per-tab details only. All copies share the Library ID, snippet, reason and batch. */
export function batchTabs(item) {
  const others = Array.isArray(item.otherTabs) ? item.otherTabs : [];
  return [
    ...others.filter((tab) => isWebUrl(tab?.url) && Number.isFinite(tab.archivedAt) && normalizeUrl(tab.url) === item.key).map(tabDetails),
    tabDetails(item),
  ];
}

/** Fold older copies into a newer entry, keeping independent positions within the same batch. */
export function mergePage(item, copies, { combineTabs = true } = {}) {
  if (item.otherTabs != null) item.otherTabs = batchTabs(item).slice(0, -1);
  for (const old of copies) {
    item.excerpt ||= old.excerpt || '';
    item.description ||= old.description || '';
    if (combineTabs && item.batchId && item.batchId === old.batchId && item.id !== old.id) {
      (item.otherTabs ||= []).push(...batchTabs(old));
    } else {
      item.freeze ||= old.freeze || null;
      item.visits = Math.max(item.visits || 0, old.visits || 0);
    }
  }
  return item;
}

/** Search in archive order. Only the side panel needs a count of matches beyond the visible page. */
export async function searchLibrary(repo, { q = '', limit = 60, offset = 0 } = {}, countAll = true) {
  const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const start = Number.isSafeInteger(offset) && offset > 0 ? Math.min(offset, 0xffffffff) : 0;
  const size = Number.isSafeInteger(limit) && limit >= 0 ? limit : 60;
  if (!terms.length) return repo.recent('library', 'archivedAt', start, size);

  const pages = await repo.getAll('library', 'archivedAt');
  const items = [];
  let total = 0;
  for (let i = pages.length - 1; i >= 0; i--) {
    const page = pages[i];
    const text = [page.title, page.url, page.huntName, page.excerpt, page.description].join(' ').toLowerCase();
    if (!terms.every((term) => text.includes(term))) continue;
    if (total >= start && items.length < size) items.push(page);
    total += 1;
    if (!countAll && items.length === size) break;
  }
  return { total, items };
}
