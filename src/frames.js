'use strict';
/**
 * Decoded match call -> frames in the PolyNode wire format. Conventions below were
 * read off PolyNode's own frames for the same transactions:
 *
 *  - `fills`: one `event` frame per order. `user` is the order's maker. On a
 *    maker's row `taker` is the taker wallet; on the taker's own row `taker`
 *    is a fixed per-exchange address (consumers key their maker/taker rule on it).
 *  - `settlements`: one frame per tx with every order in `trades[]`, taker
 *    last. In `trades[]`, `maker_amount` is USDC and `taker_amount` shares,
 *    except on the taker's own SELL row, where they swap.
 */
const TAKER_SLOT = {
  ctf: '0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e',
  v3: '0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e',
  negrisk: '0xc5d563a36ae78145c45a50134d48a1215220f80a',
};
// ExchangeV3 serves both market types, and PolyNode names the neg-risk address
// on a neg-risk market there too (run 3, 2026-12-04: 5 of 5 each way).
const takerSlot = (exchange, m) => (exchange === 'v3' && m && m.neg_risk ? TAKER_SLOT.negrisk : TAKER_SLOT[exchange]);
const VERSION = { ctf: 'v2', negrisk: 'v2', v3: 'v3' };
const r6 = (x) => Math.round(x * 1e6) / 1e6;
// PolyNode's rule, read off 425 rows (2026-12-04): USDC first, except the taker's own SELL row, which is shares first.
// (Measured on the two V2 exchanges; assumed for V3, where no taker SELL was in the sample. The engine reads neither field.)
const amounts = (r) => (r.t.role === 'taker' && r.t.order.side === 'SELL'
  ? { maker_amount: r.t.shares.toString(), taker_amount: r.t.usdc.toString() }
  : { maker_amount: r.t.usdc.toString(), taker_amount: r.t.shares.toString() });

/** Wallets that make this tx relevant to a subscriber. */
function walletsOf(dec) {
  const s = new Set();
  for (const t of dec.trades) s.add(t.order.maker);
  return s;
}

/**
 * @param dec   result of decodeMatch()
 * @param meta  (tokenIdString) => market metadata or null
 * @returns {{fills: Array<{user:string, frame:object}>, settlement: object, missing: string[]}}
 */
function buildFrames(dec, meta, nowMs) {
  const missing = [];
  const rows = dec.trades.map((t) => {
    const token = t.order.tokenId.toString();
    const m = meta(token);
    if (!m) missing.push(token);
    const idx = m ? m.token_ids.indexOf(token) : -1;
    return {
      t, token, m, label: idx >= 0 ? m.outcomes[idx] : null,
      shares: Number(t.shares), size: Number(t.shares) / 1e6,
      price: t.shares > 0n ? r6(Number(t.usdc) / Number(t.shares)) : null,
    };
  });
  const tk = rows[rows.length - 1];
  const tm = tk.m;
  const takerWallet = dec.takerWallet;
  const conditionOf = (m) => (m ? m.condition_id : dec.conditionId);

  const fills = rows.map((r) => ({
    user: r.t.order.maker,
    frame: {
      type: 'event',
      data: {
        side: r.t.order.side, user: r.t.order.maker, price: r.price,
        taker: r.t.role === 'taker' ? takerSlot(dec.exchangeName, r.m) : takerWallet,
        title: r.m ? r.m.market_title : null, shares: r.shares, tx_hash: dec.txHash, token_id: r.token,
        log_index: null, timestamp: Math.floor(nowMs / 1000), order_hash: r.t.order.orderHash,
        market_slug: r.m ? r.m.market_slug : null, token_label: r.label, block_number: null,
        condition_id: conditionOf(r.m), shares_normalized: r.size,
      },
    },
  }));

  const tokens = {};
  if (tm) tm.token_ids.forEach((id, i) => { tokens[id] = tm.outcomes[i]; });
  const settlement = {
    type: 'settlement', timestamp: nowMs,
    data: {
      status: 'pending', tokens,
      trades: rows.map((r) => ({
        side: r.t.order.side, size: r.size, maker: r.t.order.maker, price: r.price, taker: takerWallet,
        signer: r.t.order.signer, outcome: r.label, token_id: r.token, order_hash: r.t.order.orderHash,
        ...amounts(r), exchange_version: VERSION[dec.exchangeName],
      })),
      outcome: tk.label, tx_hash: dec.txHash, neg_risk: tm ? tm.neg_risk : dec.exchangeName === 'negrisk',
      outcomes: tm ? tm.outcomes : [], tick_size: tm ? tm.tick_size : null, token_ids: tm ? tm.token_ids : [],
      event_slug: tm ? tm.event_slug : null, event_type: 'settlement', taker_side: tk.t.order.side, taker_size: tk.size,
      detected_at: nowMs, event_title: tm ? tm.event_title : null, market_slug: tm ? tm.market_slug : null,
      taker_price: tk.price, taker_token: tk.token, block_number: null, condition_id: conditionOf(tm),
      market_image: tm ? tm.market_image : null, market_title: tm ? tm.market_title : null,
      taker_wallet: takerWallet, taker_base_fee: null,
    },
  };
  return { fills, settlement, missing };
}

/**
 * Confirmed position event (chainlogs.resolveTx) -> PolyNode `wallets` frame.
 * `m` is the market metadata or null; only tx_hash, condition_id / market_id,
 * the wallet, amount / payout and log_index are load-bearing for the engine.
 */
function buildPositionFrame(ev, m, tsMs) {
  const market = m ? {
    tokens: Object.fromEntries(m.token_ids.map((id, i) => [id, m.outcomes[i]])), outcomes: m.outcomes, token_ids: m.token_ids,
    tick_size: m.tick_size, event_slug: m.event_slug, event_title: m.event_title, market_slug: m.market_slug,
    market_image: m.market_image, market_title: m.market_title,
  } : { tokens: {}, outcomes: [], token_ids: [], tick_size: null, event_slug: null, event_title: null, market_slug: null, market_image: null, market_title: null };
  const base = { tx_hash: ev.txHash, neg_risk: m ? m.neg_risk : ev.negRisk, log_index: ev.logIndex, timestamp: tsMs, event_type: ev.kind, block_number: ev.blockNumber, taker_base_fee: null };
  if (ev.v2) { base.module = ev.v2; base.protocol_version = 'v2'; }
  const amount = Number(ev.value) / 1e6;
  let data;
  if (ev.kind === 'redemption') {
    data = { ...base, ...market, payout: amount, payout_e6: ev.value.toString(), redeemer: ev.wallet, condition_id: ev.conditionId, index_sets: ev.indexSets || [1, 2], collateral_token: ev.collateral || null };
    if (ev.source) data.source = ev.source;
  } else if (ev.kind === 'positions_converted') {
    data = { amount, tx_hash: ev.txHash, neg_risk: true, index_set: ev.indexSet, log_index: ev.logIndex, market_id: ev.marketId, timestamp: tsMs, event_type: ev.kind, stakeholder: ev.wallet, block_number: ev.blockNumber, taker_base_fee: null };
  } else {
    data = { ...base, ...market, amount, stakeholder: ev.wallet, condition_id: ev.conditionId, collateral_token: null };
  }
  return { type: ev.kind, timestamp: tsMs, data };
}

function buildDepositFrame(d, tsMs) {
  return { type: 'deposit', timestamp: tsMs, data: { amount: Number(d.amountE6) / 1e6, block_number: d.blockNumber, direction: 'deposit', event_type: 'deposit', from: d.from, to: d.to, log_index: d.logIndex, tx_hash: d.txHash, timestamp: tsMs } };
}

module.exports = { buildFrames, buildPositionFrame, buildDepositFrame, walletsOf, TAKER_SLOT };
