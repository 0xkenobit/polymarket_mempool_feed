'use strict';
/**
 * Polls confirmed chain logs and turns them into position events (and bridge
 * deposits) for the feed. One `eth_blockNumber` + one `eth_getLogs` per tick.
 *
 * ☠️ A failed read never advances the cursor: the same block range is asked
 * again on the next tick, so an RPC outage delays events instead of losing them.
 */
const C = require('./chainlogs');

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO_TOPIC = '0x' + '0'.repeat(64);
const PUSD = '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb';
const OLD_AUTOREDEEMER = '0xf3cfb6a6ebfeb51876289eb235719eb1c65252b0';
const hex = (n) => '0x' + n.toString(16);

class ChainWatch {
  /** @param rpc (method, params) => Promise<result|null>   null = failed read */
  constructor({ rpc, intervalMs = 3000, maxSpan = 40, onPosition, onDeposit, depositWallets, log }) {
    Object.assign(this, { rpc, intervalMs, maxSpan, onPosition, onDeposit, depositWallets, log });
    this.last = null; this.busy = false; this.blockTs = new Map();
    this.stats = { ticks: 0, failed: 0, blocks: 0, logs: 0, events: 0, deposits: 0, head: null, lagBlocks: 0, lastOkAt: 0 };
  }
  start() { this.timer = setInterval(() => this.tick(), this.intervalMs); this.timer.unref(); }
  async blockTime(bn) {
    if (this.blockTs.has(bn)) return this.blockTs.get(bn);
    const b = await this.rpc('eth_getBlockByNumber', [hex(bn), false]);
    if (!b || !b.timestamp) return null;
    const ms = parseInt(b.timestamp, 16) * 1000;
    this.blockTs.set(bn, ms); if (this.blockTs.size > 500) this.blockTs.delete(this.blockTs.keys().next().value);
    return ms;
  }
  async tick() {
    if (this.busy) return; this.busy = true; this.stats.ticks++;
    try {
      const h = await this.rpc('eth_blockNumber', []);
      if (h === null) { this.stats.failed++; return; }
      const head = parseInt(h, 16); this.stats.head = head;
      if (this.last === null) this.last = head - 1;            // start at the tip; history is not replayed
      if (head <= this.last) return;
      const from = this.last + 1, to = Math.min(head, this.last + this.maxSpan);
      const logs = await this.rpc('eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), address: [...C.ADDRESSES, OLD_AUTOREDEEMER], topics: [[...C.TOPICS, ...C.WALLET_TOPICS]] }]);
      if (!Array.isArray(logs)) { this.stats.failed++; return; }
      let deps = [];
      const dw = this.depositWallets ? this.depositWallets() : [];
      if (dw.length) {
        // PolyNode's `deposit` frame is a bridge mint: pUSD Transfer from the zero address into the wallet.
        deps = await this.rpc('eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), address: PUSD, topics: [TRANSFER, ZERO_TOPIC, dw.map((w) => '0x' + '0'.repeat(24) + w.slice(2))] }]);
        if (!Array.isArray(deps)) { this.stats.failed++; return; }
      }
      const byTx = new Map();
      for (const lg of logs) { if (lg.removed) continue; if (!byTx.has(lg.transactionHash)) byTx.set(lg.transactionHash, []); byTx.get(lg.transactionHash).push(lg); }
      for (const txLogs of byTx.values()) {
        let evs; try { evs = C.resolveTx(txLogs); } catch (e) { this.log('CHAINLOG_PARSE_FAIL', txLogs[0].transactionHash, e.message); continue; }
        this.stats.events += evs.length;
        for (const ev of evs) this.onPosition(ev, () => this.blockTime(ev.blockNumber));
      }
      for (const lg of deps) {
        if (lg.removed) continue; this.stats.deposits++;
        const bn = parseInt(lg.blockNumber, 16);
        this.onDeposit({ txHash: lg.transactionHash, logIndex: parseInt(lg.logIndex, 16), blockNumber: bn, from: '0x' + lg.topics[1].slice(26), to: '0x' + lg.topics[2].slice(26).toLowerCase(), amountE6: BigInt(lg.data) }, () => this.blockTime(bn));
      }
      this.stats.logs += logs.length; this.stats.blocks += to - from + 1;
      this.last = to; this.stats.lagBlocks = head - to; this.stats.lastOkAt = Date.now();
    } catch (e) { this.stats.failed++; this.log('CHAINWATCH_ERROR', e.message); } finally { this.busy = false; }
  }
}
module.exports = { ChainWatch };
