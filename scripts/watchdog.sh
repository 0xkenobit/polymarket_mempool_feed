#!/bin/bash
# Cron watchdog: starts the feed and the relay when they are not running
# (after a reboot or a crash). It never restarts a running process.
#   * * * * * bash /path/to/polymarket_mempool_feed/scripts/watchdog.sh
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT" || exit 1
mkdir -p run; exec 9> run/.watchdog.lock; flock -n 9 || exit 0
PATH=/usr/local/bin:/usr/bin:/bin:$PATH
if ! pgrep -f '[s]rc/feed.js' > /dev/null; then
  echo "$(date -u +%FT%TZ) feed not running - starting" >> run/watchdog.log
  bash scripts/feedctl.sh restart > /dev/null 2>&1
fi
if ! pgrep -f '[s]rc/obrelay.js' > /dev/null; then
  echo "$(date -u +%FT%TZ) relay not running - starting" >> run/watchdog.log
  bash scripts/obctl.sh start > /dev/null 2>&1
fi
