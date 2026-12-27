/**
 * Library capsule patching - adds a small tag badge to every game tile.
 *
 * ProtonDB Badges (v1.3.x, src/patches/LibraryGridPatch.ts) does this by
 * polling the Big Picture DOM every 1-3s for the grid's hashed
 * `Draggable` class, reading the appid from the capsule <img> src and
 * appending a plain DOM node. That only covers the library grid and costs
 * a full DOM scan per second.
 *
 * We hook the same tiles one level up, at the React component Steam uses
 * for *every* game capsule item (library tabs/grids, collections, Home
 * shelves incl. the large "current game" tile). capsuleFinder.ts finds it,
 * and it's patched with `afterPatch` + `findInReactTree` like our game page
 * patch. The tile's `app` overview prop gives us the appid directly (Steam +
 * non-Steam). Badges are React children of the tile, so they mount/unmount
 * with Steam's virtualized lists - no polling, no DOM scans.
 */

import { afterPatch, findInReactTree, findModuleDetailsByExport, moduleScopes } from '@decky/ui';
import React from 'react';
import { LibraryTileBadge, removeLibraryBadgeStylesheets } from '../components/LibraryTileBadge';
import { findCapsule, FoundCapsule, isCapsuleImageElement, isPortraitImageClass } from './capsuleFinder';

const BADGE_KEY = 'dpt-library-badge';
/**
 * Only the search on screen can succeed later than at once: it needs a tile
 * to be visible. Looked for a few minutes, then given up until next start.
 */
const RETRY_MS = 5000;
const MAX_RETRIES = 60;

type Log = (level: 'info' | 'warn', message: string) => void;

function steamImages(): Iterable<any> {
  const document = (window as any).SteamUIStore?.WindowStore?.GamepadUIMainWindowInstance?.BrowserWindow?.document;
  return document ? document.querySelectorAll('img') : [];
}

function findCapsuleItem(): FoundCapsule | null {
  return findCapsule({
    module: () => findModuleDetailsByExport(isPortraitImageClass)?.[0],
    // Decky versions before Steam's new bundles don't have scopes
    scopes: () => moduleScopes?.values?.() ?? [],
    images: steamImages,
  });
}

/**
 * Puts badges on the tiles, now or as soon as the tile component is found.
 * If it can't be found, nothing is patched. Returns a cleanup function.
 */
export function patchLibraryCapsules(log: Log): () => void {
  let unpatch: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const attempt = (retries: number) => {
    timer = null;
    const found = findCapsuleItem();
    if (found) {
      unpatch = patchCapsuleItem(found.component);
      log('info', `Library tile component found (${found.source})`);
      return;
    }
    if (retries === 0) log('warn', 'Library tile component not found in Steam\'s code, watching for a tile on screen');
    if (retries >= MAX_RETRIES) {
      log('warn', 'Library tile component not found, library tile badges are disabled');
      return;
    }
    timer = setTimeout(() => attempt(retries + 1), RETRY_MS);
  };
  attempt(0);

  return () => {
    if (timer) clearTimeout(timer);
    unpatch?.();
    removeLibraryBadgeStylesheets();
  };
}

function patchCapsuleItem(capsuleItem: any): () => void {
  const patch = afterPatch(capsuleItem, 'type', (args: any[], ret: any) => {
    try {
      // Injected even when the position is 'none': the badge then renders
      // nothing, but switching the setting back on applies live to tiles
      // that are already on screen instead of only after a remount.
      const appid = args?.[0]?.app?.appid;
      if (appid === undefined || appid === null) return ret;

      // The array holding the capsule image element; its DOM parent is the
      // tile box (position: relative), so our absolutely positioned badge
      // lands on the artwork and follows Steam's focus scale animation.
      const container = findInReactTree(
        ret,
        (x: any) => Array.isArray(x?.props?.children) && x.props.children.some(isCapsuleImageElement)
      );
      if (!container || container.props.children.some((c: any) => c?.key === BADGE_KEY)) {
        return ret;
      }

      container.props.children.push(<LibraryTileBadge key={BADGE_KEY} appid={String(appid)} />);
    } catch (e) {
      // Never break Steam's library rendering
    }
    return ret;
  });

  return () => {
    try {
      patch.unpatch();
    } catch (e) {
      // ignore
    }
  };
}
