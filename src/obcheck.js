'use strict';
/**
 * Checks the orderbook relay the way a consumer does: subscribes, tracks best bid / ask per token from the frames, and
 * compares against Polymarket's REST book for the same token.
 *
 * usage: node obcheck.js <tokens.txt> <seconds> [port]
 */
const { connect } = require('./wsclient');
const https = require('https'), fs = require('fs');
const tokens = fs.readFileSync(process.argv[2], 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
const secs = Number(process.argv[3] || 120), port = Number(process.argv[4] || 18901);
const best = (levels, side) => { let b = null; for (const l of levels || []) { if (Number(l.size) <= 0) continue; const p = Number(l.price); if (!(p > 0 && p < 1)) continue; if (b === null || (side === 'bid' ? p > b : p < b)) b = p; } return b; };
const ok = (x) => (Number.isFinite(x) && x > 0 && x < 1 ? x : null);
const live = new Map(); const n = { snapshot: 0, update: 0, other: 0 };
const c = connect(`ws://127.0.0.1:${port}/ws?key=check`, {
  onOpen: () => { c.send(JSON.stringify({ action: 'unsubscribe' })); c.send(JSON.stringify({ action: 'subscribe', markets: tokens })); },
  onMessage: (t) => {
    const m = JSON.parse(t);
    const snap = (s) => { n.snapshot++; live.set(s.asset_id, { bid: best(s.bids, 'bid'), ask: best(s.asks, 'ask'), at: Date.now() }); };
    if (m.type === 'book_snapshot') snap(m);
    else if (m.type === 'snapshot_batch') m.snapshots.forEach(snap);
    else if (m.type === 'batch') for (const u of m.updates) for (const a of u.assets) { n.update++; live.set(a.asset_id, { bid: a.best_bid !== undefined ? ok(Number(a.best_bid)) : null, ask: a.best_ask !== undefined ? ok(Number(a.best_ask)) : null, at: Date.now() }); }
    else n.other++;
  },
  onClose: (why) => console.log('relay closed:', why),
});
const rest = (token) => new Promise((resolve) => {
  https.get({ host: 'clob.polymarket.com', path: '/book?token_id=' + token, timeout: 4000 }, (r) => { let b = ''; r.on('data', (x) => b += x); r.on('end', () => { try { const j = JSON.parse(b); resolve(r.statusCode === 200 && Array.isArray(j.bids) ? { bid: best(j.bids, 'bid'), ask: best(j.asks, 'ask') } : null); } catch { resolve(null); } }); }).on('error', () => resolve(null)).on('timeout', function () { this.destroy(); });
});
const res = { checked: 0, same: 0, differ: 0, restFailed: 0, noLive: 0 }; const ex = [];
let i = 0;
const tick = async () => {
  const token = tokens[i++ % tokens.length];
  const before = live.get(token);
  const r = await rest(token);
  const after = live.get(token);
  if (!r) { res.restFailed++; return; }
  if (!after) { res.noLive++; return; }
  res.checked++;
  // a book that moved while we were asking is not a mismatch: accept a match with either reading
  const eq = (a) => a && a.bid === r.bid && a.ask === r.ask;
  if (eq(after) || eq(before)) res.same++; else { res.differ++; if (ex.length < 8) ex.push(`${token.slice(0, 10)} relay ${after.bid}/${after.ask} (${Date.now() - after.at} ms old) rest ${r.bid}/${r.ask}`); }
};
setTimeout(() => { const t = setInterval(tick, 400); setTimeout(() => { clearInterval(t); console.log('tokens', tokens.length, 'with a live book', live.size, 'frames', n, '\nvs REST', res); ex.forEach((e) => console.log('  ', e)); process.exit(0); }, (secs - 5) * 1000); }, 5000);
