# satemail-20261213

**What it does.** The remittance check email for a satellite parish (Sanctuary of Favour, Good Shepherd, God Is Able)
was the Telegram message with its formatting stripped: one block of plain text, ending "...(the buttons are there,
not in this email). Church Clerk" on the same line. Now it is laid out like Kingdom's check email:

- a header with the parish, month and period;
- a green or red panel with the amount to remit, whether the app and the portal agree, and the next step;
- every portal line against the app, with any difference marked in red;
- the weekly entries, attendance and notes;
- "God bless, Church Clerk" on its own lines.

The plain text stays in the same email for mail apps that do not show HTML. Telegram, the buttons, who gets it and
when are unchanged. The Generate RRR button stays in the Church Clerk bot on Telegram, because satellite emails have no
signed links. If the HTML cannot be built, the plain text still goes, as before.

**Install.** `bash install.sh --check`, then `bash install.sh` (not between 07:25 and 09:05). Nothing is sent by
installing; the next check email (a month-end run or a Refresh) uses it.

**Undo.** `bash /workspace/backups/satemail-20261213/undo.sh`
