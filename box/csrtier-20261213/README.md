# csrtier-20261213

The RCCG portal charges CSR Support ₦200 in a month whose total input is ₦10,000 or less (₦1,000 for a parish above
that). The parish app now models that in `getQuotaLinesForPeriod(..., { totalInput })`. This patch makes the box's app
check (`rccg-remit/compute-remit.js`, also copied for every satellite parish at each run) pass the month's total input,
so a small month no longer shows a false CSR Support mismatch in the check email.

Install: `bash install.sh --check`, then `bash install.sh`. Undo: `bash /workspace/backups/csrtier-20261213/undo.sh`.
Nothing is restarted or sent.
