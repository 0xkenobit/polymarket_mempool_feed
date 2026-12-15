'use strict';
/**
 * Minimal client: prints every pending trade of the wallets you pass.
 *   node examples/client.js 0xWALLET [0xWALLET ...]
 * Set FEED_URL to connect somewhere other than ws://127.0.0.1:18900/ws.
 */
const { connect } = require('../src/wsclient');
const wallets = process.argv.slice(2).map((w) => w.toLowerCase()).filter((w) => /^0x[0-9a-f]{40}$/.test(w));
if (!wallets.length) { console.error('usage: node examples/client.js 0xWALLET [0xWALLET ...]'); process.exit(1); }
const url = (process.env.FEED_URL || 'ws://127.0.0.1:18900/ws') + '?key=example';
const seen = new Set();          // a trade arrives on both channels: dedupe on tx hash
let ping;
const c = connect(url, {
  onOpen: () => {
    console.log('connected, watching', wallets.length, 'wallet(s)');
    c.send(JSON.stringify({ action: 'subscribe', type: 'settlements', filters: { wallets, status: 'all' } }));
    c.send(JSON.stringify({ action: 'subscribe', type: 'wallets', filters: { wallets, status: 'all' } }));
    ping = setInterval(() => c.send(JSON.stringify({ action: 'ping' })), 10000);
  },
  onMessage: (text) => {
    let m; try { m = JSON.parse(text); } catch { return; }
    const d = m.data || {};
    if (m.type === 'settlement' && d.status === 'pending' && !seen.has(d.tx_hash)) {
      seen.add(d.tx_hash);
      for (const t of d.trades || []) {
        if (!wallets.includes(String(t.maker).toLowerCase())) continue;
        console.log(new Date(m.timestamp).toISOString(), t.side, t.size, 'shares @', t.price, '|', d.market_slug, '/', t.outcome, '|', d.tx_hash);
      }
    } else if (m.type === 'redemption' || m.type === 'position_merge' || m.type === 'position_split') {
      console.log(new Date(m.timestamp).toISOString(), m.type, d.payout ?? d.amount, '|', d.market_slug, '|', d.tx_hash);
    }
  },
  onClose: (why) => { clearInterval(ping); console.log('closed:', why); process.exit(1); },
});
