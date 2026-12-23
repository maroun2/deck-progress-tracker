"""Stand-in for Decky Loader's `decky` module so the backend imports and runs
without a Steam Deck. Importing this module installs the stub in sys.modules
and puts py_modules/ on sys.path (as Decky Loader does)."""

import logging
import sys
import tempfile
import types
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

# Empty plugin dir: main.py finds no py_modules/vendor there, so the
# third-party deps are not loaded and the HLTB stand-in class is used.
_plugin_dir = tempfile.mkdtemp(prefix="dpt-plugin-")


class RecordingHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records = []

    def emit(self, record):
        self.records.append(record)

    def messages(self, level=None):
        return [r.getMessage() for r in self.records if level is None or r.levelno >= level]


log_handler = RecordingHandler()
_logger = logging.getLogger("decky-stub")
_logger.setLevel(logging.DEBUG)
_logger.propagate = False
_logger.addHandler(log_handler)

_decky = types.ModuleType("decky")
_decky.DECKY_PLUGIN_DIR = _plugin_dir
_decky.logger = _logger
sys.modules["decky"] = _decky

for _p in (str(REPO_ROOT / "py_modules"), str(REPO_ROOT)):
    if _p not in sys.path:
        sys.path.insert(0, _p)
