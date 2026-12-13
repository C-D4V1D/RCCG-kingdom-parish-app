#!/bin/bash
# Undo csrtier-20261213: put back rccg-remit/compute-remit.js.
BK=/workspace/backups/csrtier-20261213
for f in rccg-remit/compute-remit.js; do
  [ -e "$BK/$f" ] && cp -p "$BK/$f" "/workspace/$f"
done
[ "${1:-}" != "--quiet" ] && echo "Put back from $BK."
exit 0
