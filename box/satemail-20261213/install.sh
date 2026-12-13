#!/bin/bash
# Clerk box: satemail-20261213. A satellite parish's remittance check email gets an HTML layout like Kingdom's
# (status panel, every line against the app, weekly entries, sign-off); the plain text stays as the fallback.
#   bash install.sh           install (backs up first; safe to run twice)
#   bash install.sh --check   only check; changes nothing
# Never between 07:25 and 09:05. Nothing is restarted and nothing is sent by installing.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
TAG=satemail-20261213
BK=/workspace/backups/$TAG
FILES="tools/satmonthend.py"
say() { printf '%s\n' "$*"; }
fail() { say ""; say "STOPPED: $*"; exit 1; }

say "== 1/3 Checking"
(cd "$HERE" && sha256sum -c --quiet SHA256SUMS) || fail "the update files did not download completely. Download them again."
python3 -m py_compile "$HERE/patch.py" "$HERE/satcheck_html.py" || fail "the update files are damaged. Download them again."
if [ -e /workspace/tools/satcheck_html.py ] && ! cmp -s "$HERE/satcheck_html.py" /workspace/tools/satcheck_html.py; then
  fail "/workspace/tools/satcheck_html.py already exists and is different. Send this line to Claude."
fi
CLERK_ROOT=/workspace python3 "$HERE/patch.py" --check || fail "nothing was changed. Send the lines above to Claude."
if [ "${1:-}" = "--check" ]; then say ""; say "CHECK OK. Run it again without --check to install."; exit 0; fi

H=$(date +%H%M)
if [ "$H" -ge 0725 ] && [ "$H" -le 0905 ] && [ "${FORCE:-}" != 1 ]; then
  fail "it's between 07:25 and 09:05, when the statement and memo checks run. Try again after 09:05."
fi

say "== 2/3 Backing up to $BK (and *.bak-20261213-satemail next to the file)"
mkdir -p "$BK"
for f in $FILES; do
  if [ ! -e "$BK/$f" ]; then mkdir -p "$BK/$(dirname "$f")"; cp -p "/workspace/$f" "$BK/$f"; fi
  [ -e "/workspace/$f.bak-20261213-satemail" ] || cp -p "/workspace/$f" "/workspace/$f.bak-20261213-satemail"
done
cp "$HERE/undo.sh" "$BK/undo.sh"

say "== 3/3 Installing"
cp -p "$HERE/satcheck_html.py" /workspace/tools/satcheck_html.py
CLERK_ROOT=/workspace python3 "$HERE/patch.py" || { bash "$BK/undo.sh" --quiet; fail "patching failed, everything was put back."; }
python3 -m py_compile /workspace/tools/satmonthend.py /workspace/tools/satcheck_html.py || { bash "$BK/undo.sh" --quiet; fail "the patched files did not compile, everything was put back."; }
say ""
say "DONE. The next satellite check email (a month-end run or a Refresh) has the new layout."
say "Backup: $BK   To undo: bash $BK/undo.sh"
