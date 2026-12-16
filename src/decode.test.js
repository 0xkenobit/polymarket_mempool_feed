'use strict';
// node decode.test.js   — batch-wrapped match calls (decode.js, 2026-12-14 change on chain)
// Synthetic calldata only: no real wallet appears here.
const assert = require('assert');
const D = require('./decode');

const V3 = '0xe3333700ca9d93003f00f0f71f8515005f6c00aa', CTF = '0xe111180000d2663c0091e4f400237545b87b996b';
const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40);
const w = (n) => BigInt(n).toString(16).padStart(64, '0');
const pad = (hex) => hex + '0'.repeat((64 - (hex.length % 64)) % 64);
const bytes = (hex) => w(hex.length / 2) + pad(hex);

/** One Order: 11 static words, the signature offset, then the signature. */
const order = (maker, tokenId, makerAmount, takerAmount, side) =>
  [w(7), w(maker), w(maker), w(tokenId), w(makerAmount), w(takerAmount), w(side), w(1), w(1797000000), w(0), w(0), w(0x180)].join('') + bytes('11'.repeat(65));
const orders = (list) => { let off = 32 * list.length, head = ''; for (const o of list) { head += w(off); off += o.length / 2; } return w(list.length) + head + list.join(''); };
const uints = (list) => w(list.length) + list.map(w).join('');

/** ExchangeV3 match: (Order taker, Order[] makers, uint[] makerFills, uint[] makerFees, takerFill, takerReceive, takerFee[, extra]) */
function v3Call(sel, extra) {
  const parts = [order(A, 5, 400000, 1000000, 0), orders([order(B, 5, 1000000, 400000, 1)]), uints([1000000]), uints([0])];
  if (extra) parts.push(uints([1, 2]));
  const headWords = extra ? 8 : 7;
  let off = 32 * headWords; const offs = parts.map((p) => { const o = off; off += p.length / 2; return o; });
  const head = [w(offs[0]), w(offs[1]), w(offs[2]), w(offs[3]), w(400000), w(1000000), w(0)].concat(extra ? [w(offs[4])] : []);
  return sel + head.join('') + parts.join('');
}
/** CTF match: (bytes32 conditionId, Order taker, Order[] makers, takerFill, uint[] makerFills, takerFee, uint[] makerFees) */
function ctfCall() {
  const parts = [order(A, 5, 400000, 1000000, 0), orders([order(B, 5, 1000000, 400000, 1)]), uints([1000000]), uints([0])];
  let off = 32 * 7; const offs = parts.map((p) => { const o = off; off += p.length / 2; return o; });
  return '0x3c2b4399' + ['c'.repeat(64), w(offs[0]), w(offs[1]), w(400000), w(offs[2]), w(0), w(offs[3])].join('') + parts.join('');
}
/** Batch on ExchangeV3. items: [{ target?, call }] — `target` present means the 0x8a1f247f form. */
function batch(sel, items) {
  const enc = items.map((it) => {
    const call = it.call.slice(2);
    return it.target ? w(9) + w(it.target) + w(800000) + w(0x80) + bytes(call) : w(9) + w(800000) + w(0x60) + bytes(call);
  });
  let off = 32 * enc.length, head = ''; for (const e of enc) { head += w(off); off += e.length / 2; }
  return sel + w(0x20) + w(enc.length) + head + enc.join('');
}
const shape = (d) => ({ ex: d.exchange, name: d.exchangeName, taker: d.takerWallet, cid: d.conditionId,
  trades: d.trades.map((t) => [t.role, t.order.maker, t.order.side, String(t.shares), String(t.usdc)]) });

const direct = D.decodeMatch({ to: V3, input: v3Call('0x0fb25ba4'), hash: '0xh' });
assert.ok(direct, 'the direct ExchangeV3 call still decodes');
assert.deepStrictEqual(shape(direct).trades, [['maker', B, 'SELL', '1000000', '400000'], ['taker', A, 'BUY', '1000000', '400000']]);

// 1. A batch on ExchangeV3 itself decodes to the same trade as the direct call.
let all = D.decodeAll({ to: V3, input: batch('0xc4dceb97', [{ call: v3Call('0x0fb25ba4') }]), hash: '0xh' });
assert.strictEqual(all.length, 1);
assert.deepStrictEqual(shape(all[0]), shape(direct));

// 2. A batch aimed at another exchange decodes with THAT exchange (its condition id and order-hash domain).
all = D.decodeAll({ to: V3, input: batch('0x8a1f247f', [{ target: CTF, call: ctfCall() }]), hash: '0xh' });
assert.strictEqual(all.length, 1);
assert.strictEqual(all[0].exchange, CTF);
assert.strictEqual(all[0].exchangeName, 'ctf');
assert.strictEqual(all[0].conditionId, '0x' + 'c'.repeat(64));
assert.deepStrictEqual(shape(all[0]).trades, shape(direct).trades);

// 3. The second ExchangeV3 match call (one extra trailing array) reads the same.
all = D.decodeAll({ to: V3, input: batch('0xc4dceb97', [{ call: v3Call('0xe75cf6e5', true) }]), hash: '0xh' });
assert.deepStrictEqual(shape(all[0]), shape(direct));

// 4. Several items: every match call comes back; an item that is not a match call is skipped, not fatal.
all = D.decodeAll({ to: V3, input: batch('0xc4dceb97', [{ call: v3Call('0x0fb25ba4') }, { call: '0xdeadbeef' + w(1) }, { call: v3Call('0xe75cf6e5', true) }]), hash: '0xh' });
assert.strictEqual(all.length, 2);
assert.strictEqual(D.decodeMatch({ to: V3, input: batch('0xc4dceb97', [{ call: '0xdeadbeef' + w(1) }]), hash: '0xh' }), null);

// 5. A match call for the WRONG exchange inside a batch is not decoded (the CTF call does not run on ExchangeV3).
assert.deepStrictEqual(D.decodeAll({ to: V3, input: batch('0xc4dceb97', [{ call: ctfCall() }]), hash: '0xh' }), []);

// 6. A batch selector on any other address is not a batch; an unknown outer call is no match.
assert.strictEqual(D.unwrapBatch({ to: CTF, input: batch('0xc4dceb97', [{ call: v3Call('0x0fb25ba4') }]) }), null);
assert.deepStrictEqual(D.decodeAll({ to: V3, input: '0x12345678' + w(1) }), []);

// 7. A recognised item that does not parse throws: never a partial trade.
const cut = batch('0xc4dceb97', [{ call: v3Call('0x0fb25ba4') }]);
assert.throws(() => D.decodeAll({ to: V3, input: cut.slice(0, cut.length - 400), hash: '0xh' }));

console.log('decode.test.js: 7 groups passed');
