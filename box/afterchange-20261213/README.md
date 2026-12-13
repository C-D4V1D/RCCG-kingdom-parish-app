# afterchange-20261213

**What it does.** Two things, so a check email never keeps figures that were changed after it went out.

1. The app's new **Correct amounts** screen (a saved Kingdom Sunday, IT administrator, PIN) sends a `sunday_corrected`
   signal. `monthend.py` passes it to `clerkrefresh.py`, which runs the same Refresh as the 🔄 button when that month's
   check has gone out and is waiting for Generate RRR. Before the check goes out it does nothing (the cut-off run reads
   the corrected figures). Once an RRR exists it changes nothing and tells David on Telegram.
2. **The rule for every other change.** Anything changed outside the app's normal screens (a direct database edit, a
   portal refile by hand, a script) skips the Clerk's signal. End it with:

   ```
   python3 /workspace/tools/clerkrefresh.py --parish kingdom --month 2026-12 --by "David" --reason "what changed"
   python3 /workspace/tools/clerkrefresh.py --parish 659840  --month 2026-12 --by "David" --reason "what changed"
   ```

   Add `--dry-run` to see what it would do. It refreshes only a check that is waiting, and sends what a Refresh press
   sends, to the same people.

**Install.** `bash install.sh --check`, then `bash install.sh` (not between 07:25 and 09:05). Install this before the
app update with the Correct amounts screen goes live, or the first correction shows as an unknown signal.

**Undo.** `bash /workspace/backups/afterchange-20261213/undo.sh`
