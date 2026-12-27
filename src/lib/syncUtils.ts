/**
 * Sync Utilities
 * Shared functions for syncing game data using Steam's frontend API
 */

import { call } from '@decky/api';
import { notifyTagsChanged } from './libraryBadgeStore';

/**
 * Achievement data structure
 */
export interface AchievementData {
  total: number;
  unlocked: number;
  percentage: number;
  all_unlocked: boolean;
}

/**
 * Game list result from backend
 */
interface GameListResult {
  success: boolean;
  games?: { appid: string; name?: string }[];
  error?: string;
}

/**
 * Sync result from backend
 */
export interface SyncResult {
  success: boolean;
  total?: number;
  synced?: number;
  unchanged?: number;  // Games skipped because nothing changed since their last sync
  new_tags?: number;  // Count of games that got new/changed tags
  errors?: number;
  error?: string;
}

/**
 * Get all owned game appids from Steam's frontend API
 * This includes both installed and uninstalled games
 * Uses SteamClient.Apps.GetAllApps() which has access to the full library
 */
export const getAllOwnedGameIds = async (): Promise<string[]> => {
  // Primary method: SteamClient.Apps.GetAllApps()
  const steamClient = (window as any).SteamClient;
  if (steamClient?.Apps?.GetAllApps) {
    try {
      const apps = await steamClient.Apps.GetAllApps();
      if (apps && apps.length > 0) {
        const ids = apps.map((a: any) => String(a.appid || a)).filter((id: string) => parseInt(id) > 0);
        console.log(`[DPT] GetAllApps returned ${ids.length} games`);
        return ids;
      }
      console.log('[DPT] GetAllApps returned empty');
    } catch (e) {
      console.log('[DPT] GetAllApps failed:', e);
    }
  } else {
    console.log('[DPT] GetAllApps not available');
  }

  const appStore = (window as any).appStore;
  const collectionStore = (window as any).collectionStore;

  // Fallback 1: collectionStore.allAppsCollection
  if (collectionStore?.allAppsCollection?.allApps) {
    try {
      const allApps = collectionStore.allAppsCollection.allApps;
      if (allApps && allApps.length > 0) {
        const ids = allApps.map((a: any) => String(a.appid || a)).filter((id: string) => parseInt(id) > 0);
        console.log(`[DPT] collectionStore.allAppsCollection.allApps returned ${ids.length} games`);
        return ids;
      }
      console.log('[DPT] collectionStore.allAppsCollection.allApps empty');
    } catch (e) {
      console.log('[DPT] collectionStore.allAppsCollection failed:', e);
    }
  }

  // Fallback 2: collectionStore.allGamesCollection
  if (collectionStore?.allGamesCollection?.allApps) {
    try {
      const allApps = collectionStore.allGamesCollection.allApps;
      if (allApps && allApps.length > 0) {
        const ids = allApps.map((a: any) => String(a.appid || a)).filter((id: string) => parseInt(id) > 0);
        console.log(`[DPT] collectionStore.allGamesCollection.allApps returned ${ids.length} games`);
        return ids;
      }
      console.log('[DPT] collectionStore.allGamesCollection.allApps empty');
    } catch (e) {
      console.log('[DPT] collectionStore.allGamesCollection failed:', e);
    }
  }

  // Fallback 3: appStore.allApps getter
  if (appStore?.allApps) {
    try {
      const allApps = appStore.allApps;
      if (allApps && allApps.length > 0) {
        const ids = allApps.map((a: any) => String(a.appid || a)).filter((id: string) => parseInt(id) > 0);
        console.log(`[DPT] appStore.allApps returned ${ids.length} games`);
        return ids;
      }
      console.log('[DPT] appStore.allApps empty');
    } catch (e) {
      console.log('[DPT] appStore.allApps failed:', e);
    }
  }

  // Fallback 4: appStore.m_mapApps (Map of all apps)
  if (appStore?.m_mapApps instanceof Map) {
    const appids = Array.from(appStore.m_mapApps.keys()).map((id: any) => String(id));
    const filtered = appids.filter((id: string) => parseInt(id) > 0);
    console.log(`[DPT] appStore.m_mapApps returned ${filtered.length} games`);
    if (filtered.length > 0) return filtered;
  }

  console.log('[DPT] All frontend game discovery methods failed');
  return [];
};

/**
 * Get achievement data for a list of appids from Steam's frontend API
 * Uses window.appAchievementProgressCache.m_achievementProgress.mapCache for full data
 */
export const getAchievementData = async (appids: string[]): Promise<Record<string, AchievementData>> => {
  const achievementMap: Record<string, AchievementData> = {};

  const achievementCache = (window as any).appAchievementProgressCache;

  if (!achievementCache) {
    return achievementMap;
  }

  const mapCache = achievementCache.m_achievementProgress?.mapCache;

  if (!mapCache) {
    return achievementMap;
  }

  for (const appid of appids) {
    try {
      const entry = mapCache.get(parseInt(appid));

      if (entry && entry.total > 0) {
        achievementMap[appid] = {
          total: entry.total,
          unlocked: entry.unlocked || 0,
          percentage: entry.percentage || 0,
          all_unlocked: entry.all_unlocked || false
        };
      }
    } catch (e: any) {
    }
  }

  return achievementMap;
};

/**
 * Game data structure including playtime, last played timestamp, and
 * whether it's a Steam tool/app rather than a real game.
 */
export interface GameData {
  playtime_minutes: number;
  rt_last_time_played: number | null;
  is_tool: boolean;
}

// Steam's app_type bitmask (from appStore.GetAppOverviewByAppID().app_type).
// Bits that are never real, playable games - dedicated servers, SDKs,
// soundtracks, etc. - which otherwise sync in and clutter the Backlog
// (https://github.com/maroun2/deck-progress-tracker/issues/4).
const NON_GAME_APP_TYPE_BITS =
  2 /* Application */ |
  4 /* Tool */ |
  8 /* Demo */ |
  64 /* Guide */ |
  128 /* Driver */ |
  256 /* Config */ |
  512 /* Hardware */ |
  2048 /* Video */ |
  4096 /* Plugin */ |
  8192 /* Music */;
const GAME_APP_TYPE_BIT = 1; // Game

/**
 * Whether a Steam app overview looks like a non-game tool/app.
 * A missing/zero app_type (e.g. some non-Steam shortcuts) is never treated
 * as "it's a tool" - we only flag it when Steam explicitly says so, to
 * avoid accidentally hiding a real game due to incomplete overview data.
 */
const isLikelySteamTool = (overview: any): boolean => {
  const appType = overview?.app_type;
  if (!appType) return false;
  if (appType & GAME_APP_TYPE_BIT) return false;
  return (appType & NON_GAME_APP_TYPE_BITS) !== 0;
};

/**
 * Get playtime and last played data for a list of appids from Steam's frontend API
 * Uses window.appStore which is Steam's internal game data cache
 */
export const getPlaytimeData = async (appids: string[]): Promise<Record<string, GameData>> => {
  const gameDataMap: Record<string, GameData> = {};

  const appStore = (window as any).appStore;

  if (!appStore) {
    return gameDataMap;
  }

  for (const appid of appids) {
    try {
      const overview = appStore.GetAppOverviewByAppID(parseInt(appid));
      if (overview) {
        const playtime = overview.minutes_playtime_forever || 0;
        const rtLastTimePlayed = overview.rt_last_time_played || null;

        gameDataMap[appid] = {
          playtime_minutes: playtime,
          rt_last_time_played: rtLastTimePlayed,
          is_tool: isLikelySteamTool(overview)
        };
      }
    } catch (e) {
    }
  }

  return gameDataMap;
};

/**
 * Get game names for a list of appids from Steam's frontend API
 * Uses window.appStore.GetAppOverviewByAppID which has the display_name property
 * This works for ALL owned games, even uninstalled ones
 */
export const getGameNames = async (appids: string[]): Promise<Record<string, string>> => {
  const nameMap: Record<string, string> = {};

  const appStore = (window as any).appStore;

  if (!appStore) {
    return nameMap;
  }

  for (const appid of appids) {
    try {
      const overview = appStore.GetAppOverviewByAppID(parseInt(appid));
      if (overview && overview.display_name) {
        nameMap[appid] = overview.display_name;
      }
    } catch (e) {
    }
  }

  return nameMap;
};

/**
 * Get achievement data with fallback: cache first, then API call
 * Unified function for fetching achievement data that tries cache first,
 * then falls back to calling SteamClient.Apps.GetMyAchievementsForApp
 *
 * @param appids List of appids to get achievement data for
 * @returns Map of appid -> achievement data (only includes games with achievements)
 */
export const getAchievementDataWithFallback = async (appids: string[]): Promise<Record<string, AchievementData>> => {
  const cacheData = await getAchievementData(appids);
  const achievementMap: Record<string, AchievementData> = { ...cacheData };

  const missingAppids = appids.filter(appid => !achievementMap[appid]);

  if (missingAppids.length === 0) {
    return achievementMap;
  }

  const steamClient = (window as any).SteamClient;
  if (!steamClient?.Apps?.GetMyAchievementsForApp) {
    return achievementMap;
  }

  for (const appid of missingAppids) {
    try {
      const promise = steamClient.Apps.GetMyAchievementsForApp(appid);

      if (promise && typeof promise.then === 'function') {
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Timeout')), 5000);
        });

        const result = await Promise.race([promise, timeoutPromise]);

        if (result && (result as any).result === 1 && (result as any).data?.rgAchievements) {
          const achievements = (result as any).data.rgAchievements;
          const total = achievements.length;
          const unlocked = achievements.filter((a: any) => a.bAchieved).length;
          const percentage = total > 0 ? (unlocked / total) * 100 : 0;

          achievementMap[appid] = {
            total,
            unlocked,
            percentage,
            all_unlocked: total > 0 && unlocked === total
          };
        }
      }
    } catch (e: any) {
    }
  }

  return achievementMap;
};

/**
 * Fetch achievement data on-demand using SteamClient.Apps.GetMyAchievementsForApp
 *
 * This uses Steam's internal API that fetches achievement data from Steam servers,
 * which works even for uninstalled games or games not in the frontend cache.
 *
 * `answered` is false when Steam didn't reply in time, so the game can be
 * asked about again soon. No data with `answered` true means no achievements.
 */
export const fetchAchievementsOnDemand = async (appid: string): Promise<{ data: AchievementData | null; answered: boolean }> => {
  const achievementCache = (window as any).appAchievementProgressCache;
  const mapCache = achievementCache?.m_achievementProgress?.mapCache;

  if (mapCache) {
    const existing = mapCache.get(parseInt(appid));
    if (existing && existing.total > 0) {
      return {
        data: {
          total: existing.total,
          unlocked: existing.unlocked || 0,
          percentage: existing.percentage || 0,
          all_unlocked: existing.all_unlocked || false
        },
        answered: true
      };
    }
  }

  const steamClient = (window as any).SteamClient;

  if (steamClient?.Apps?.GetMyAchievementsForApp) {
    try {
      const promise = steamClient.Apps.GetMyAchievementsForApp(appid);

      if (promise && typeof promise.then === 'function') {
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('Timeout')), 5000);
        });

        const result = await Promise.race([promise, timeoutPromise]);

        if (result && (result as any).result === 1 && (result as any).data?.rgAchievements) {
          const achievements = (result as any).data.rgAchievements;
          const total = achievements.length;
          const unlocked = achievements.filter((a: any) => a.bAchieved).length;
          const percentage = total > 0 ? (unlocked / total) * 100 : 0;

          return {
            data: { total, unlocked, percentage, all_unlocked: total > 0 && unlocked === total },
            answered: true
          };
        }
      }
    } catch (e: any) {
      return { data: null, answered: false };
    }
  }

  return { data: null, answered: true };
};

/**
 * Core sync helper: sync games with frontend data
 * Unified function used by both single-game and bulk sync
 * Uses cache + API fallback for achievements
 *
 * @param appids List of appids to sync
 * @returns Sync result from backend
 */
const syncGames = async (appids: string[]): Promise<SyncResult> => {
  try {
    const gameData = await getPlaytimeData(appids);

    const achievementData = await getAchievementDataWithFallback(appids);

    const gameNames = await getGameNames(appids);

    try {
      const result = await call<[{ game_data: Record<string, GameData>; achievement_data: Record<string, AchievementData>; game_names: Record<string, string> }], SyncResult>(
        'sync_library_with_playtime',
        { game_data: gameData, achievement_data: achievementData, game_names: gameNames }
      );

      if (result && result.success) {
        return result;
      } else {
        return result || { success: false, error: 'Backend returned null or undefined' };
      }
    } catch (backendError: any) {
      throw backendError;
    }

  } catch (e: any) {
    return { success: false, error: e?.message || 'Unknown error' };
  }
};

/**
 * Sync a single game with frontend data (playtime + achievements)
 * Called when viewing a game's detail page to get latest data
 * Uses cache + API fallback for achievements
 */
export const syncSingleGameWithFrontendData = async (appid: string): Promise<{ success: boolean; error?: string }> => {
  const result = await syncGames([appid]);
  if (result.success) {
    notifyTagsChanged();
  }

  return { success: result.success, error: result.error };
};

/**
 * The games that changed since their last sync, decided by the backend from
 * data the frontend already has in memory. All of them if that fails.
 */
const selectChangedGames = async (appids: string[]): Promise<string[]> => {
  try {
    const [gameData, names, achievements] = await Promise.all([
      getPlaytimeData(appids),
      getGameNames(appids),
      getAchievementData(appids),
    ]);
    const games: Record<string, any> = {};
    for (const appid of appids) {
      games[appid] = { ...gameData[appid], name: names[appid], achievements: achievements[appid] };
    }
    const plan = await call<[{ games: Record<string, any> }], { success: boolean; due?: string[] }>('plan_library_sync', { games });
    return plan?.success && plan.due ? plan.due : appids;
  } catch (e) {
    return appids;
  }
};

export interface ProgressiveSyncOptions {
  onProgress?: (current: number, total: number, gameName?: string) => void;
  /** Skip games that didn't change since their last sync. */
  onlyChanged?: boolean;
  /** Checked before every game, e.g. to stop when the plugin is unloaded. */
  isCancelled?: () => boolean;
}

/**
 * Progressive sync - process one game at a time completely before moving to next
 * This provides immediate feedback and avoids long waits for achievement fetching
 */
export const syncLibraryProgressive = async (
  { onProgress, onlyChanged = false, isCancelled = () => false }: ProgressiveSyncOptions = {}
): Promise<SyncResult> => {
  try {
    const settingsResult = await call<[], { settings: { source_all_owned?: boolean } }>('get_settings');
    const useAllOwned = settingsResult?.settings?.source_all_owned ?? true;

    let appids: string[];

    if (useAllOwned) {
      appids = await getAllOwnedGameIds();

      let retries = 0;
      const maxRetries = 8;
      const retryDelays = [2000, 3000, 4000, 5000, 7000, 8000, 9000, 10000];

      while (appids.length === 0 && retries < maxRetries) {
        const delay = retryDelays[retries];
        retries++;
        console.log(`[DPT] getAllOwnedGameIds retry ${retries}/${maxRetries}, waiting ${delay}ms`);

        await new Promise(resolve => setTimeout(resolve, delay));

        appids = await getAllOwnedGameIds();
      }

      if (appids.length === 0) {
        console.log('[DPT] Frontend discovery failed after all retries, falling back to backend get_all_games');
        const gamesResult = await call<[], GameListResult>('get_all_games');
        if (gamesResult.success && gamesResult.games) {
          appids = gamesResult.games.map(g => g.appid);
          console.log(`[DPT] Backend fallback returned ${appids.length} games`);
        }
      } else {
        console.log(`[DPT] Frontend discovery succeeded with ${appids.length} games`);
      }
    } else {
      const gamesResult = await call<[], GameListResult>('get_all_games');
      if (!gamesResult.success || !gamesResult.games) {
        return { success: false, error: gamesResult.error || 'Failed to get game list' };
      }
      appids = gamesResult.games.map(g => g.appid);
    }

    if (appids.length === 0) {
      return { success: true, total: 0, synced: 0, errors: 0 };
    }

    const libraryTotal = appids.length;
    if (onlyChanged) appids = await selectChangedGames(appids);
    const unchanged = libraryTotal - appids.length;

    const total = appids.length;
    let synced = 0;
    let errors = 0;
    let newTags = 0;

    for (let i = 0; i < appids.length; i++) {
      if (isCancelled()) return { success: false, error: 'Cancelled' };
      const appid = appids[i];

      try {
        const gameData = await getPlaytimeData([appid]);
        const gameInfo = gameData[appid] || { playtime_minutes: 0, rt_last_time_played: null, is_tool: false };

        const achievements = await fetchAchievementsOnDemand(appid);
        if (isCancelled()) return { success: false, error: 'Cancelled' };

        const gameNames = await getGameNames([appid]);
        const gameName = gameNames[appid] || `Game ${appid}`;

        if (onProgress) {
          onProgress(i + 1, total, gameName);
        }

        const result = await call<[any], any>('sync_single_game_with_data', {
          appid,
          game_data: gameInfo,
          achievement_data: achievements.data,
          achievements_answered: achievements.answered,
          game_name: gameName,
          is_bulk_sync: true,
          current_index: i + 1,
          total_count: total
        });

        if (result.success) {
          synced++;
          if (result.tag_changed) {
            newTags++;
            // Debounced in libraryBadgeStore, so a burst is one refresh
            notifyTagsChanged();
          }
        } else {
          errors++;
        }

      } catch (e: any) {
        errors++;
      }
    }

    if (total > 0) notifyTagsChanged();

    return {
      success: true,
      total: libraryTotal,
      synced,
      unchanged,
      new_tags: newTags,
      errors
    };

  } catch (e: any) {
    return { success: false, error: e?.message || 'Unknown error' };
  }
};

