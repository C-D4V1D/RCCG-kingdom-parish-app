#!/bin/bash
# Clerk box: afterchange-20261213. A Sunday corrected in the app (Correct amounts) refreshes the month's remittance
# check when it is already waiting, and clerkrefresh.py is the command to end any change made outside the app.
#   bash install.sh           install (backs up first; safe to run twice)
#   bash install.sh --check   only check; changes nothing
# Never between 07:25 and 09:05. Nothing is restarted and nothing is sent by installing.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
TAG=afterchange-20261213
BK=/workspace/backups/$TAG
FILES="tools/monthend.py"
say() { printf '%s\n' "$*"; }
fail() { say ""; say "STOPPED: $*"; exit 1; }

say "== 1/3 Checking"
(cd "$HERE" && sha256sum -c --quiet SHA256SUMS) || fail "the update files did not download completely. Download them again."
python3 -m py_compile "$HERE/patch.py" "$HERE/clerkrefresh.py" || fail "the update files are damaged. Download them again."
if [ -e /workspace/tools/clerkrefresh.py ] && ! cmp -s "$HERE/clerkrefresh.py" /workspace/tools/clerkrefresh.py; then
  fail "/workspace/tools/clerkrefresh.py already exists and is different. Send this line to Claude."
fi
CLERK_ROOT=/workspace python3 "$HERE/patch.py" --check || fail "nothing was changed. Send the lines above to Claude."
if [ "${1:-}" = "--check" ]; then say ""; say "CHECK OK. Run it again without --check to install."; exit 0; fi

H=$(date +%H%M)
if [ "$H" -ge 0725 ] && [ "$H" -le 0905 ] && [ "${FORCE:-}" != 1 ]; then
  fail "it's between 07:25 and 09:05, when the statement and memo checks run. Try again after 09:05."
fi

say "== 2/3 Backing up to $BK (and *.bak-20261213-afterchange next to the file)"
mkdir -p "$BK"
for f in $FILES; do
  if [ ! -e "$BK/$f" ]; then mkdir -p "$BK/$(dirname "$f")"; cp -p "/workspace/$f" "$BK/$f"; fi
  [ -e "/workspace/$f.bak-20261213-afterchange" ] || cp -p "/workspace/$f" "/workspace/$f.bak-20261213-afterchange"
done
cp "$HERE/undo.sh" "$BK/undo.sh"

say "== 3/3 Installing"
cp -p "$HERE/clerkrefresh.py" /workspace/tools/clerkrefresh.py
CLERK_ROOT=/workspace python3 "$HERE/patch.py" || { bash "$BK/undo.sh" --quiet; fail "patching failed, everything was put back."; }
python3 -m py_compile /workspace/tools/monthend.py /workspace/tools/clerkrefresh.py || { bash "$BK/undo.sh" --quiet; fail "the patched files did not compile, everything was put back."; }
say ""
say "DONE. A Sunday corrected in the app now refreshes a waiting remittance check."
say "After any change made outside the app: python3 /workspace/tools/clerkrefresh.py --parish kingdom|<code> --month YYYY-MM --by NAME --reason TEXT"
say "Backup: $BK   To undo: bash $BK/undo.sh"
