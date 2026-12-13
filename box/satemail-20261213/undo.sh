#!/bin/bash
# Undo satemail-20261213: put back tools/satmonthend.py and remove tools/satcheck_html.py.
BK=/workspace/backups/satemail-20261213
for f in tools/satmonthend.py; do
  [ -e "$BK/$f" ] && cp -p "$BK/$f" "/workspace/$f"
done
rm -f /workspace/tools/satcheck_html.py
[ "${1:-}" != "--quiet" ] && echo "Put back from $BK."
exit 0
