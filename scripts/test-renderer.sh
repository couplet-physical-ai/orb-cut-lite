#!/bin/sh
# The renderer's unit tests (renderer/tests, stdlib unittest; python >= 3.11, Pillow optional).
#
#   npm run test:renderer                      python: $PYTHON, else python3
#   PYTHON=/opt/homebrew/bin/python3.14 npm run test:renderer
#
# The interpreter comes in as $1 (package.json passes "${PYTHON:-python3}"). When it is missing or
# older than 3.11, python3.14 .. python3.11 on PATH are tried. When none fits:
#   - in CI (CI set and not "false"/"0") the run FAILS: the platform image has python3 3.11, so a
#     missing one is a broken image, not something to skip;
#   - locally it prints a clear SKIPPED line and exits 0 (a Mac's /usr/bin/python3 is 3.9).
set -u
want="${1:-${PYTHON:-python3}}"

fits() {
  command -v "$1" >/dev/null 2>&1 && [ "$("$1" -c 'import sys; print(int(sys.version_info >= (3, 11)))' 2>/dev/null)" = "1" ]
}
version() {
  "$1" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null || echo "not found"
}

py=""
if fits "$want"; then
  py="$want"
else
  for cand in python3.14 python3.13 python3.12 python3.11; do
    if fits "$cand"; then
      py="$cand"
      break
    fi
  done
fi

if [ -z "$py" ]; then
  msg="the renderer needs python >= 3.11, and $want is $(version "$want") (no python3.11+ on PATH either)"
  case "${CI:-}" in
    "" | false | 0)
      echo "test:renderer: SKIPPED: $msg. Run: PYTHON=/path/to/python3.11+ npm run test:renderer" >&2
      exit 0
      ;;
    *)
      echo "test:renderer: FAILED: $msg (CI=$CI). Install python3 >= 3.11 or set PYTHON." >&2
      exit 1
      ;;
  esac
fi

[ "$py" = "$want" ] || echo "test:renderer: $want is $(version "$want"); using $py ($(version "$py"))" >&2
echo "test:renderer: $py $(version "$py")" >&2
cd "$(dirname "$0")/.." || exit 1
exec "$py" -B -m unittest discover -s renderer/tests -t renderer
