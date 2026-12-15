#!/bin/bash
# usage: scripts/feedctl.sh start|stop|restart|status
# Starts the trade feed (which starts its own listeners) in the background.
# Settings come from the environment; see README "Settings".
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT" || exit 1
mkdir -p run
stop() { pkill -TERM -f '[s]rc/feed.js'; sleep 2; pkill -f '[s]ensor-id feed[0-9]'; sleep 1; }
start() {
  (FEED_DIR="$ROOT/run" FEED_SENSORS="${FEED_SENSORS:-3}" FEED_PORT="${FEED_PORT:-18900}" POLYCLI="${POLYCLI:-$ROOT/bin/polycli}" \
     setsid nohup nice -n 5 node src/feed.js >> run/feed.log 2>&1 &)
  sleep 3
}
status() {
  ps -eo pid,etime,rss,args | grep -E '[s]rc/feed.js|[s]ensor-id feed' | cut -c1-90
  curl -s -m 3 "localhost:${FEED_PORT:-18900}/stats" | head -c 600 || echo "feed not answering"; echo
}
case "$1" in stop) stop;; start) start;; restart) stop; start;; status) ;; *) echo "usage: $0 start|stop|restart|status"; exit 1;; esac
status
