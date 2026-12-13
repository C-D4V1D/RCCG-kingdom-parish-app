#!/bin/bash
# Undo afterchange-20261213: put back tools/monthend.py and remove tools/clerkrefresh.py.
BK=/workspace/backups/afterchange-20261213
for f in tools/monthend.py; do
  [ -e "$BK/$f" ] && cp -p "$BK/$f" "/workspace/$f"
done
rm -f /workspace/tools/clerkrefresh.py
[ "${1:-}" != "--quiet" ] && echo "Put back from $BK."
exit 0
