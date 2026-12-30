import asyncio
import logging
import os
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
from unittest import mock

from tests import decky_stub

import main  # noqa: E402  (needs the decky stub installed first)
import steam_data  # noqa: E402
import sync_rules  # noqa: E402
from database import Database  # noqa: E402


def make_plugin(db=None):
    plugin = main.Plugin()
    plugin.db = db or mock.Mock()
    plugin.sync_in_progress = False
    plugin.sync_current = 0
    plugin.sync_total = 0
    plugin._library_sync_lock = asyncio.Lock()
    plugin._sync_progress_updated = time.monotonic()
    plugin._progressive_sync_active = False
    plugin._progressive_calls_running = 0
    return plugin


class FakeResponse:
    def __init__(self, body: bytes):
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


async def ticks_while(coro, interval=0.01):
    """Run coro and count how often the event loop got to run meanwhile."""
    ticks = 0
    done = asyncio.Event()

    async def ticker():
        nonlocal ticks
        while not done.is_set():
            await asyncio.sleep(interval)
            ticks += 1

    task = asyncio.create_task(ticker())
    try:
        result = await coro
    finally:
        done.set()
        await task
    return result, ticks


class LibrarySyncTests(unittest.IsolatedAsyncioTestCase):
    def _payload(self, n=2):
        return {
            "game_data": {str(i): {"playtime_minutes": 10} for i in range(1, n + 1)},
            "achievement_data": {},
            "game_names": {},
        }

    async def test_overlapping_syncs_are_serialized_not_dropped(self):
        plugin = make_plugin()
        plugin.db.get_hltb_cache = mock.AsyncMock(return_value={"main_story": 1})
        gate = asyncio.Event()
        running = 0
        max_running = 0
        synced = []

        async def slow_sync(self, appid, *args, **kwargs):
            nonlocal running, max_running
            running += 1
            max_running = max(max_running, running)
            synced.append(appid)
            await gate.wait()
            running -= 1
            return {}

        with mock.patch.object(main.Plugin, "sync_game_with_playtime", slow_sync):
            first = asyncio.create_task(main.Plugin.sync_library_with_playtime(plugin, self._payload(1)))
            await asyncio.sleep(0.05)
            second = asyncio.create_task(main.Plugin.sync_library_with_playtime(
                plugin, {"game_data": {"9": {"playtime_minutes": 1}}, "achievement_data": {}, "game_names": {}}))
            await asyncio.sleep(0.05)
            self.assertEqual(synced, ["1"], "second sync must wait for the first")
            gate.set()
            results = await asyncio.wait_for(asyncio.gather(first, second), timeout=5)

        self.assertEqual(synced, ["1", "9"])
        self.assertEqual(max_running, 1)
        self.assertTrue(all(r["success"] for r in results))
        self.assertEqual((plugin.sync_in_progress, plugin.sync_current, plugin.sync_total), (False, 0, 0))
        self.assertFalse(plugin._library_sync_lock.locked())

    async def test_per_game_failure_clears_progress(self):
        plugin = make_plugin()
        plugin.db.get_hltb_cache = mock.AsyncMock(return_value=None)
        with mock.patch.object(main.Plugin, "sync_game_with_playtime",
                               mock.AsyncMock(side_effect=RuntimeError("boom"))):
            result = await main.Plugin.sync_library_with_playtime(plugin, self._payload())
        self.assertTrue(result["success"])
        self.assertEqual(result["errors"], 2)
        self.assertEqual((plugin.sync_in_progress, plugin.sync_current, plugin.sync_total), (False, 0, 0))

    async def test_unexpected_error_clears_progress_and_releases_lock(self):
        plugin = make_plugin()
        payload = self._payload()
        payload["game_names"] = ["not", "a", "dict"]  # .get() raises outside the per-game try
        result = await main.Plugin.sync_library_with_playtime(plugin, payload)
        self.assertFalse(result["success"])
        self.assertEqual((plugin.sync_in_progress, plugin.sync_current, plugin.sync_total), (False, 0, 0))
        self.assertFalse(plugin._library_sync_lock.locked())

    async def test_cancelled_sync_clears_progress_and_releases_lock(self):
        plugin = make_plugin()
        plugin.db.get_hltb_cache = mock.AsyncMock(return_value={"main_story": 1})
        started = asyncio.Event()

        async def hang(self, appid, *args, **kwargs):
            started.set()
            await asyncio.Event().wait()

        with mock.patch.object(main.Plugin, "sync_game_with_playtime", hang):
            task = asyncio.create_task(main.Plugin.sync_library_with_playtime(plugin, self._payload()))
            await started.wait()
            self.assertTrue(plugin.sync_in_progress)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual((plugin.sync_in_progress, plugin.sync_current, plugin.sync_total), (False, 0, 0))
        self.assertFalse(plugin._library_sync_lock.locked())

    async def test_library_sync_leaves_progress_of_running_progressive_sync(self):
        plugin = make_plugin()
        plugin._progressive_sync_active = True
        plugin.sync_in_progress, plugin.sync_current, plugin.sync_total = True, 5, 10
        plugin.db.get_hltb_cache = mock.AsyncMock(return_value={"main_story": 1})
        with mock.patch.object(main.Plugin, "sync_game_with_playtime", mock.AsyncMock(return_value={})):
            await main.Plugin.sync_library_with_playtime(plugin, self._payload(1))
        self.assertEqual((plugin.sync_in_progress, plugin.sync_current, plugin.sync_total), (True, 5, 10))

    async def test_bulk_single_game_sync_clears_progress_on_last_game(self):
        plugin = make_plugin()
        with mock.patch.object(main.Plugin, "sync_game_with_playtime",
                               mock.AsyncMock(side_effect=RuntimeError("boom"))):
            result = await main.Plugin.sync_single_game_with_data(plugin, {
                "appid": "1", "game_data": {}, "is_bulk_sync": True,
                "current_index": 3, "total_count": 3,
            })
        self.assertFalse(result["success"])
        self.assertFalse(plugin.sync_in_progress)

    def _bulk_call(self, plugin, index, total):
        return main.Plugin.sync_single_game_with_data(plugin, {
            "appid": str(index), "game_data": {}, "is_bulk_sync": True,
            "current_index": index, "total_count": total,
        })

    async def test_progressive_sync_ending_during_library_sync_stays_ended(self):
        plugin = make_plugin()
        plugin.db.get_hltb_cache = mock.AsyncMock(return_value={"main_story": 1})
        gate = asyncio.Event()

        async def sync_game(self, appid, *args, **kwargs):
            if appid == "lib":
                await gate.wait()
            return {}

        with mock.patch.object(main.Plugin, "sync_game_with_playtime", sync_game):
            await self._bulk_call(plugin, 1, 2)
            library = asyncio.create_task(main.Plugin.sync_library_with_playtime(
                plugin, {"game_data": {"lib": {}}}))
            await asyncio.sleep(0.05)
            await self._bulk_call(plugin, 2, 2)
            gate.set()
            await asyncio.wait_for(library, timeout=5)

        self.assertFalse((await main.Plugin.get_sync_progress(plugin))["syncing"])

    async def test_slow_progressive_game_is_not_stale(self):
        plugin = make_plugin()
        gate = asyncio.Event()

        async def sync_game(self, *args, **kwargs):
            await gate.wait()
            return {}

        later = time.monotonic() + main.SYNC_PROGRESS_STALE_SECONDS + 60
        with mock.patch.object(main.Plugin, "sync_game_with_playtime", sync_game):
            call = asyncio.create_task(self._bulk_call(plugin, 1, 5))
            await asyncio.sleep(0.05)
            with mock.patch("main.time.monotonic", return_value=later):
                self.assertTrue((await main.Plugin.get_sync_progress(plugin))["syncing"])
            gate.set()
            await asyncio.wait_for(call, timeout=5)
        self.assertEqual(plugin._progressive_calls_running, 0)

    async def test_stale_progressive_sync_flag_is_cleared(self):
        plugin = make_plugin()
        plugin.sync_in_progress, plugin.sync_current, plugin.sync_total = True, 3, 10

        plugin._sync_progress_updated = time.monotonic()
        self.assertTrue((await main.Plugin.get_sync_progress(plugin))["syncing"])

        plugin._sync_progress_updated = time.monotonic() - main.SYNC_PROGRESS_STALE_SECONDS - 1
        async with plugin._library_sync_lock:  # a library sync is running: not stale
            self.assertTrue((await main.Plugin.get_sync_progress(plugin))["syncing"])
        progress = await main.Plugin.get_sync_progress(plugin)
        self.assertEqual((progress["syncing"], progress["current"], progress["total"]), (False, 0, 0))


class NonBlockingNetworkTests(unittest.IsolatedAsyncioTestCase):
    async def test_store_name_lookup_does_not_block_event_loop(self):
        plugin = make_plugin()

        def slow_urlopen(req, timeout=None):
            time.sleep(0.3)
            return FakeResponse(b'{"10": {"success": true, "data": {"name": "Counter-Strike"}}}')

        with mock.patch("urllib.request.urlopen", slow_urlopen):
            name, ticks = await ticks_while(main.Plugin._fetch_game_name_from_steam_store(plugin, "10"))
        self.assertEqual(name, "Counter-Strike")
        self.assertGreaterEqual(ticks, 5, "event loop was stalled by urlopen")

    async def test_web_api_achievements_do_not_block_event_loop(self):
        service = steam_data.SteamDataService()
        service.get_steam_api_key = mock.AsyncMock(return_value="SECRETKEY")

        def slow_urlopen(req, timeout=None):
            time.sleep(0.3)
            return FakeResponse(
                b'{"playerstats": {"success": true, "achievements": '
                b'[{"achieved": 1}, {"achieved": 0}, {"achieved": 1}, {"achieved": 0}]}}'
            )

        with mock.patch("urllib.request.urlopen", slow_urlopen):
            result, ticks = await ticks_while(service.get_achievements_from_web_api("10", "7656"))
        self.assertEqual(result, {"total": 4, "unlocked": 2, "percentage": 50.0})
        self.assertGreaterEqual(ticks, 5, "event loop was stalled by urlopen")

    async def test_store_lookup_failure_is_logged_and_returns_none(self):
        plugin = make_plugin()
        decky_stub.log_handler.records.clear()
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.URLError("offline")):
            self.assertIsNone(await main.Plugin._fetch_game_name_from_steam_store(plugin, "10"))
        warnings = decky_stub.log_handler.messages(logging.WARNING)
        self.assertTrue(any("appid 10" in m and "offline" in m for m in warnings), warnings)

    async def test_web_api_failure_is_logged_without_api_key(self):
        service = steam_data.SteamDataService()
        service.get_steam_api_key = mock.AsyncMock(return_value="SECRETKEY")
        decky_stub.log_handler.records.clear()
        with mock.patch("urllib.request.urlopen", side_effect=urllib.error.URLError("offline")):
            result = await service.get_achievements_from_web_api("10", "7656")
        self.assertEqual(result, {"total": 0, "unlocked": 0, "percentage": 0.0})
        warnings = decky_stub.log_handler.messages(logging.WARNING)
        self.assertTrue(any("appid 10" in m for m in warnings), warnings)
        self.assertFalse(any("SECRETKEY" in m for m in decky_stub.log_handler.messages()))


class ApiKeyLoggingTests(unittest.IsolatedAsyncioTestCase):
    async def test_malformed_api_key_is_not_logged(self):
        service = steam_data.SteamDataService()
        # A stray newline makes http.client quote the whole URL in its error.
        service.get_steam_api_key = mock.AsyncMock(return_value="SECRETKEY\n")
        decky_stub.log_handler.records.clear()
        await service.get_achievements_from_web_api("10", "7656")
        messages = decky_stub.log_handler.messages()
        self.assertTrue(any("InvalidURL" in m for m in messages), messages)
        self.assertFalse(any("SECRETKEY" in m for m in messages), messages)


class DatabaseTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Database(os.path.join(self.tmp.name, "game_tracker.db"))
        await self.db.init_database()

    async def asyncTearDown(self):
        self.db.close()
        self.tmp.cleanup()

    async def test_tag_round_trip(self):
        self.assertIsNone(await self.db.get_tag("42"))
        self.assertTrue(await self.db.set_tag("42", "in_progress"))
        tag = await self.db.get_tag("42")
        self.assertEqual((tag["tag"], tag["is_manual"]), ("in_progress", False))
        self.assertTrue(await self.db.set_tag("42", "mastered", is_manual=True))
        tag = await self.db.get_tag("42")
        self.assertEqual((tag["tag"], tag["is_manual"]), ("mastered", True))
        self.assertTrue(await self.db.remove_tag("42"))
        self.assertIsNone(await self.db.get_tag("42"))

    async def test_settings_round_trip(self):
        self.assertEqual(await self.db.get_setting("missing", "dflt"), "dflt")
        await self.db.set_setting("flag", True)
        await self.db.set_setting("threshold", 85)
        self.assertIs(await self.db.get_setting("flag"), True)
        self.assertEqual(await self.db.get_setting("threshold"), 85.0)
        self.assertFalse(await self.db.set_setting("nothing", None))


class StopSignalTests(unittest.TestCase):
    """Decky Loader stops a plugin with SIGTERM and closes its socket. The
    loader's read loop in the plugin process then never yields again."""

    SCRIPT = """
import asyncio, logging, os, signal, sys, tempfile, time
from tests import decky_stub
import main

async def shutdown(plugin):
    await plugin._unload()
    sys.exit(0)

async def run():
    # Order as in Decky Loader: its handler is installed before _main runs
    loop = asyncio.get_running_loop()
    plugin = main.Plugin()
    stopping = asyncio.Event()

    def on_signal():
        asyncio.ensure_future(shutdown(plugin))
        stopping.set()

    async def closed_socket_reader():
        await stopping.wait()
        while True:
            pass

    loop.add_signal_handler(signal.SIGTERM, on_signal)
    main.decky.logger.addHandler(logging.StreamHandler(sys.stdout))
    os.environ['DECKY_PLUGIN_RUNTIME_DIR'] = tempfile.mkdtemp()
    await plugin._main()
    reader = asyncio.ensure_future(closed_socket_reader())
    request = asyncio.ensure_future(asyncio.to_thread(time.sleep, 30))
    await asyncio.sleep(0.1)
    os.write(1, b'READY\\n')
    await asyncio.sleep(60)

asyncio.run(run())
"""

    def test_stops_with_blocked_event_loop_and_running_request(self):
        process = subprocess.Popen(
            [sys.executable, "-c", self.SCRIPT], cwd=decky_stub.REPO_ROOT,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        try:
            for line in process.stdout:
                if "READY" in line:
                    break
            process.terminate()
            output, _ = process.communicate(timeout=20)
        finally:
            process.kill()
        self.assertIn("Database connection closed", output)
        self.assertEqual(process.returncode, 0)


class UnloadNeverWaitsTests(unittest.IsolatedAsyncioTestCase):
    async def test_unload_finishes_in_one_step(self):
        with tempfile.TemporaryDirectory() as directory:
            plugin = make_plugin(Database(os.path.join(directory, "test.db")))
            await plugin.db.init_database()
            plugin.dropped_task = asyncio.create_task(asyncio.sleep(60))
            await asyncio.sleep(0)
            close = plugin.db.close
            # Slow enough that a thread can't be done before it is awaited
            plugin.db.close = lambda: (time.sleep(0.05), close())
            with self.assertRaises(StopIteration, msg="_unload must not wait for the event loop"):
                plugin._unload().send(None)
            self.assertIsNone(plugin.db.connection)


class StartTests(unittest.IsolatedAsyncioTestCase):
    async def test_starts_without_the_signal_handler(self):
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.dict(os.environ, {"DECKY_PLUGIN_RUNTIME_DIR": directory}), \
                mock.patch.object(main.signal, "signal", side_effect=ValueError("not the main thread")):
            plugin = main.Plugin()
            await plugin._main()
            self.assertTrue((await plugin.get_settings())["success"])
            plugin._stop()


class SyncReasonTests(unittest.TestCase):
    NOW = 1_800_000_000

    def reason(self, game=None, appid="70", known=0, settings=None, **stored):
        base = {"game_name": "Game", "playtime_minutes": 100, "rt_last_time_played": self.NOW - 1000,
                "total_achievements": 10, "unlocked_achievements": 2, "is_hidden": 0, "tag": "in_progress",
                "is_manual": 0, "has_hltb": 1, "main_story": 50, "checked_at": self.NOW - 100, "complete": 1}
        base.update(stored)
        now = {"playtime_minutes": 100, "rt_last_time_played": self.NOW - 1000, "is_tool": False, "name": "Game"}
        now.update(game or {})
        return sync_rules.sync_reason(appid, now, base, settings or {}, self.NOW, known)

    def test_unchanged_game_is_skipped(self):
        self.assertIsNone(self.reason())
        self.assertIsNone(self.reason({"achievements": {"total": 10, "unlocked": 2}}))
        # Playtime never shrinks in the database either
        self.assertIsNone(self.reason({"playtime_minutes": 0}))

    def test_new_games_and_changes_are_due(self):
        self.assertEqual(sync_rules.sync_reason("70", {}, None, {}, self.NOW), "never checked")
        self.assertEqual(self.reason(checked_at=None), "never checked")
        self.assertEqual(self.reason({"playtime_minutes": "101.5"}), "playtime")
        self.assertEqual(self.reason({"rt_last_time_played": self.NOW}), "last played")
        self.assertEqual(self.reason({"name": "Renamed"}), "name")
        self.assertEqual(self.reason({"is_tool": True}), "hidden")
        self.assertEqual(self.reason({"achievements": {"total": 10, "unlocked": 3}}), "achievements")

    def test_tag_rules_changed_by_time_or_settings(self):
        long_ago = self.NOW - 400 * 24 * 3600
        self.assertEqual(self.reason({"rt_last_time_played": long_ago}, rt_last_time_played=long_ago), "tag")
        self.assertEqual(self.reason(settings={"mastered_threshold": 20}), "tag")
        self.assertIsNone(self.reason(settings={"mastered_threshold": 20}, is_manual=1))

    def test_non_steam_games(self):
        shortcut = "3000000000"
        self.assertIsNone(self.reason(appid=shortcut))
        self.assertIsNone(self.reason(appid=shortcut, has_hltb=0, main_story=None, is_hidden=1))
        self.assertEqual(self.reason(appid=shortcut, known=150), "playtime")

    def test_checks_expire(self):
        day = 24 * 3600
        self.assertIsNone(self.reason(complete=0, checked_at=self.NOW - 3600))
        self.assertEqual(self.reason(complete=0, checked_at=self.NOW - 7 * 3600), "incomplete check")
        self.assertIsNone(self.reason(checked_at=self.NOW - 13 * day))
        self.assertEqual(self.reason(checked_at=self.NOW - 21 * day), "old check")


class LibraryPlanTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self._dir = tempfile.TemporaryDirectory()
        self.db = Database(os.path.join(self._dir.name, "test.db"))
        await self.db.init_database()
        self.plugin = make_plugin(self.db)
        self.plugin.steam_service = mock.Mock(get_game_playtime=mock.AsyncMock(return_value=0))
        self.plugin.hltb_service = mock.Mock(available=True, search_game=mock.AsyncMock(return_value={}))

    async def asyncTearDown(self):
        self.db.close()
        self._dir.cleanup()

    GAMES = {str(i): {"playtime_minutes": 40 * i, "rt_last_time_played": None, "is_tool": False,
                      "name": f"Title {i}"} for i in range(4)}

    async def _sync(self, appids, answered=True):
        for appid in appids:
            game = self.GAMES[appid]
            result = await self.plugin.sync_single_game_with_data({
                "appid": appid, "game_data": game, "achievement_data": None,
                "achievements_answered": answered, "game_name": game["name"]})
            self.assertTrue(result["success"])

    async def _due(self, games=None):
        return (await self.plugin.plan_library_sync({"games": games or self.GAMES}))["due"]

    async def test_second_start_has_nothing_to_do(self):
        self.assertEqual(await self._due(), list(self.GAMES))
        await self._sync(await self._due())
        self.assertEqual(await self._due(), [])

    async def test_only_the_played_game_is_due(self):
        await self._sync(self.GAMES)
        games = {**self.GAMES, "2": {**self.GAMES["2"], "playtime_minutes": 300}}
        self.assertEqual(await self._due(games), ["2"])
        await self.plugin.set_manual_tag("1", "completed")
        self.assertEqual(await self._due(), [])

    async def test_unanswered_lookups_are_marked_incomplete(self):
        await self._sync(["0"], answered=False)
        self.plugin.hltb_service.search_game.return_value = None
        await self._sync(["1"])
        self.plugin.hltb_service.available = False
        await self._sync(["2"])
        state = await self.db.get_sync_state()
        self.assertEqual([state[i]["complete"] for i in "012"], [0, 0, 1])


class PanelLoggingTests(unittest.IsolatedAsyncioTestCase):
    """The open panel asks for the lists every 10 s; the log must not grow
    with the size of the library."""

    async def test_list_calls_log_a_fixed_number_of_lines(self):
        ids = [str(n) for n in range(200)]
        db = mock.Mock()
        db.get_all_tags = mock.AsyncMock(
            return_value=[{'appid': i, 'tag': 'completed'} for i in ids[:100]])
        db.get_game_stats = mock.AsyncMock(return_value={'game_name': 'Name'})
        db.get_all_game_stats = mock.AsyncMock(return_value=[{'appid': i} for i in ids])
        plugin = make_plugin(db)

        with self.assertLogs(main.logger, level='DEBUG') as logs:
            tagged = await plugin.get_all_tags_with_names()
            backlog = await plugin.get_backlog_games()

        self.assertEqual(len(tagged['games']), 100)
        self.assertEqual(len(backlog['games']), 100)
        self.assertLess(len(logs.records), 12)


class PureFunctionTests(unittest.TestCase):
    def test_parse_vdf_nested(self):
        data = steam_data.parse_vdf('"AppState"\n{\n  "appid" "10"\n  "name" "Counter-Strike"\n  "x" { "y" "1" }\n}')
        self.assertEqual(data["AppState"]["name"], "Counter-Strike")
        self.assertEqual(data["AppState"]["x"], {"y": "1"})

    def test_decky_version_parsing(self):
        self.assertEqual(main._parse_decky_version("v3.3.1"), (3, 3, 1))
        self.assertEqual(main._parse_decky_version("3.4.0-pre1"), (3, 4, 0))
        self.assertIsNone(main._parse_decky_version(""))
        self.assertIsNone(main._parse_decky_version("garbage"))
        self.assertTrue(main._is_decky_version_supported("v3.3.1"))
        self.assertFalse(main._is_decky_version_supported("v3.2.10"))
        self.assertTrue(main._is_decky_version_supported("garbage"))

    def test_hltb_query_sanitizing(self):
        vendor = os.path.join(decky_stub.REPO_ROOT, "py_modules", "vendor")
        sys.path.insert(0, vendor)
        try:
            import hltb_service
        except Exception as e:  # vendored deps unusable on this interpreter
            self.skipTest(f"hltb_service not importable: {e}")
        finally:
            sys.path.remove(vendor)
        self.assertEqual(hltb_service._sanitize_query("Game – Edition"), "Game - Edition")
        self.assertEqual(hltb_service._sanitize_query("Game™ (2011)").strip(), "Game")


if __name__ == "__main__":
    unittest.main()
