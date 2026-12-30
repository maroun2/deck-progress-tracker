import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIST_PAGE_SIZE, pageOf } from '../src/lib/pagedList.ts';

const games = (n: number) => Array.from({ length: n }, (_, i) => i);

test('a short list is shown whole', () => {
  assert.deepEqual(pageOf(games(3)), { visible: [0, 1, 2], left: 0 });
  assert.deepEqual(pageOf([]), { visible: [], left: 0 });
  assert.equal(pageOf(games(LIST_PAGE_SIZE)).left, 0);
});

test('a long list starts with one page', () => {
  const page = pageOf(games(896));
  assert.equal(page.visible.length, LIST_PAGE_SIZE);
  assert.equal(page.left, 896 - LIST_PAGE_SIZE);
});

test('asking for more pages ends with the whole list', () => {
  const all = games(120);
  let page = pageOf(all);
  while (page.left > 0) {
    page = pageOf(all, page.visible.length + LIST_PAGE_SIZE);
  }
  assert.deepEqual(page.visible, all);
});
