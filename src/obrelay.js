'use strict';
/**
 * Orderbook relay: Polymarket's own market stream, re-served in the frame
 * format of PolyNode's orderbook stream, so a client of `ob.polynode.dev`
 * can point at this relay by changing its URL.
 *
 * What a client sends:    {action:'unsubscribe'}, {action:'subscribe', markets:[tokenId…]}
 * What a client reads:    {type:'book_snapshot', asset_id, bids:[{price,size}], asks:[…]}
 *                         {type:'snapshot_batch', snapshots:[book_snapshot…]}
 *                         {type:'batch', updates:[{type:'price_change', slug, assets:[{asset_id, best_bid, best_ask}]}]}
 * Upstream (measured 2026-12-04, wss://ws-subscriptions-clob.polymarket.com/ws/market):
 *   subscribe {assets_ids:[…], type:'market'}; add/remove {assets_ids:[…], operation:'subscribe'|'unsubscribe'};
 *   text "PING" every 10 s -> "PONG"; events `book` (full levels) and
 *   `price_change` (price_changes[] each with asset_id, best_bid, best_ask).
 *
 * ☠️ Nothing is invented here: best bid / ask are forwarded exactly as
 * Polymarket sent them. The consumer decides what is a usable mark (never 0,
 * never an ask-only quote) - that rule stays in one place.
 *
 * env: OB_PORT (18901), OB_UPSTREAM
 */
const { createServer } = require('./wsserver');
const { connect } = require('./wsclient');

const PORT = Number(process.env.OB_PORT || 18901);
const UPSTREAM = process.env.OB_UPSTREAM || 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const log = (...a) => console.log(new Date().toISOString(), ...a);
const st = { started: Date.now(), upstreamConnects: 0, upstreamMsgs: 0, books: 0, priceChanges: 0, framesSent: 0, lastUpstreamAt: 0, lastPongAt: 0, badJson: 0 };

const clients = new Set();                    // { conn, assets:Set }
const books = new Map();                      // asset_id -> { bids:[{price,size}], asks:[…], at }
let up = null, upAssets = new Set(), backoff = 1000, pingTimer = null, watchTimer = null;

const wanted = () => { const s = new Set(); for (const c of clients) for (const a of c.assets) s.add(a); return s; };
const sendTo = (c, obj) => { if (c.conn.open) { c.conn.send(JSON.stringify(obj)); st.framesSent++; } };
const snapshot = (asset) => { const b = books.get(asset); return b ? { type: 'book_snapshot', asset_id: asset, bids: b.bids, asks: b.asks } : null; };

// ── upstream ───────────────────────────────────────────────────────────────
function syncUpstream() {
  const want = wanted();
  if (!want.size) { if (up) { log('no subscriptions - closing upstream'); up.close(); } return; }
  if (!up) return openUpstream();
  if (!up.open) return;                        // onOpen subscribes to everything wanted
  const add = [...want].filter((a) => !upAssets.has(a)), del = [...upAssets].filter((a) => !want.has(a));
  if (add.length) up.send(JSON.stringify({ assets_ids: add, operation: 'subscribe' }));
  if (del.length) { up.send(JSON.stringify({ assets_ids: del, operation: 'unsubscribe' })); for (const a of del) books.delete(a); }
  if (add.length || del.length) log('upstream assets', want.size, `(+${add.length} -${del.length})`);
  upAssets = want;
}

function openUpstream() {
  st.upstreamConnects++;
  const mine = up = connect(UPSTREAM, {
    onOpen: () => {
      backoff = 1000; upAssets = wanted(); st.lastUpstreamAt = st.lastPongAt = Date.now();
      mine.send(JSON.stringify({ assets_ids: [...upAssets], type: 'market' }));
      log('upstream open, assets', upAssets.size);
      pingTimer = setInterval(() => mine.send('PING'), 10000);
      // Polymarket answers every PING; 35 s without one means the socket is dead even if TCP is not.
      watchTimer = setInterval(() => { if (Date.now() - st.lastPongAt > 35000) { log('upstream silent 35s - reconnecting'); mine.close(); } }, 5000);
    },
    onMessage: (text) => {
      st.lastUpstreamAt = Date.now();
      if (text === 'PONG') { st.lastPongAt = Date.now(); return; }
      let m; try { m = JSON.parse(text); } catch { st.badJson++; return; }
      st.upstreamMsgs++;
      for (const e of Array.isArray(m) ? m : [m]) onEvent(e);
    },
    onClose: (why) => {
      clearInterval(pingTimer); clearInterval(watchTimer);
      if (up === mine) up = null;
      upAssets = new Set();
      if (!wanted().size) return;
      log('upstream closed:', why, '- retry in', backoff, 'ms');
      setTimeout(() => { if (!up && wanted().size) openUpstream(); }, backoff);
      backoff = Math.min(backoff * 2, 30000);
    },
  });
}

function onEvent(e) {
  if (!e || typeof e !== 'object') return;
  if (e.event_type === 'book' && e.asset_id && Array.isArray(e.bids) && Array.isArray(e.asks)) {
    st.books++;
    books.set(e.asset_id, { bids: e.bids, asks: e.asks, at: Date.now() });
    const frame = snapshot(e.asset_id);
    for (const c of clients) if (c.assets.has(e.asset_id)) sendTo(c, frame);
    return;
  }
  if (e.event_type === 'price_change' && Array.isArray(e.price_changes)) {
    st.priceChanges++;
    const per = new Map();                      // client -> assets[]
    for (const p of e.price_changes) {
      if (!p || !p.asset_id) continue;
      const b = books.get(p.asset_id);
      if (b && p.price !== undefined && p.size !== undefined && (p.side === 'BUY' || p.side === 'SELL')) {
        // keep the stored levels current, so a late subscriber's snapshot is not stale
        const side = p.side === 'BUY' ? 'bids' : 'asks';
        const rest = b[side].filter((l) => l.price !== p.price);
        if (Number(p.size) > 0) rest.push({ price: p.price, size: p.size });
        b[side] = rest; b.at = Date.now();
      }
      const a = { asset_id: p.asset_id };
      if (p.best_bid !== undefined) a.best_bid = p.best_bid;
      if (p.best_ask !== undefined) a.best_ask = p.best_ask;
      if (a.best_bid === undefined && a.best_ask === undefined) continue;   // nothing a consumer can use
      for (const c of clients) if (c.assets.has(p.asset_id)) { if (!per.has(c)) per.set(c, []); per.get(c).push(a); }
    }
    for (const [c, assets] of per) sendTo(c, { type: 'batch', updates: [{ type: 'price_change', slug: '', assets }] });
  }
}

// ── clients ────────────────────────────────────────────────────────────────
const server = createServer({
  port: PORT,
  onHttp: (req, res) => {
    if (req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...st, uptime_s: Math.round((Date.now() - st.started) / 1000), upstreamOpen: !!(up && up.open), upstreamAssets: upAssets.size, books: books.size, booksSeen: st.books, clients: [...clients].map((c) => c.assets.size) }));
    }
    res.writeHead(404); res.end();
  },
});
server.on('wsconnection', (conn) => {
  const c = { conn, assets: new Set() };
  clients.add(c); log('client connected', clients.size);
  conn.on('close', () => { clients.delete(c); log('client closed', clients.size); syncUpstream(); });
  conn.on('message', (text) => {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.action === 'ping') return void conn.send('{"type":"pong"}');
    if (m.action === 'unsubscribe') { c.assets = new Set(); conn.send('{"type":"unsubscribed"}'); return syncUpstream(); }
    if (m.action === 'subscribe' && Array.isArray(m.markets)) {
      for (const a of m.markets) c.assets.add(String(a));
      conn.send(JSON.stringify({ type: 'subscribed', markets: c.assets.size }));
      const snaps = [...c.assets].map(snapshot).filter(Boolean);
      if (snaps.length) sendTo(c, { type: 'snapshot_batch', snapshots: snaps });
      syncUpstream();
    }
  });
});
log('orderbook relay on ws://127.0.0.1:' + PORT, '->', UPSTREAM);
setInterval(() => log('STATS', JSON.stringify({ clients: clients.size, assets: upAssets.size, books: books.size, upMsgs: st.upstreamMsgs, sent: st.framesSent, upstreamOpen: !!(up && up.open) })), 60000).unref();
