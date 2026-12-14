#!/bin/bash
# Undo lockfix-20261214: put back tools/clerkrefresh.py as afterchange-20261213 left it.
BK=/workspace/backups/lockfix-20261214
for f in tools/clerkrefresh.py; do
  [ -e "$BK/$f" ] && cp -p "$BK/$f" "/workspace/$f"
done
[ "${1:-}" != "--quiet" ] && echo "Put back from $BK."
exit 0
