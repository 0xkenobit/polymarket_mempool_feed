'use strict';
/**
 * Confirmed chain logs -> PolyNode-format position frames (redemption,
 * position_merge, position_split, positions_converted).
 *
 * Why logs and not the mempool: the engine needs `payout` and `log_index` on
 * these frames, PolyNode itself only ever sent them confirmed, and neither
 * value exists before the transaction executes.
 *
 * The table was read off the receipts behind PolyNode's own frames
 * t = topic index, d = data word.
 */
const T = (s) => s.toLowerCase();
const RULES = {
  // AutoRedeemer
  [T('0xa1200000d0002264c9a1698e001292d00e1b00af')]: {
    '0xb434294b5904213c83a167af0068ab82637c6fd4fac945e2abc74ed8d3f4d52a': { kind: 'redemption', wallet: 1, cond: 2, value: 0, source: 'AutoRedeemer.BinaryRedemption' },
    '0x74a51ebefec30281ec6849b727ec7916f9b1a3e5e148d6771d98315215b38b96': { kind: 'redemption', wallet: 1, cond: 2, value: 0, source: 'AutoRedeemer.NegRiskRedemption', negRisk: true },
    '0xeebddeddf4ae1ee54a48517af27958e7666d69c7ba2e3e7c2b0ff87ef5f4491e': { kind: 'redemption', wallet: 1, cond: 2, value: 0, source: 'AutoRedeemer.Redemption' },
  },
  // Collateral adapters (binary, neg-risk)
  [T('0xada100db00ca00073811820692005400218fce1f')]: {
    '0x08c15f31e413dbd9bbd3b4c01b191db840e1657ab4f8d1d7d448a9a5083ba255': { kind: 'position_merge', wallet: 1, cond: 2, value: 0 },
    '0xbbed930dbfb7907ae2d60ddf78345610214f26419a0128df39b6cc3d9e5df9b0': { kind: 'position_split', wallet: 1, cond: 2, value: 0 },
  },
  [T('0xada2005600dec949baf300f4c6120000bdb6eaab')]: {
    '0x08c15f31e413dbd9bbd3b4c01b191db840e1657ab4f8d1d7d448a9a5083ba255': { kind: 'position_merge', wallet: 1, cond: 2, value: 0, negRisk: true },
    '0xbbed930dbfb7907ae2d60ddf78345610214f26419a0128df39b6cc3d9e5df9b0': { kind: 'position_split', wallet: 1, cond: 2, value: 0, negRisk: true },
    '0x1b8b64a5dd5755bb862006962dbcd07c11ab463091508bcaa350192a43022319': { kind: 'positions_converted', wallet: 1, market: 2, indexSet: 3, value: 0, negRisk: true },
  },
  // Protocol V2 modules (binary, neg-risk)
  [T('0x1000008dd9001b968442c1000017eae6e0da00ba')]: {
    '0xf233f7be4ce81130a78e8eb2fa626497586c56094d27bfec2e196471e9c60301': { kind: 'position_merge', wallet: 3, cond: 2, value: 0, v2: 'binary' },
    '0xb6a6b8b17a43b07b9359dd12d304e42077eede9e672f8646144842c8604582a4': { kind: 'position_split', wallet: 3, cond: 2, value: 1, v2: 'binary' },
    '0x4fd474b703f46b453536518b4cbc159dfbea6fd663233763d321a9bc8ccdf97f': { kind: 'redemption', wallet: 3, cond: 2, value: 1, v2: 'binary', source: 'Router.redeem' },
  },
  [T('0x200000900045e3b6259600682756002200028933')]: {
    '0xf233f7be4ce81130a78e8eb2fa626497586c56094d27bfec2e196471e9c60301': { kind: 'position_merge', wallet: 3, cond: 2, value: 0, v2: 'neg_risk', negRisk: true },
    '0xb6a6b8b17a43b07b9359dd12d304e42077eede9e672f8646144842c8604582a4': { kind: 'position_split', wallet: 3, cond: 2, value: 1, v2: 'neg_risk', negRisk: true },
    '0x4fd474b703f46b453536518b4cbc159dfbea6fd663233763d321a9bc8ccdf97f': { kind: 'redemption', wallet: 3, cond: 2, value: 1, v2: 'neg_risk', negRisk: true, source: 'Router.redeem' },
  },
};
const CTF = T('0x4d97dcd97ec945f40cf65f87097ace5ea0476045');
const CTF_PAYOUT = '0x2682012a4a4f1973119f1c9b90745d1bd91fa2bab387344f044cb3586864d18d';

const addr = (topic) => '0x' + topic.slice(26).toLowerCase();
const dw = (data, i) => { const h = data.slice(2 + 64 * i, 66 + 64 * i); if (h.length !== 64) throw new Error('short log data'); return BigInt('0x' + h); };

/** One log -> a position event, or null. Throws on a known event that does not parse. */
function classify(log) {
  const a = T(log.address), t0 = log.topics[0];
  const rule = RULES[a] && RULES[a][t0];
  if (rule) {
    const ev = { kind: rule.kind, wallet: addr(log.topics[rule.wallet]), value: dw(log.data, rule.value), negRisk: !!rule.negRisk, source: rule.source || null, v2: rule.v2 || null, logIndex: parseInt(log.logIndex, 16), txHash: log.transactionHash, blockNumber: parseInt(log.blockNumber, 16) };
    if (rule.cond) ev.conditionId = log.topics[rule.cond].toLowerCase();
    if (rule.market) { ev.marketId = log.topics[rule.market].toLowerCase(); ev.indexSet = log.topics[rule.indexSet].toLowerCase(); }
    return ev;
  }
  if (a === CTF && t0 === CTF_PAYOUT) {
    // redeemer (t1) is whoever called the CTF - usually an adapter, not the holder.
    const n = Number(dw(log.data, 3));
    const indexSets = []; for (let i = 0; i < n && i < 32; i++) indexSets.push(Number(dw(log.data, 4 + i)));
    return { kind: 'redemption', wallet: null, redeemerOnCtf: addr(log.topics[1]), collateral: addr(log.topics[2]), conditionId: '0x' + log.data.slice(2, 66), value: dw(log.data, 2), indexSets, negRisk: false, source: null, v2: null, logIndex: parseInt(log.logIndex, 16), txHash: log.transactionHash, blockNumber: parseInt(log.blockNumber, 16), needsWallet: true };
  }
  return null;
}

/**
 * Events that carry the HOLDER of a redemption which the CTF log itself does
 * not name (there the redeemer is an adapter). `WALLET_TOPICS` are their topic0 hashes.
 */
const WALLET_TOPICS = [
  // collateral adapters' own redemption event (holder = t1)
  '0x1daec0b1f629de29b749a189499f43104a80df46a9f34d9ccf73aa59b85fc0c0',
  // an older AutoRedeemer deployment's NegRiskRedemption (holder = t1)
  '0x74a51ebefec30281ec6849b727ec7916f9b1a3e5e148d6771d98315215b38b96',
];
const isWalletBearing = (log) => !(RULES[T(log.address)] && RULES[T(log.address)][log.topics[0]]) && WALLET_TOPICS.some((w) => log.topics[0].startsWith(w)) && log.topics.length > 1;

/** PolyNode reports a Protocol V2 condition id with the outcome byte cleared. */
function v2Condition(id) { return id.slice(0, 64) + '00'; }

/**
 * All logs of ONE transaction (any order) -> the position events in it.
 * A CTF PayoutRedemption takes its holder from the next holder-bearing event;
 * it is dropped when a rule event already reports that same redemption.
 */
function resolveTx(logs) {
  const sorted = [...logs].sort((a, b) => parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16));
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const e = classify(sorted[i]);
    if (!e) continue;
    if ((e.v2 || e.source === 'AutoRedeemer.Redemption') && e.conditionId) {
      // The id's last byte is the outcome index; PolyNode reports it as the index set and clears it from the id.
      if (e.kind === 'redemption') e.indexSets = [1 << parseInt(e.conditionId.slice(64), 16)];
      e.conditionId = v2Condition(e.conditionId);
    }
    if (!e.needsWallet) { out.push(e); continue; }
    for (let j = i + 1; j < sorted.length; j++) {
      const lg = sorted[j];
      if (T(lg.address) === CTF && lg.topics[0] === CTF_PAYOUT) break;             // next redemption starts
      const r = classify(lg);
      if (r && r.kind === 'redemption' && !r.needsWallet) break;                    // that event reports it
      if (isWalletBearing(lg)) { e.wallet = addr(lg.topics[1]); e.walletFrom = lg.address + ':' + lg.topics[0]; delete e.needsWallet; out.push(e); break; }
    }
  }
  return out;
}

const ADDRESSES = [...Object.keys(RULES), CTF];
const TOPICS = [...new Set([...Object.values(RULES).flatMap((r) => Object.keys(r)), CTF_PAYOUT])];

module.exports = { classify, resolveTx, isWalletBearing, ADDRESSES, TOPICS, WALLET_TOPICS, RULES, CTF, CTF_PAYOUT };
