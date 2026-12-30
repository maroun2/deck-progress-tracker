/**
 * Game lists in the Quick Access panel can hold hundreds of games, so they
 * are rendered a page at a time.
 */
export const LIST_PAGE_SIZE = 50;

export function pageOf<T>(items: T[], shown: number = LIST_PAGE_SIZE): { visible: T[]; left: number } {
  return { visible: items.slice(0, shown), left: Math.max(items.length - shown, 0) };
}
