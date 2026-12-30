/**
 * Game lists in the Quick Access panel can hold hundreds of games, so they
 * are rendered a page at a time.
 */
export const LIST_PAGE_SIZE = 50;

export function pageOf<T>(items: T[], shown: number = LIST_PAGE_SIZE): { visible: T[]; left: number } {
  return { visible: items.slice(0, shown), left: Math.max(items.length - shown, 0) };
}

/** The first row added by "Show more". */
export interface FocusTarget {
  section: string;
  appid: string;
}

/** The same game can be listed in two open sections; only one row matches. */
export function isFocusTarget(target: FocusTarget | null, section: string, appid: string): boolean {
  return target?.section === section && target.appid === appid;
}
