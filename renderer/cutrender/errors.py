"""Stand-ins for the two orb classes the vendored renderer imports.

Upstream, `OrbError` lives in `orb/lang.py` (the Orb language's error type) and `Cancelled` in
`orb/cut/api.py` (with the cloud client); both are copied here with the same constructors so the
vendored modules only change their import lines (see VENDORED.md).
"""
from __future__ import annotations


class OrbError(Exception):
    """Every error the renderer reports on purpose (bad documents, missing media, ffmpeg failures)."""

    def __init__(self, msg, pos=None):
        self.msg, self.pos = msg, pos
        super().__init__(f"{pos}: {msg}" if pos else msg)


class Cancelled(OrbError):
    """The caller's cancel won (a render's `cancel` Event was set)."""

    def __init__(self, what="cancelled", *, uncertain=False, **extra):
        super().__init__(what)
        self.uncertain = bool(uncertain)
        self.extra = extra
