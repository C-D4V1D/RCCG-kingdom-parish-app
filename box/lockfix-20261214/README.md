# lockfix-20261214

Install after `afterchange-20261213`, which put `tools/clerkrefresh.py` on the box.

`clerkrefresh.py` (the refresh that ends any change made outside the app) used to read the month's run and then wait
for the month-end lock. If Generate RRR took the lock first and closed the month, the refresh still went ahead on what
it had read and could send another check after an RRR existed. With this change the Kingdom and satellite refreshes
read the run again once they hold the lock, and stop, sending nothing, if the month is no longer waiting for a reply.
Dry runs still read without the lock.

    bash install.sh --check   # changes nothing
    bash install.sh           # backs up to /workspace/backups/lockfix-20261214 first; safe to run twice
    bash /workspace/backups/lockfix-20261214/undo.sh   # puts the file back

Not between 07:25 and 09:05. Installing restarts nothing and sends nothing.
