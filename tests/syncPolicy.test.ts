import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifySyncResult, runStartupSync } from '../src/lib/syncPolicy.ts';

function deps(result: any, extra: any = {}) {
  const shown: string[] = [];
  return {
    shown,
    waitUntilReady: async () => true,
    sync: async () => result,
    notify: async (kind: string) => { shown.push(kind); },
    sleep: async () => {},
    isDisposed: () => false,
    log: () => {},
    successMessage: () => 'ok',
    failureMessage: (e: string) => e,
    retryDelaysMs: [0],
    ...extra,
  };
}

test('an unchanged library is a success without a message', async () => {
  const d = deps({ success: true, total: 900, synced: 0, unchanged: 900 });
  assert.deepEqual(await runStartupSync(d), { ok: true, attempts: 1 });
  assert.deepEqual(d.shown, []);
});

test('synced games are reported, all games failing is retried', async () => {
  const good = deps({ success: true, total: 900, synced: 2, unchanged: 898 });
  await runStartupSync(good);
  assert.deepEqual(good.shown, ['success']);
  assert.equal(classifySyncResult({ success: true, total: 5, synced: 0, unchanged: 0 }).ok, false);
});

test('a sync cancelled by unloading ends quietly', async () => {
  let disposed = false;
  const d = deps(null, {
    isDisposed: () => disposed,
    sync: async () => { disposed = true; return { success: false, error: 'Cancelled' }; },
  });
  assert.deepEqual(await runStartupSync(d), { ok: false, attempts: 1 });
  assert.deepEqual(d.shown, []);
});
