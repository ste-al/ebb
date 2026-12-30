import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { openRepo } from '../../extension/lib/idb.js';
import { searchLibrary } from '../../extension/lib/library.js';

test('Library pages and search use consistent newest-first order across timestamp ties', async () => {
  const repo = openRepo({ indexedDB, IDBKeyRange, name: 'ebb-library-pages' });
  for (const [id, archivedAt] of [['c', 10], ['a', 30], ['d', 20], ['b', 30]]) {
    await repo.put('library', { id, archivedAt, url: `https://example.com/${id}`, title: 'Tides' });
  }
  for (const q of ['', 'tides example']) {
    const first = await searchLibrary(repo, { q, limit: 1 });
    const next = await searchLibrary(repo, { q, limit: 2, offset: 1 });
    assert.equal(first.total, 4);
    assert.equal(next.total, 4);
    assert.deepEqual([...first.items, ...next.items].map((item) => item.id), ['b', 'a', 'd']);
    assert.deepEqual(await searchLibrary(repo, { q, offset: 4 }), { total: 4, items: [] });
    assert.deepEqual(await searchLibrary(repo, { q, limit: 0 }), { total: 4, items: [] });
  }
  assert.equal((await searchLibrary(repo, { q: 'undefined' })).total, 0, 'missing fields do not become search terms');
});

test('the IndexedDB repo stores, queries and prunes records', async () => {
  const repo = openRepo({ indexedDB, IDBKeyRange, name: `ebb-test-${Date.now()}` });
  await repo.put('library', { id: 'a', url: 'https://a.example/', archivedAt: 10, batchId: 'b1', huntId: null });
  await repo.put('library', { id: 'b', url: 'https://b.example/', archivedAt: 20, batchId: 'b1', huntId: 'h' });
  await repo.put('library', { id: 'b', url: 'https://b.example/', archivedAt: 30, batchId: 'b1', huntId: 'h' });
  assert.equal(await repo.count('library'), 2, 'put replaces by id');
  assert.equal((await repo.get('library', 'b')).archivedAt, 30);
  assert.equal(await repo.get('library', 'missing'), null);
  assert.deepEqual((await repo.getAllSince('library', 'archivedAt', 15)).map((r) => r.id), ['b']);

  for (let i = 0; i < 5; i++) await repo.put('ledger', { id: `e${i}`, type: 'rest', at: i * 10 });
  await repo.deleteBefore('ledger', 'at', 25);
  assert.deepEqual((await repo.getAll('ledger')).map((e) => e.at).sort((x, y) => x - y), [30, 40]);

  await repo.delete('library', 'a');
  assert.deepEqual((await repo.getAll('library')).map((r) => r.id), ['b']);
  await repo.put('later', { id: 'l', url: 'https://l.example/', savedAt: 1 });
  await repo.clear('library');
  assert.equal(await repo.count('library'), 0);
  assert.equal(await repo.count('later'), 1, 'clearing one store leaves the others');
});

test('upgrading from version 1 keeps the data and adds the new store and index', async () => {
  const name = `ebb-upgrade-${Date.now()}`;
  await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      const s = db.createObjectStore('library', { keyPath: 'id' });
      for (const index of ['archivedAt', 'url', 'batchId', 'huntId']) s.createIndex(index, index);
      db.createObjectStore('later', { keyPath: 'id' }).createIndex('savedAt', 'savedAt');
      db.createObjectStore('ledger', { keyPath: 'id' }).createIndex('at', 'at');
      s.put({ id: 'old', url: 'https://a.example/', archivedAt: 1 });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
  const repo = openRepo({ indexedDB, IDBKeyRange, name });
  assert.equal((await repo.get('library', 'old')).url, 'https://a.example/');
  assert.deepEqual((await repo.findBy('library', 'key', 'https://a.example/')).map((r) => r.id), ['old']);
  await assert.rejects(repo.put('library', { url: 'https://a.example/' }, ['old']));
  assert.equal((await repo.get('library', 'old')).archivedAt, 1, 'a failed replacement keeps the original');
  await repo.put('library', { id: 'new', url: 'https://b.example/', key: 'https://b.example/', archivedAt: 2 });
  assert.deepEqual((await repo.findBy('library', 'key', 'https://b.example/')).map((r) => r.id), ['new']);
  await repo.put('library', { id: 'replacement', url: 'https://a.example/', key: 'https://a.example/', archivedAt: 3 }, ['old']);
  assert.deepEqual((await repo.findBy('library', 'key', 'https://a.example/')).map((r) => r.id), ['replacement']);
  assert.equal(await repo.count('library'), 2);
  await repo.put('snapshots', { id: 'https://b.example/', excerpt: 'text' });
  assert.equal((await repo.get('snapshots', 'https://b.example/')).excerpt, 'text');
});
