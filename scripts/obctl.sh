#!/bin/bash
# usage: scripts/obctl.sh start|stop|restart|status   (orderbook relay)
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT" || exit 1
mkdir -p run
stop() { pkill -TERM -f '[s]rc/obrelay.js'; sleep 1; }
start() { (OB_PORT="${OB_PORT:-18901}" setsid nohup nice -n 5 node src/obrelay.js >> run/obrelay.log 2>&1 &); sleep 1; }
case "$1" in stop) stop;; start) start;; restart) stop; start;; status) ;; *) echo "usage: $0 start|stop|restart|status"; exit 1;; esac
ps -eo pid,etime,rss,args | grep '[s]rc/obrelay.js' | cut -c1-90
curl -s -m 3 "localhost:${OB_PORT:-18901}/stats" || echo "relay not answering"; echo
