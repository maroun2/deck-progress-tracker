/**
 * The decisions behind the two badges, kept apart from React so they can be
 * tested.
 */
import type { LibraryBadgeTag } from './libraryBadgeStore';

/** The tag a library tile shows, or null for no badge. */
export function tileTag(
  state: {
    tagsLoaded: boolean;
    showBacklog: boolean;
    tags: Record<string, LibraryBadgeTag>;
    hidden: Record<string, boolean>;
  },
  appid: string
): LibraryBadgeTag | null {
  if (!state.tagsLoaded || state.hidden[appid]) return null;
  if (state.tags[appid]) return state.tags[appid];
  return state.showBacklog ? 'backlog' : null;
}

export function badgeTooltipKey(hasTag: boolean, isManual: boolean) {
  if (!hasTag) return 'badge.clickToAddTag' as const;
  return isManual ? ('badge.manualTagEdit' as const) : ('badge.autoTagEdit' as const);
}

const FULLSCREEN_STATES = [
  'FullscreenEnterStart',
  'FullscreenEnterActive',
  'FullscreenEnterDone',
  'FullscreenExitStart',
  'FullscreenExitActive',
] as const;

/** Whether the game page badge is visible, given the header's class names. */
export function isBadgeVisible(className: string, classes: Record<string, string>): boolean {
  if (className.includes(classes.FullscreenExitDone)) return true;
  return !FULLSCREEN_STATES.some((state) => className.includes(classes[state]));
}
