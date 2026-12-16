'use strict';
/**
 * Own mempool feed: Polygon p2p sensors -> decoded Polymarket trades -> a local
 * WebSocket that speaks the PolyNode wire protocol, so an existing PolyNode
 * client can point at it by changing its URL.
 *
 * Listens on 127.0.0.1, plus FEED_EXTRA_HOSTS (source-checked, see wsserver.js). Dials out only (the sensors run with --nat none).
 *
 * env: FEED_PORT (18900) · FEED_DIR (cwd) · FEED_SENSORS (1) · FEED_PORT_BASE (30321)
 *      POLYCLI (../polycli) · FEED_META_WAIT_MS (2000)
 */
const fs = require('fs'), path = require('path'), http = require('http'), { spawn } = require('child_process');
const readline = require('readline');
const D = require('./decode');
const { buildFrames, buildPositionFrame, buildDepositFrame, walletsOf } = require('./frames');
const { ChainWatch } = require('./chainwatch');
const { ChainNonces } = require('./nonces');
const { Metadata } = require('./metadata');
const { createServer } = require('./wsserver');

const DIR = process.env.FEED_DIR || process.cwd();
const PORT = Number(process.env.FEED_PORT || 18900);
const NSENS = Number(process.env.FEED_SENSORS || 1);
const BASE = Number(process.env.FEED_PORT_BASE || 30321);
const POLYCLI = process.env.POLYCLI || path.join(DIR, '..', 'polycli');
const META_WAIT = Number(process.env.FEED_META_WAIT_MS || 2000);
const REPLAY_MS = 15 * 60 * 1000;

D.setDomain('0xe111180000d2663c0091e4f400237545b87b996b', 'Polymarket CTF Exchange', '2');
D.setDomain('0xe2222d279d744050d28e00520010520000310f59', 'Polymarket CTF Exchange', '2');
D.setDomain('0xe3333700ca9d93003f00f0f71f8515005f6c00aa', 'Polymarket CTF Exchange', '3');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const meta = new Metadata(path.join(DIR, 'meta.ndjson'));
const st = { started: Date.now(), txLines: 0, exchangeTx: 0, dup: 0, noInput: 0, decoded: 0, notMatch: 0, threw: 0, relevant: 0, framesSent: 0, heldForMeta: 0, metaMissing: 0, staleByChain: 0, verifiedFresh: 0, verifiedByBlock: 0, staleByBlock: 0, verifyRetries: 0, opWarmReads: 0, opWarmFailed: 0, verifyFailed: 0, notOperator: 0, verifyReads: 0, verifyMs: 0, positionFrames: 0, depositFrames: 0, lastTxAt: 0, lastExchangeAt: 0, sensors: {} };

// ── freshness guard ────────────────────────────────────────────────────────
// ☠️ The p2p network re-gossips OLD transactions (measured 2026-12-04: bursts of
// trades mined 14 days earlier, at start-up and about hourly). Reported as
// pending they would make a consumer copy stale trades.
//  Before a frame goes to a subscriber, the sender's CONFIRMED transaction
//  count is read from the chain (`eth_getTransactionCount(from,'latest')`).
//  A pending transaction always has nonce >= that count; below it, the
//  transaction is already mined or replaced and the frame is dropped.
//  Only transactions that involve a subscribed wallet are checked (tens an
//  hour), so this is one chain read per trade we send, asked of every
//  configured endpoint at once and answered by the first that replies.
//  ☠️ The count comes from the chain, never from the stream: a burst of old
//  transactions arrives in rising nonce order and looks exactly like a live
//  sender (that let one 14-day-old trade through on 2026-12-04). Polymarket
//  sends from about two thousand addresses, so per-address tracking of the
//  whole stream is not affordable either (tried: the free endpoint refused
//  most reads).
//  ☠️ A failed read DROPS the frame: a missed trade is a smaller error than a
//  stale one copied by a live trading system.
//  ☠️ One read per trade does not survive a burst (2026-12-08: 714 trades of one
//  wallet from 714 senders in seven seconds; 142 dropped on failed reads, 173
//  because the read returned after the trade was mined). So the count is taken
//  first from nonces.js, which follows the chain's blocks and answers with no
//  read at all; the per-trade read below is the fallback for a sender it does
//  not know or cannot vouch for, and is tried twice.
const https = require('https');
const RPCS = (process.env.FEED_RPC_URLS || 'https://polygon.drpc.org,https://polygon-bor-rpc.publicnode.com').split(',').map((u) => new URL(u.trim()));
const CHAIN_RPC = RPCS[0];
const chainAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 8 });
const NONCE_FAR_AHEAD = 2000, FLOOR_CACHE_MS = 10000;
const floors = new Map();                     // from -> { floor, at }  (short cache for bursts from one sender)
function rpcTo(url, method, params, timeout = 2000) {
  return new Promise((resolve) => {
    // ☠️ Hard deadline. The socket `timeout` only fires on an idle socket BEFORE the response starts; a response
    // that begins and then stalls never ends and never errors on the request. One such read froze the block
    // follower for 17 hours (2026-12-09 15:03 UTC): its promise never settled.
    const dead = setTimeout(() => { rq.destroy(); resolve(null); }, timeout + 500);
    const done = (v) => { clearTimeout(dead); resolve(v); };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const rq = https.request({ host: url.hostname, port: url.port || 443, path: url.pathname + url.search, method: 'POST', agent: chainAgent, timeout, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (r) => {
      let b = ''; r.on('data', (c) => b += c); r.on('error', () => done(null)); r.on('aborted', () => done(null));
      r.on('end', () => { try { const j = JSON.parse(b); done(j.result === undefined ? null : j.result); } catch { done(null); } });
    });
    rq.on('timeout', () => rq.destroy()); rq.on('error', () => done(null)); rq.end(body);
  });
}
const chainRpc = (method, params) => rpcTo(CHAIN_RPC, method, params);
// Keep a TLS connection open to every endpoint: the check runs tens of times an hour, and a cold handshake costs ~100 ms.
setInterval(() => { for (const u of RPCS) rpcTo(u, 'eth_chainId', [], 1500); }, 15000).unref();
/** One read asked of every endpoint at once; the first answer `parse` accepts wins; null when all fail. */
function raceRpc(method, params, parse) {
  return new Promise((resolve) => {
    let left = RPCS.length, done = false;
    for (const u of RPCS) rpcTo(u, method, params, 1500).then((r) => {
      left--;
      if (done) return;
      const v = parse(r);
      if (v !== null) { done = true; resolve(v); } else if (!left) { done = true; resolve(null); }
    });
  });
}
/** A read that failed is asked once more after a short wait; null only when both fail. */
async function twice(read) {
  const v = await read();
  if (v !== null) return v;
  st.verifyRetries++;
  await new Promise((r) => setTimeout(r, RETRY_MS));
  return read();
}
const RETRY_MS = 200;
const parseCount = (r) => (typeof r === 'string' && /^0x[0-9a-f]+$/i.test(r) ? parseInt(r, 16) : null);
/** Confirmed count for `from`. */
const confirmedCount = (from) => twice(() => raceRpc('eth_getTransactionCount', [from, 'latest'], parseCount));
// One endpoint per call, the next one on the following call: for the background readers, which must not double their load by racing.
let rot = 0;
const rotRpc = (method, params, timeout) => rpcTo(RPCS[rot++ % RPCS.length], method, params, timeout);
// ☠️ Anyone can broadcast a transaction that CALLS the exchange with invented
// orders naming a watched wallet. It can never be mined (the exchange accepts
// matches from its operators only), but it is gossiped like a real one, and
// sent on as a pending trade it would make a copy-trading consumer buy whatever the forger
// is selling. Measured 2026-12-04: six never-mined "buys" of one watched
// wallet in one market in two hours, none of them sent by PolyNode.
//  So the sender must be on the exchange's own operator list
//  (`isOperator(address)`, read from the chain). Yes is remembered for an
//  hour; no and "could not read" both drop the frame.
//  ☠️ The yes must already be in memory when a burst arrives, so every address
//  that sends to an exchange in a mined block is checked in the background,
//  a few a second, and checked again before its yes runs out. A transaction
//  being mined is NOT taken as proof: a reverted call is mined too.
const IS_OPERATOR = '0x6d70f7ae';
const OPERATOR_CACHE_MS = Number(process.env.FEED_OPERATOR_CACHE_MS || 3600000);   // how long a yes is believed
const OPERATOR_REFRESH_MS = OPERATOR_CACHE_MS / 3;                                 // re-read in the background from this age on
const OPERATOR_WARM_MS = Number(process.env.FEED_OPERATOR_WARM_MS || 500);         // one background read per this many ms
const OPERATOR_IDLE_MS = 6 * 3600 * 1000;
const operators = new Map();                  // exchange|from -> time of the last yes
const opSeen = new Map();                     // exchange|from -> { exchange, from, seenAt, triedAt }  (senders seen in mined blocks)
const opCall = (exchange, from) => [{ to: exchange, data: IS_OPERATOR + from.slice(2).padStart(64, '0') }, 'latest'];
const parseOp = (r) => (typeof r === 'string' && /^0x[0-9a-f]{64}$/i.test(r) ? /[1-9a-f]/i.test(r.slice(2)) : null);
async function isOperator(exchange, from) {
  const k = exchange + '|' + from, at = operators.get(k);
  if (at && Date.now() - at < OPERATOR_CACHE_MS) return true;
  const yes = await twice(() => raceRpc('eth_call', opCall(exchange, from), parseOp));
  if (yes) operators.set(k, Date.now());
  return yes;                                  // true | false | null (read failed)
}
function noteSender(exchange, from) {
  const k = exchange + '|' + from, e = opSeen.get(k);
  if (e) e.seenAt = Date.now(); else opSeen.set(k, { exchange, from, seenAt: Date.now(), triedAt: 0 });
}
/** One background operator read: a pair never read first, then the oldest yes that is due. */
let warming = false;
async function warmOne() {
  if (warming) return; warming = true;
  try {
    const now = Date.now();
    let pick = null, pickAge = -1;
    for (const [k, e] of opSeen) {
      if (now - e.seenAt > OPERATOR_IDLE_MS) { opSeen.delete(k); continue; }
      if (now - e.triedAt < 30000) continue;                         // asked moments ago (a no, or a failed read): not again yet
      const at = operators.get(k), age = at ? now - at : Infinity;
      if (age < OPERATOR_REFRESH_MS) continue;
      if (age > pickAge) { pick = [k, e]; pickAge = age; if (age === Infinity) break; }
    }
    if (!pick) return;
    const [k, e] = pick; e.triedAt = now; st.opWarmReads++;
    const yes = parseOp(await rotRpc('eth_call', opCall(e.exchange, e.from), 1500));
    if (yes) operators.set(k, Date.now()); else if (yes === null) st.opWarmFailed++;
  } finally { warming = false; }
}
setInterval(warmOne, OPERATOR_WARM_MS).unref();
setInterval(() => { const cut = Date.now() - OPERATOR_CACHE_MS; for (const [k, at] of operators) if (at < cut) operators.delete(k); }, 600000).unref();
const nonces = new ChainNonces({ rpc: (m, p) => rotRpc(m, p, 4000), exchanges: D.EXCHANGES, onSender: noteSender, log, farAhead: NONCE_FAR_AHEAD });
nonces.start();
/** true = safe to send. One round of chain reads per item, shared by every subscriber. */
async function verifyFresh(item) {
  if (!item.verifyP) item.verifyP = (async () => {
    const { from, nonce, to } = item.verify, t0 = Date.now();
    // 1. The count kept from the chain's blocks: no read, so a burst costs nothing.
    const byBlock = nonces.check(from, nonce);
    if (byBlock === 'stale') { st.staleByChain++; st.staleByBlock++; log('STALE_DROP block', item.dec.txHash, `nonce ${nonce} < confirmed ${nonces.senders.get(from).floor}`); return false; }
    // 2. Otherwise one count read for this sender (the short cache covers several trades from one sender).
    let c = floors.get(from);
    const read = byBlock !== 'fresh' && (!c || t0 - c.at > FLOOR_CACHE_MS);
    const [op, n] = await Promise.all([isOperator(to, from), read ? confirmedCount(from) : null]);
    if (op === null) { st.verifyFailed++; log('VERIFY_FAIL_DROP', item.dec.txHash, 'operator read failed'); return false; }
    if (!op) { st.notOperator++; log('NOT_OPERATOR_DROP', item.dec.txHash, 'sender', from, 'exchange', to); return false; }
    if (byBlock === 'fresh') { st.verifiedFresh++; st.verifiedByBlock++; return true; }
    if (read) {
      if (n === null) { st.verifyFailed++; log('VERIFY_FAIL_DROP', item.dec.txHash, 'chain read failed'); return false; }
      c = { floor: Math.max(n, c ? c.floor : 0), at: Date.now() }; floors.set(from, c);
      st.verifyMs += Date.now() - t0; st.verifyReads++;
      if (floors.size > 5000) for (const [k, v] of floors) if (Date.now() - v.at > FLOOR_CACHE_MS) floors.delete(k);
    }
    if (nonce < c.floor) { st.staleByChain++; log('STALE_DROP chain', item.dec.txHash, `nonce ${nonce} < confirmed ${c.floor}`); return false; }
    if (nonce > c.floor + NONCE_FAR_AHEAD) { st.verifyFailed++; log('VERIFY_FAIL_DROP', item.dec.txHash, `nonce ${nonce} far ahead of confirmed ${c.floor}`); return false; }
    st.verifiedFresh++; return true;
  })();
  return item.verifyP;
}

// ── sensors ────────────────────────────────────────────────────────────────
const seen = new Map();                       // hash -> first-seen ms (dedup across sensors)
setInterval(() => { const cut = Date.now() - 30 * 60 * 1000; for (const [h, t] of seen) if (t < cut) seen.delete(h); }, 60000).unref();

function rpc(port, method, params) {
  return new Promise((resolve) => {
    const dead = setTimeout(() => { rq.destroy(); resolve(null); }, 2500);   // hard deadline, as in rpcTo
    const done = (v) => { clearTimeout(dead); resolve(v); };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const rq = http.request({ host: '127.0.0.1', port, method: 'POST', agent: rpcAgent, timeout: 1500, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (r) => {
      let b = ''; r.on('data', (c) => b += c); r.on('error', () => done(null)); r.on('aborted', () => done(null));
      r.on('end', () => { try { done(JSON.parse(b).result || null); } catch { done(null); } });
    });
    rq.on('timeout', () => rq.destroy()); rq.on('error', () => done(null)); rq.end(body);
  });
}
const rpcAgent = new http.Agent({ keepAlive: true });

function startSensor(i) {
  const id = 'feed' + (i + 1), dir = path.join(DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const p2p = BASE + i, rpcPort = BASE + 100 + i, api = BASE + 200 + i;
  const args = ['p2p', 'sensor', 'nodes.json', '--network-id', '137', '--sensor-id', id, '--rpc', 'https://polygon.drpc.org',
    '--discovery-dns', 'enrtree://AKUEZKN7PSKVNR65FZDHECMKOJQSGPARGTPPBI7WS2VUL4EGR6XPC@pos.polygon-peers.io',
    '--bootnodes', 'enode://b8f1cc9c5d4403703fbf377116469667d2b1823c0daf16b7250aa576bacf399e42c3930ccfcb02c5df6879565a2b8931335565f0e8d3f8e72385ecf4a4bf160a@3.36.224.80:30303,enode://8729e0c825f3d9cad382555f3e46dcff21af323e89025a0e6312df541f4a9e73abfa562d64906f5e59c51fe6f0501b3e61b07979606c56329c020ed739910759@54.194.245.5:30303',
    '--nat', 'none', '--port', String(p2p), '--discovery-port', String(p2p), '--rpc-port', String(rpcPort), '--api-port', String(api), '--prom=false',   // metrics server off: one fewer listening socket
    '--max-peers', '500', '--dial-ratio', '1', '--write-blocks=false', '--write-block-events=false', '--write-peers=false',
    '--write-txs=true', '--write-tx-events=false', '--write-first-tx-event', '--pretty-logs=false', '--verbosity', '400', '--database', 'json'];
  const s = st.sensors[id] = { lines: 0, first: 0, restarts: 0 };
  const run = () => {
    const child = spawn('nice', ['-n', '5', POLYCLI, ...args], { cwd: dir, stdio: ['ignore', 'pipe', fs.openSync(path.join(dir, 'sensor.err'), 'a')] });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (line.indexOf('"type":"transaction"') < 0) return;
      s.lines++; st.txLines++; st.lastTxAt = Date.now();
      let d; try { d = JSON.parse(line); } catch { return; }
      onTx(d, rpcPort, s);
    });
    child.on('exit', (code) => { s.restarts++; log('sensor', id, 'exited', code, '- restarting in 3s'); setTimeout(run, 3000); });
    sensorKids.add(child); child.on('exit', () => sensorKids.delete(child));
  };
  run();
}
const sensorKids = new Set();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { for (const c of sensorKids) { c.removeAllListeners('exit'); c.kill('SIGTERM'); } process.exit(0); });

async function onTx(d, rpcPort, s) {
  const to = (d.to || '').toLowerCase();
  if (!D.EXCHANGES[to]) return;
  const hash = (d.hash || '').toLowerCase();
  if (seen.has(hash)) { st.dup++; return; }
  const now = Date.now();
  seen.set(hash, now); s.first++; st.exchangeTx++; st.lastExchangeAt = now;
  const from = (d.from || '').toLowerCase(), nonce = Number(d.nonce);
  if (!from || !Number.isFinite(nonce)) { st.threw++; log('NO_NONCE', hash); return; }
  let tx = await rpc(rpcPort, 'eth_getTransactionByHash', [d.hash]);
  if (!tx || !tx.input) { await new Promise((r) => setTimeout(r, 15)); tx = await rpc(rpcPort, 'eth_getTransactionByHash', [d.hash]); }
  if (!tx || !tx.input) { st.noInput++; seen.delete(hash); return; }   // let another sensor try
  // One transaction can carry several match calls (a batch, decode.js): each is delivered on its own.
  let decs;
  try { decs = D.decodeAll({ to, input: tx.input, hash }); } catch (e) { st.threw++; log('DECODE_FAIL', hash, e.message); return; }
  if (!decs.length) { st.notMatch++; return; }
  st.decoded++;
  for (const dec of decs) {
    const tokens = [...new Set(dec.trades.map((t) => t.order.tokenId.toString()))];
    for (const t of tokens) meta.get(t);                           // paced cache warming for every market that trades
    // The operator check stays on `to`, the contract the sender called (the batch entry point).
    const item = { at: now, dec, wallets: walletsOf(dec), tokens, verify: { from, nonce, to } };
    recent.push(item);
    deliver(item, null);
  }
  while (recent.length && recent[0].at < now - REPLAY_MS) recent.shift();
}

// ── clients ────────────────────────────────────────────────────────────────
const recent = [];
const clients = new Set();
let subSeq = 0;

function interested(c, item) {
  const out = { fills: null, settlements: false };
  for (const sub of c.subs.values()) {
    if (sub.type !== 'fills' && sub.type !== 'settlements') continue;
    let hit = !sub.wallets;
    if (!hit) for (const w of item.wallets) if (sub.wallets.has(w)) { hit = true; break; }
    if (!hit) continue;
    if (sub.type === 'fills') out.fills = !sub.wallets || out.fills === true ? true : (out.fills ? new Set([...out.fills, ...sub.wallets]) : sub.wallets); else out.settlements = true;
  }
  return out;
}

async function deliver(item, only) {
  const targets = [];
  for (const c of only ? [only] : clients) { const w = interested(c, item); if (w.fills || w.settlements) targets.push([c, w]); }
  if (!targets.length) return;
  if (!only) st.relevant++;
  if (!(await verifyFresh(item))) return;
  if (item.tokens.some((t) => !meta.peek(t))) {
    st.heldForMeta++;
    await Promise.race([Promise.all(item.tokens.map((t) => meta.get(t, true))), new Promise((r) => setTimeout(r, META_WAIT))]);
  }
  const built = buildFrames(item.dec, (t) => meta.peek(t), Date.now());
  if (built.missing.length) { st.metaMissing++; log('META_MISSING', item.dec.txHash, built.missing.join(',')); }
  const settle = JSON.stringify(built.settlement);
  for (const [c, w] of targets) {
    if (!c.conn.open) continue;
    if (w.fills) for (const f of built.fills) {
      // Like PolyNode: every row of a transaction that involves a watched wallet.
      c.conn.send(JSON.stringify(f.frame)); st.framesSent++;
    }
    if (w.settlements) { c.conn.send(settle); st.framesSent++; }
  }
}

const server = createServer({
  port: PORT,
  onHttp: (req, res) => {
    if (req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...st, uptime_s: Math.round((Date.now() - st.started) / 1000), clients: [...clients].map((c) => ({ since: c.since, subs: [...c.subs.values()].map((s) => ({ type: s.type, wallets: s.wallets ? s.wallets.size : null })) })), meta: { ...meta.stats, cached: meta.byToken.size }, replay: recent.length, chain: chain.stats, nonces: nonces.stats, operators: { known: operators.size, seen: opSeen.size } }));
    }
    res.writeHead(404); res.end();
  },
});
server.on('wsconnection', (conn) => {
  const c = { conn, subs: new Map(), since: new Date().toISOString() };
  clients.add(c); log('client connected', clients.size);
  conn.on('close', () => { clients.delete(c); log('client closed', clients.size); });
  conn.on('message', (text) => {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.action === 'ping') return void conn.send('{"type":"pong"}');
    if (m.action === 'unsubscribe') {
      if (m.subscription_id) c.subs.delete(m.subscription_id); else c.subs.clear();
      return void conn.send(JSON.stringify({ type: 'unsubscribed', subscription_id: m.subscription_id || null }));
    }
    if (m.action === 'subscribe') {
      const f = m.filters || {};
      const id = 'sub_' + (++subSeq);
      const sub = { id, type: String(m.type), wallets: Array.isArray(f.wallets) ? new Set(f.wallets.map((w) => String(w).toLowerCase())) : null };
      c.subs.set(id, sub);
      conn.send(JSON.stringify({ type: 'subscribed', subscription_id: id, subscription_type: sub.type }));
      // Reconnect catch-up: replay what the client missed, from our own short buffer.
      const since = Number(f.since);
      if (Number.isFinite(since) && (sub.type === 'fills' || sub.type === 'settlements')) {
        const one = { conn, subs: new Map([[id, sub]]) };
        for (const item of recent) if (item.at >= since) deliver(item, one);
      }
    }
  });
});

// ── confirmed position events and bridge deposits (chain logs) ─────────────
function subscribersOf(type, wallet) {
  const out = [];
  for (const c of clients) for (const sub of c.subs.values()) if (sub.type === type && (!sub.wallets || sub.wallets.has(wallet))) { out.push(c); break; }
  return out;
}
const chain = new ChainWatch({
  rpc: chainRpc, log,
  depositWallets: () => { const s = new Set(); for (const c of clients) for (const sub of c.subs.values()) if ((sub.type === 'deposits' || sub.type === 'wallets') && sub.wallets) for (const w of sub.wallets) s.add(w); return s.size <= 200 ? [...s] : []; },
  onPosition: async (ev, blockTime) => {
    const targets = subscribersOf('wallets', ev.wallet);
    if (!targets.length) return;
    const [ts, m] = await Promise.all([blockTime(), ev.conditionId ? Promise.race([meta.get(ev.conditionId, true), new Promise((r) => setTimeout(() => r(null), META_WAIT))]) : null]);
    const text = JSON.stringify(buildPositionFrame(ev, m, ts || Date.now()));
    for (const c of targets) if (c.conn.open) { c.conn.send(text); st.framesSent++; st.positionFrames++; }
  },
  onDeposit: async (d, blockTime) => {
    const targets = [...new Set([...subscribersOf('deposits', d.to), ...subscribersOf('wallets', d.to)])];
    if (!targets.length) return;
    const text = JSON.stringify(buildDepositFrame(d, (await blockTime()) || Date.now()));
    for (const c of targets) if (c.conn.open) { c.conn.send(text); st.framesSent++; st.depositFrames++; }
  },
});
chain.start();

for (let i = 0; i < NSENS; i++) startSensor(i);
log(`mempool-feed up: ws://127.0.0.1:${PORT}  sensors=${NSENS}  dir=${DIR}`);
setInterval(() => log('STATS', JSON.stringify({ tx: st.txLines, ex: st.exchangeTx, dec: st.decoded, threw: st.threw, noInput: st.noInput, sent: st.framesSent, clients: clients.size, metaMiss: st.metaMissing, staleChain: st.staleByChain, verified: st.verifiedFresh, byBlock: st.verifiedByBlock, verifyFail: st.verifyFailed, retries: st.verifyRetries, opKnown: operators.size, nonceHeadAgeMs: nonces.stats.headAgeMs, notOperator: st.notOperator, verifyAvgMs: st.verifyReads ? Math.round(st.verifyMs / st.verifyReads) : null })), 60000).unref();
