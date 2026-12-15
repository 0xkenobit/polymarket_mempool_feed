'use strict';
/**
 * Position-event decoder: a pending transaction -> the redeem / merge / split /
 * convert actions inside it, each attributed to the wallet that holds the
 * position. Amounts for merge/split/convert are in the calldata; a redemption's
 * payout is NOT (it depends on the holder's balance at execution).
 *
 * Wrappers differ (relayer hub, ERC-4337 EntryPoint + AutoRedeemer, Safe
 * execTransaction, direct call). Instead of one ABI per wrapper this walks the
 * calldata for ABI-encoded `bytes` blobs and recognises the inner calls by
 * selector, taking the acting wallet from the wrapper that owns the blob.
 */
const { keccak256 } = require('./keccak');
const sel = (s) => '0x' + keccak256(Buffer.from(s)).subarray(0, 4).toString('hex');

const INNER = {
  [sel('mergePositions(address,bytes32,bytes32,uint256[],uint256)')]: 'merge5',
  [sel('splitPosition(address,bytes32,bytes32,uint256[],uint256)')]: 'split5',
  [sel('redeemPositions(address,bytes32,bytes32,uint256[])')]: 'redeem4',
  [sel('mergePositions(bytes32,uint256)')]: 'merge2',
  [sel('splitPosition(bytes32,uint256)')]: 'split2',
  [sel('redeemPositions(bytes32,uint256[])')]: 'redeem2',
  [sel('convertPositions(bytes32,uint256,uint256)')]: 'convert3',
};
const SELS = { INNER, table: Object.fromEntries(Object.entries(INNER).map(([k, v]) => [v, k])) };

const W = (b, off) => BigInt('0x' + b.subarray(off, off + 32).toString('hex'));
const A = (b, off) => '0x' + b.subarray(off + 12, off + 32).toString('hex');
const H = (b, off) => '0x' + b.subarray(off, off + 32).toString('hex');
const isAddrWord = (b, off) => b.subarray(off, off + 12).every((x) => x === 0) && !b.subarray(off + 12, off + 32).every((x) => x === 0);

function uintArray(b, base, rel) {
  const at = base + Number(W(b, base + rel));
  const n = Number(W(b, at)); if (n > 64) throw new Error('array too long');
  const out = []; for (let i = 0; i < n; i++) out.push(W(b, at + 32 + 32 * i)); return out;
}

/** Decode one inner call (selector + args) found at byte offset `at`, length `len`. */
function decodeInner(b, at, len) {
  const kind = INNER['0x' + b.subarray(at, at + 4).toString('hex')];
  if (!kind) return null;
  const p = at + 4;
  try {
    switch (kind) {
      case 'merge5': case 'split5':
        return { action: kind === 'merge5' ? 'position_merge' : 'position_split', collateral: A(b, p), conditionId: H(b, p + 64), partition: uintArray(b, p, 96).map(Number), amount: W(b, p + 128) };
      case 'redeem4':
        return { action: 'redemption', collateral: A(b, p), conditionId: H(b, p + 64), indexSets: uintArray(b, p, 96).map(Number) };
      case 'merge2': case 'split2':
        return { action: kind === 'merge2' ? 'position_merge' : 'position_split', conditionId: H(b, p), amount: W(b, p + 32), negRisk: true };
      case 'redeem2':
        return { action: 'redemption', conditionId: H(b, p), amounts: uintArray(b, p, 32), negRisk: true };
      case 'convert3':
        return { action: 'positions_converted', marketId: H(b, p), indexSet: H(b, p + 32), amount: W(b, p + 64), negRisk: true };
    }
  } catch { return null; }
  return null;
}

/** Every position in the buffer where a known inner selector starts a plausible `bytes` payload. */
function findInner(b) {
  const out = [];
  for (const s of Object.keys(INNER)) {
    const needle = Buffer.from(s.slice(2), 'hex');
    let i = -1;
    while ((i = b.indexOf(needle, i + 1)) >= 0) {
      // A real inner call is the content of an ABI `bytes`: the 32 bytes before it are its length.
      if (i < 32) continue;
      const len = W(b, i - 32);
      if (len < 4n || len > BigInt(b.length - i) || (len - 4n) % 32n !== 0n) continue;
      const d = decodeInner(b, i, Number(len));
      if (d) out.push({ at: i, len: Number(len), sel: s, ...d });
    }
  }
  return out.sort((x, y) => x.at - y.at);
}

module.exports = { findInner, decodeInner, SELS, sel, W, A, H, isAddrWord };
