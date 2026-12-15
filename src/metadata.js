'use strict';
/**
 * token id (decimal) or condition id (0x…) -> market metadata, from Polymarket's Gamma API, cached in memory
 * and on disk. The engine needs condition_id, the outcome label and the slug in
 * every trade frame; none of them is in the calldata (ExchangeV3 does not even
 * carry the condition id), so a trade frame cannot be emitted without this.
 *
 * ☠️ A failed lookup is NOT "no such market": `get()` resolves null on failure
 * and the caller must hold the frame or emit it flagged, never invent labels.
 */
const https = require('https');
const fs = require('fs');

const agent = new https.Agent({ keepAlive: true, maxSockets: 6 });
const HOST = process.env.GAMMA_HOST || 'gamma-api.polymarket.com';
const REFRESH_MS = 60 * 60 * 1000;

class Metadata {
  constructor(file) {
    this.file = file; this.byToken = new Map(); this.inflight = new Map(); this.missUntil = new Map(); this.refreshAfter = new Map();
    this.queue = []; this.active = 0; this.nextWarmAt = 0; this.timer = null; this.stats = { hit: 0, fetch: 0, fail: 0, empty: 0 };
    if (file && fs.existsSync(file)) for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l) continue; try { this._index(JSON.parse(l)); } catch { /* skip a torn line */ } }
    this.out = file ? fs.createWriteStream(file, { flags: 'a' }) : null;
  }
  _index(m) { for (const t of m.token_ids) this.byToken.set(t, m); this.byToken.set(m.condition_id, m); }
  peek(token) { return this.byToken.get(token) || null; }
  /**
   * Resolves the market or null. Never rejects.
   * `urgent` = a subscriber is waiting on this frame; it jumps the queue.
   * Non-urgent lookups (cache warming) are paced so we never lean on Gamma.
   */
  get(token, urgent = false) {
    const hit = this.byToken.get(token);
    if (hit) {
      this.stats.hit++;
      // Tick size and titles change; re-read a market in use about hourly, in the paced lane, never blocking.
      const now = Date.now();
      if (now - (hit.fetched_at || 0) > REFRESH_MS && (this.refreshAfter.get(hit.condition_id) || 0) < now && !this.inflight.has(token) && this.queue.length < 500) {
        this.refreshAfter.set(hit.condition_id, now + 5 * 60000);
        const e = { token, urgent: false, started: false, refresh: true };
        e.promise = new Promise((resolve) => { e.resolve = resolve; });
        this.inflight.set(token, e); e.promise.then(() => this.inflight.delete(token));
        this.queue.push(e); this._pump();
      }
      return Promise.resolve(hit);
    }
    if ((this.missUntil.get(token) || 0) > Date.now()) return Promise.resolve(null);
    let e = this.inflight.get(token);
    if (!e) {
      e = { token, urgent, started: false };
      e.promise = new Promise((resolve) => { e.resolve = resolve; });
      this.inflight.set(token, e);
      e.promise.then(() => this.inflight.delete(token));
      if (urgent) this.queue.unshift(e); else if (this.queue.length < 500) this.queue.push(e); else { this.inflight.delete(token); return Promise.resolve(null); }
    } else if (urgent && !e.urgent && !e.started) {
      e.urgent = true; this.queue.splice(this.queue.indexOf(e), 1); this.queue.unshift(e);
    }
    this._pump();
    return e.promise;
  }
  _pump() {
    while (this.active < 4 && this.queue.length) {
      const e = this.queue[0];
      if (!e.urgent) {
        const wait = this.nextWarmAt - Date.now();
        if (wait > 0) { if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this._pump(); }, wait); return; }
        this.nextWarmAt = Date.now() + 400;
      }
      this.queue.shift();
      const known = this.byToken.get(e.token);            // a sibling token's fetch may have filled it
      if (known && (!e.refresh || Date.now() - (known.fetched_at || 0) < REFRESH_MS)) { e.resolve(known); continue; }
      e.started = true; this.active++;
      this._fetch(e.token).then((m) => { this.active--; e.resolve(m); this._pump(); });
    }
  }
  _fetch(token) {
    this.stats.fetch++;
    return new Promise((resolveOnce) => {
      // ☠️ Hard deadline for the whole lookup: a response that starts and then stalls never ends, and four of
      // those would hold all four fetch slots for good (the same fault froze the block follower on 2026-12-09).
      let settled = false, live = null;
      const dead = setTimeout(() => { if (live) live.destroy(); fail('fail'); }, 9000);
      const resolve = (v) => { if (settled) return; settled = true; clearTimeout(dead); resolveOnce(v); };
      const fail = (kind) => { if (settled) return; this.stats[kind]++; this.missUntil.set(token, Date.now() + (kind === 'empty' ? 60000 : 3000)); resolve(null); };
      // Gamma hides closed markets by default, and a resolved market still trades until it is redeemed.
      const ask = (closed) => {
        const rq = https.get({ host: HOST, path: `/markets?${token.startsWith('0x') ? 'condition_ids' : 'clob_token_ids'}=${token}${closed ? '&closed=true' : ''}`, agent, timeout: 4000, headers: { accept: 'application/json' } }, (r) => {
          let b = ''; r.on('data', (c) => b += c);
          r.on('end', () => {
            if (r.statusCode !== 200) return fail('fail');
            let a; try { a = JSON.parse(b); } catch { return fail('fail'); }
            if (!Array.isArray(a)) return fail('fail');
            if (!a.length) return closed ? fail('empty') : ask(true);
            const g = a[0];
            let outcomes, ids;
            try { outcomes = JSON.parse(g.outcomes); ids = JSON.parse(g.clobTokenIds); } catch { return fail('fail'); }
            if (!Array.isArray(ids) || !Array.isArray(outcomes) || ids.length !== outcomes.length || !g.conditionId || (token.startsWith('0x') ? g.conditionId.toLowerCase() !== token : !ids.includes(token))) return fail('fail');
            const ev = (g.events || [])[0] || {};
            const m = {
              condition_id: g.conditionId.toLowerCase(), token_ids: ids, outcomes, market_slug: g.slug, market_title: g.question,
              event_slug: ev.slug || null, event_title: ev.title || null, neg_risk: !!g.negRisk,
              tick_size: Number(g.orderPriceMinTickSize) || null, market_image: g.image || null, version: g.version || null, fetched_at: Date.now(),
            };
            if (settled) return;
            this._index(m); if (this.out) this.out.write(JSON.stringify(m) + '\n');
            resolve(m);
          });
        });
        live = rq;
        rq.on('timeout', () => rq.destroy(new Error('timeout')));
        rq.on('error', () => fail('fail'));
      };
      ask(false);
    });
  }
}

module.exports = { Metadata };
