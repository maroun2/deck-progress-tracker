"""
Pure rules for tags and for deciding which games a sync has to process.
No database, Steam or Decky access here.
"""

from typing import Any, Dict, Optional

ONE_YEAR_SECONDS = 365 * 24 * 60 * 60

# A complete check of a game (HowLongToBeat and achievements both answered)
# is repeated after two weeks, spread over a week so the whole library isn't
# due on the same day.
RECHECK_AFTER_SECONDS = 14 * 24 * 60 * 60
RECHECK_SPREAD_DAYS = 7
# A check that got no answer (offline, rate limit, timeout) is retried sooner.
RETRY_INCOMPLETE_AFTER_SECONDS = 6 * 60 * 60


def is_non_steam(appid) -> bool:
    """Non-Steam shortcuts have ids above 2 billion (CRC32 hash)."""
    try:
        return int(appid) > 2000000000
    except (ValueError, TypeError):
        return False


def auto_tag(stats: Optional[Dict[str, Any]], hltb: Optional[Dict[str, Any]],
             settings: Dict[str, Any], now: float) -> Optional[str]:
    """Automatic tag of a game.

    1. Mastered: achievement percentage >= mastered_threshold (default 85%)
    2. Completed: playtime >= main_story time from HLTB
    3. Dropped: not played for over 1 year
    4. In Progress: playtime >= threshold (default 30 min)
    None means Backlog.
    """
    if not stats:
        return None

    # The percentage isn't stored in the database
    total = stats.get('total_achievements') or 0
    unlocked = stats.get('unlocked_achievements') or 0
    percentage = (unlocked / total) * 100 if total > 0 else 0
    if percentage >= settings.get('mastered_threshold', 85):
        return "mastered"

    playtime = stats.get('playtime_minutes') or 0
    if hltb and hltb.get('main_story') and playtime >= hltb['main_story'] * 60:
        return "completed"

    last_played = stats.get('rt_last_time_played')
    if last_played and last_played > 0 and now - last_played > ONE_YEAR_SECONDS:
        return "dropped"

    if playtime >= settings.get('in_progress_threshold', 30):
        return "in_progress"
    return None


def sync_reason(appid: str, game: Dict[str, Any], stored: Optional[Dict[str, Any]],
                settings: Dict[str, Any], now: float, known_minutes: int = 0) -> Optional[str]:
    """Why a game has to be synced again, or None when nothing changed.

    `game` is what Steam reports now, `stored` the database state from
    Database.get_sync_state(). `known_minutes` is the playtime of a non-Steam
    game known from outside the frontend.
    """
    if not stored or not stored.get('checked_at'):
        return "never checked"

    playtime = max(int(float(game.get('playtime_minutes') or 0)), known_minutes)
    if playtime > (stored.get('playtime_minutes') or 0):
        return "playtime"
    if (game.get('rt_last_time_played') or None) != (stored.get('rt_last_time_played') or None):
        return "last played"
    if game.get('name') and game['name'] != stored.get('game_name'):
        return "name"

    has_hltb = bool(stored.get('has_hltb'))
    hidden = (is_non_steam(appid) and not has_hltb) or bool(game.get('is_tool'))
    if hidden != bool(stored.get('is_hidden')):
        return "hidden"

    achievements = game.get('achievements')
    if achievements and achievements.get('total') and (
            achievements['total'] != stored.get('total_achievements')
            or (achievements.get('unlocked') or 0) != stored.get('unlocked_achievements')):
        return "achievements"

    if not hidden and not stored.get('is_manual'):
        tag = auto_tag(stored, stored, settings, now)
        if tag and tag != stored.get('tag'):
            return "tag"

    # A clock set back must not postpone checks forever
    age = abs(now - stored['checked_at'])
    if not stored.get('complete'):
        return "incomplete check" if age >= RETRY_INCOMPLETE_AFTER_SECONDS else None
    try:
        spread = (int(appid) % RECHECK_SPREAD_DAYS) * 24 * 60 * 60
    except (ValueError, TypeError):
        spread = 0
    return "old check" if age >= RECHECK_AFTER_SECONDS + spread else None
