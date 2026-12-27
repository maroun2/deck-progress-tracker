// Run with `node --test` (Node 22.18+ reads TypeScript directly).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findCapsule, findByUsage, findInExports, findOnScreen, isCapsuleImageElement } from '../src/lib/capsuleFinder.ts';

const MEMO = Symbol.for('react.memo');
const memo = (type: any) => ({ $$typeof: MEMO, type, compare: null });
const jsx = (..._args: any[]) => null;

class Portrait { OnVerticalCapsuleLoad() {} GetAssetImage() {} render() {} }
class Landscape { OnLandscapeImageLoaded() {} GetAssetImage() {} render() {} }

/** Like Steam's merged bundle: the tile's own source is hidden by a wrapper. */
function mergedScope() {
  const tile = memo(function (e: any, t: any) { return [e, t]; });
  const footer = memo(function (e: any) { return e; });
  const scope: Record<string, any> = {
    d7: Portrait,
    u7: Landscape,
    l7: tile,
    zma: footer,
    // Same shapes as in Steam's code from December 2026
    aJr: memo(new Function('e', 'return (0,Y.jsx)(l7,{app:m,bFeatured:e.bFeatured,bPrefer2xImage:b,bShowFriendsAsIcons:!0,context:2,bShortLayout:r})')),
    W3: new Function('return (0,Y.jsx)(l7,{app:i,strCollectionId:t.id,bShowFriendsAsIcons:!0,context:1,bShortLayout:u.bShort,bHidePortraitBanner:!1})'),
    x1: new Function('return (0,Y.jsx)(zma,{app:this.props.app,context:this.props.context,bHideFooter:!0,bShortLayout:!1,landscapeURLSource:this})'),
    other: 5,
    nothing: null,
  };
  Object.defineProperty(scope, 'early', { enumerable: true, get() { throw new ReferenceError('early'); } });
  return { scope, tile };
}

/** An image with the React nodes around it, innermost first. */
function image(...fibers: any[]) {
  let parent: any = null;
  for (const fiber of [...fibers].reverse()) parent = { tag: 5, ...fiber, return: parent };
  return { __reactFiber$abc: parent };
}
const imageFiber = { tag: 1, stateNode: new Portrait(), memoizedProps: { app: {} } };

test('exports: single memo export of the module', () => {
  const tile = memo(jsx);
  assert.equal(findInExports({ a: Portrait, b: tile, c: 1 }), tile);
});

test('exports: nothing or several candidates give no result', () => {
  assert.equal(findInExports(undefined), null);
  assert.equal(findInExports({ a: Portrait }), null);
  assert.equal(findInExports({ a: memo(jsx), b: memo(() => 1) }), null);
});

test('usage: tile found by its props although its source is hidden', () => {
  const { scope, tile } = mergedScope();
  assert.equal(findByUsage(scope), tile);
});

test('usage: works with renamed variables', () => {
  const tile = memo(jsx);
  assert.equal(findByUsage({
    $a: Portrait, 'q$': tile,
    z: new Function('return x.createElement(q$,{app:e,context:2,bShortLayout:n,bShowFriendsAsIcons:!0})'),
  }), tile);
});

test('usage: scopes without the capsule classes and ambiguous scopes are ignored', () => {
  const { scope } = mergedScope();
  delete scope.d7;
  assert.equal(findByUsage(scope), null);
  const two = mergedScope().scope;
  two.k9 = memo(() => 1);
  two.k8 = new Function('return j(k9,{app:e,context:2,bShortLayout:n,bShowFriendsAsIcons:!0})');
  assert.equal(findByUsage(two), null);
});

test('screen: nearest memo with an app prop around a capsule image', () => {
  const tile = memo(jsx);
  const outer = memo(() => 1);
  const found = findOnScreen([
    {},
    image({}, {}),
    image({}, imageFiber, {}, { tag: 15, elementType: memo(() => 2), memoizedProps: {} },
      { tag: 15, elementType: tile, memoizedProps: { app: {} } },
      { tag: 15, elementType: outer, memoizedProps: { app: {} } }),
  ]);
  assert.equal(found, tile);
});

test('screen: a memo not around a capsule image is not a tile', () => {
  assert.equal(findOnScreen([image({}, { tag: 15, elementType: memo(jsx), memoizedProps: { app: {} } })]), null);
});

test('findCapsule tries the ways in order and survives broken ones', () => {
  const { scope, tile } = mergedScope();
  const broken = () => { throw new Error('changed'); };
  const onScreen = [image(imageFiber, { tag: 15, elementType: tile, memoizedProps: { app: {} } })];
  assert.equal(findCapsule({ module: () => ({ t: tile }), scopes: broken, images: broken })?.source, 'exports');
  assert.equal(findCapsule({ module: broken, scopes: () => [{}, scope], images: broken })?.source, 'usage');
  assert.deepEqual(findCapsule({ module: () => undefined, scopes: broken, images: () => onScreen }), { component: tile, source: 'screen' });
  assert.equal(findCapsule({ module: broken, scopes: broken, images: broken }), null);
});

test('capsule image elements are recognised by their methods', () => {
  assert.equal(isCapsuleImageElement({ type: Landscape }), true);
  assert.equal(isCapsuleImageElement({ type: 'div' }), false);
  assert.equal(isCapsuleImageElement(null), false);
});
