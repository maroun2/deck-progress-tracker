import assert from 'node:assert/strict';
import { test } from 'node:test';
import { badgeTooltipKey, isBadgeVisible, tileTag } from '../src/lib/badgeRules.ts';

const state = (extra: object = {}) => ({
  tagsLoaded: true,
  showBacklog: true,
  tags: { '10': 'mastered' as const },
  hidden: { '20': true },
  ...extra,
});

test('a tile shows its tag, Backlog, or nothing', () => {
  assert.equal(tileTag(state(), '10'), 'mastered');
  assert.equal(tileTag(state(), '30'), 'backlog');
  assert.equal(tileTag(state(), '20'), null);
  assert.equal(tileTag(state({ showBacklog: false }), '30'), null);
  assert.equal(tileTag(state({ showBacklog: false }), '10'), 'mastered');
  assert.equal(tileTag(state({ tagsLoaded: false }), '10'), null);
});

test('the badge tooltip says how the tag was set', () => {
  assert.equal(badgeTooltipKey(false, false), 'badge.clickToAddTag');
  assert.equal(badgeTooltipKey(false, true), 'badge.clickToAddTag');
  assert.equal(badgeTooltipKey(true, true), 'badge.manualTagEdit');
  assert.equal(badgeTooltipKey(true, false), 'badge.autoTagEdit');
});

test('the badge is hidden only while the header picture is fullscreen', () => {
  const names = ['EnterStart', 'EnterActive', 'EnterDone', 'ExitStart', 'ExitActive', 'ExitDone'];
  const classes = Object.fromEntries(names.map((n) => [`Fullscreen${n}`, `_${n}_`]));
  assert.equal(isBadgeVisible('header', classes), true);
  for (const name of names.slice(0, 5)) {
    assert.equal(isBadgeVisible(`header _${name}_`, classes), false, name);
  }
  assert.equal(isBadgeVisible('header _ExitActive_ _ExitDone_', classes), true);
});
