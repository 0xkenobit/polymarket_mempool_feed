'use strict';
/**
 * Confirmed transaction counts for Polymarket's sending addresses, kept from
 * the chain's own blocks: one full block read per block, instead of one count
 * read per trade.
 *
 * Why (measured 2026-12-08 08:47:55-08:48:07 UTC): one watched wallet's order
 * was matched in 714 transactions from 714 different senders in seven seconds.
 * The per-trade reads (operator + count, on two free endpoints) could not keep
 * up: 142 trades were dropped on a failed read and 173 more because the read
 * came back after the trade had been mined. PolyNode delivered all 714.
 *
 * What is tracked: every address that has sent a transaction to one of the
 * exchanges in a block we read, and from then on EVERY transaction of that
 * address (a count moves with any transaction, whatever its destination).
 *
 * ☠️ The count still comes from the chain, never from the p2p stream (see the
 * freshness guard in feed.js for why the stream cannot be trusted with it).
 *
 * When an entry may say "fresh" (nonce at or above the count):
 *  - every block since the entry was learned has been read, in order, each
 *    one's parent hash equal to the block before it (`epoch` unchanged), and
 *  - the last block read is recent by its own timestamp (`freshMs`).
 * Otherwise the entry is only a LOWER bound: it can still prove a transaction
 * stale (nonce below it), it cannot prove one fresh, and check() answers
 * 'unknown' so the caller reads the count directly.
 */
const hex = (n) => '0x' + n.toString(16);
/** A read that has not answered in `ms` counts as failed. ☠️ Without this one read that never settles leaves `busy` set for good. */
const within = (p, ms) => new Promise((resolve) => { const t = setTimeout(() => resolve(null), ms); Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); }); });

class ChainNonces {
  /**
   * @param rpc       (method, params) => Promise<result|null>   null = failed read or "no such block yet"
   * @param exchanges object or Set of lower-case exchange addresses
   * @param onSender  (exchange, from) called for every exchange transaction seen in a block
   */
  constructor({ rpc, exchanges, onSender, log, now = Date.now, intervalMs = 1000, freshMs = 12000, farAhead = 2000, maxPerTick = 5, resyncMs = 120000, idleMs = 6 * 3600 * 1000, readMs = 6000 }) {
    Object.assign(this, { rpc: (m, p) => within(rpc(m, p), readMs), onSender, log: log || (() => {}), now, intervalMs, freshMs, farAhead, maxPerTick, resyncMs, idleMs });
    this.isExchange = exchanges instanceof Set ? (a) => exchanges.has(a) : (a) => Object.prototype.hasOwnProperty.call(exchanges, a);
    this.senders = new Map();                   // from -> { floor, epoch, at }
    this.last = null; this.lastHash = null; this.headTs = 0; this.epoch = 0; this.busy = false; this.lastAdvanceAt = 0;
    this.stats = { ticks: 0, lastTickAt: 0, failed: 0, blocks: 0, txs: 0, reorgs: 0, resyncs: 0, head: null, headAgeMs: null, senders: 0, epoch: 0 };
  }
  start() {
    this.timer = setInterval(() => this.tick(), this.intervalMs); this.timer.unref();
    this.pruner = setInterval(() => this.prune(), 600000); this.pruner.unref();
  }
  /** Is the block follower itself current? */
  current() { return this.last !== null && this.now() - this.headTs < this.freshMs; }
  /** 'stale' | 'fresh' | 'unknown' for a transaction of `from` with `nonce`. */
  check(from, nonce) {
    const e = this.senders.get(from);
    if (!e) return 'unknown';
    if (nonce < e.floor) return 'stale';
    if (e.epoch !== this.epoch || !this.current() || nonce > e.floor + this.farAhead) return 'unknown';
    return 'fresh';
  }
  /** Every entry learned so far stops being proof of freshness. */
  breakChain(why) { this.epoch++; this.stats.epoch = this.epoch; this.log('NONCES_CHAIN_BROKEN', why, 'epoch', this.epoch); }
  ingest(b) {
    for (const tx of b.transactions) {
      const from = (tx.from || '').toLowerCase(), to = (tx.to || '').toLowerCase(), nonce = parseInt(tx.nonce, 16);
      if (!from || !Number.isFinite(nonce)) continue;
      const ex = this.isExchange(to);
      const e = this.senders.get(from);
      if (!e && !ex) continue;
      // Learned again after a break: this block's own nonce is the count, whatever was held before (a reorg can lower it).
      if (e) { e.floor = e.epoch === this.epoch ? Math.max(e.floor, nonce + 1) : nonce + 1; e.epoch = this.epoch; e.at = this.now(); }
      else this.senders.set(from, { floor: nonce + 1, epoch: this.epoch, at: this.now() });
      if (ex && this.onSender) this.onSender(to, from);
    }
    this.stats.txs += b.transactions.length;
  }
  async tick() {
    if (this.busy) return; this.busy = true; this.stats.ticks++; this.stats.lastTickAt = this.now();
    try {
      if (this.last !== null && this.lastAdvanceAt && this.now() - this.lastAdvanceAt > this.resyncMs) {
        // Stuck on one block for too long: start again at the tip. What was skipped is unknown, so nothing learned before is proof.
        this.last = null; this.lastHash = null; this.stats.resyncs++; this.breakChain('resync after stall');
      }
      if (this.last === null) {
        const h = await this.rpc('eth_blockNumber', []);
        if (typeof h !== 'string') { this.stats.failed++; return; }
        this.last = parseInt(h, 16) - 1; this.lastHash = null; this.lastAdvanceAt = this.now();
      }
      for (let i = 0; i < this.maxPerTick; i++) {
        const want = this.last + 1;
        const b = await this.rpc('eth_getBlockByNumber', [hex(want), true]);
        if (b === null || b === undefined) break;                       // not mined yet, or a failed read: ask again next tick
        // ☠️ A block that is not exactly the one asked for, or that lists hashes instead of transactions, is a failed read.
        if (typeof b !== 'object' || parseInt(b.number, 16) !== want || !Array.isArray(b.transactions) || typeof b.hash !== 'string' || b.transactions.some((t) => !t || typeof t !== 'object')) { this.stats.failed++; break; }
        if (this.lastHash !== null && b.parentHash !== this.lastHash) { this.stats.reorgs++; this.breakChain(`parent of ${want} is not the block read before it`); }
        this.ingest(b);
        this.last = want; this.lastHash = b.hash; this.headTs = parseInt(b.timestamp, 16) * 1000; this.lastAdvanceAt = this.now();
        this.stats.blocks++; this.stats.head = want;
      }
      this.stats.headAgeMs = this.headTs ? this.now() - this.headTs : null; this.stats.senders = this.senders.size;
    } catch (e) { this.stats.failed++; this.log('NONCES_ERROR', e.message); } finally { this.busy = false; }
  }
  prune() { const cut = this.now() - this.idleMs; for (const [k, v] of this.senders) if (v.at < cut) this.senders.delete(k); }
}
module.exports = { ChainNonces };
