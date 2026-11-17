"""cutrender: the Orb Cut renderer (orb/cut @ e9a73570b4c3), vendored for Orb Cut Lite.

`python3 -m cutrender --help` is the CLI (README.md); VENDORED.md lists every change from upstream.
"""
from .errors import Cancelled, OrbError

UPSTREAM = "Exowatt-ExoDyne/orb@e9a73570b4c390e210fb3f7c3916e4404b66f353"

__all__ = ["Cancelled", "OrbError", "UPSTREAM"]
