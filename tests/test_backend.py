import asyncio
import logging
import os
import sys
import tempfile
import time
import unittest
import urllib.error
from unittest import mock

from tests import decky_stub

import main  # noqa: E402  (needs the decky stub installed first)
import steam_data  # noqa: E402
from database import Database  # noqa: E402


def make_plugin(db=None):
    plugin = main.Plugin()
    plugin.db = db or mock.Mock()
    plugin.sync_in_progress = False
    plugin.sync_current = 0
    plugin.sync_total = 0
    plugin._library_sync_running = False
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


class LibrarySyncGuardTests(unittest.IsolatedAsyncioTestCase):
    def _payload(self, n=2):
        return {
            "game_data": {str(i): {"playtime_minutes": 10} for i in range(1, n + 1)},
            "achievement_data": {},
            "game_names": {},
        }

    async def test_second_sync_rejected_while_first_runs(self):
        plugin = make_plugin()
        plugin.db.get_hltb_cache = mock.AsyncMock(return_value={"main_story": 1})
        gate = asyncio.Event()
        started = asyncio.Event()

        async def slow_sync(self, appid, *args, **kwargs):
            started.set()
            await gate.wait()
            return {}

        with mock.patch.object(main.Plugin, "sync_game_with_playtime", slow_sync):
            first = asyncio.create_task(main.Plugin.sync_library_with_playtime(plugin, self._payload()))
            await started.wait()
            self.assertTrue(plugin.sync_in_progress)

            second = await asyncio.wait_for(
                main.Plugin.sync_library_with_playtime(plugin, self._payload()), timeout=2)
            self.assertEqual(second, {"success": False, "error": "Sync already in progress"})
            # The rejected call must not reset the running sync's progress.
            self.assertTrue(plugin.sync_in_progress)
            self.assertEqual(plugin.sync_total, 2)

            gate.set()
            result = await first

        self.assertTrue(result["success"])
        self.assertEqual(result["synced"], 2)
        self.assertFalse(plugin.sync_in_progress)
        self.assertFalse(plugin._library_sync_running)

        # A new sync is accepted again afterwards.
        with mock.patch.object(main.Plugin, "sync_game_with_playtime", mock.AsyncMock(return_value={})):
            again = await main.Plugin.sync_library_with_playtime(plugin, self._payload(1))
        self.assertTrue(again["success"])

    async def test_per_game_failure_clears_flags(self):
        plugin = make_plugin()
        plugin.db.get_hltb_cache = mock.AsyncMock(return_value=None)
        with mock.patch.object(main.Plugin, "sync_game_with_playtime",
                               mock.AsyncMock(side_effect=RuntimeError("boom"))):
            result = await main.Plugin.sync_library_with_playtime(plugin, self._payload())
        self.assertTrue(result["success"])
        self.assertEqual(result["errors"], 2)
        self.assertFalse(plugin.sync_in_progress)
        self.assertFalse(plugin._library_sync_running)
        self.assertEqual((plugin.sync_current, plugin.sync_total), (0, 0))

    async def test_unexpected_error_clears_flags(self):
        plugin = make_plugin()
        payload = self._payload()
        payload["game_names"] = ["not", "a", "dict"]  # .get() raises outside the per-game try
        result = await main.Plugin.sync_library_with_playtime(plugin, payload)
        self.assertFalse(result["success"])
        self.assertFalse(plugin.sync_in_progress)
        self.assertFalse(plugin._library_sync_running)
        self.assertEqual((plugin.sync_current, plugin.sync_total), (0, 0))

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


class DatabaseTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Database(os.path.join(self.tmp.name, "game_tracker.db"))
        await self.db.init_database()

    async def asyncTearDown(self):
        await self.db.close()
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
