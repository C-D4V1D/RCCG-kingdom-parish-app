#!/bin/bash
# Clerk box: csrtier-20261213. The box's app check (compute-remit.js) passes the month's total input to the app, so
# CSR Support follows the RCCG portal's small-month rate (₦200 when the month's total input is ₦10,000 or less).
#   bash install.sh           install (backs up first; safe to run twice)
#   bash install.sh --check   only check; changes nothing
# Never between 07:25 and 09:05. Nothing is restarted and nothing is sent: the next month-end run or Refresh uses it.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
TAG=csrtier-20261213
BK=/workspace/backups/$TAG
FILES="rccg-remit/compute-remit.js"
say() { printf '%s\n' "$*"; }
fail() { say ""; say "STOPPED: $*"; exit 1; }

say "== 1/3 Checking"
(cd "$HERE" && sha256sum -c --quiet SHA256SUMS) || fail "the update files did not download completely. Download them again."
python3 -m py_compile "$HERE/patch.py" || fail "the update files are damaged. Download them again."
command -v node >/dev/null || fail "node is not installed on this box."
CLERK_ROOT=/workspace python3 "$HERE/patch.py" --check || fail "nothing was changed. Send the lines above to Claude."
if [ "${1:-}" = "--check" ]; then say ""; say "CHECK OK. Run it again without --check to install."; exit 0; fi

H=$(date +%H%M)
if [ "$H" -ge 0725 ] && [ "$H" -le 0905 ] && [ "${FORCE:-}" != 1 ]; then
  fail "it's between 07:25 and 09:05, when the statement and memo checks run. Try again after 09:05."
fi

say "== 2/3 Backing up to $BK (and *.bak-20261213-csrtier next to the file)"
mkdir -p "$BK"
for f in $FILES; do
  if [ ! -e "$BK/$f" ]; then mkdir -p "$BK/$(dirname "$f")"; cp -p "/workspace/$f" "$BK/$f"; fi
  [ -e "/workspace/$f.bak-20261213-csrtier" ] || cp -p "/workspace/$f" "/workspace/$f.bak-20261213-csrtier"
done
cp "$HERE/undo.sh" "$BK/undo.sh"

say "== 3/3 Installing"
CLERK_ROOT=/workspace python3 "$HERE/patch.py" || { bash "$BK/undo.sh" --quiet; fail "patching failed, everything was put back."; }
for f in $FILES; do
  node --check "/workspace/$f" || { bash "$BK/undo.sh" --quiet; fail "$f did not pass node --check, everything was put back."; }
done
say ""
say "DONE. The next month-end run or Refresh shows CSR Support at the portal's rate for a month of ₦10,000 or less."
say "Backup: $BK   To undo: bash $BK/undo.sh"
