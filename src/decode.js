'use strict';
/**
 * Polymarket exchange calldata decoder: a pending transaction -> the trades it
 * will settle. Dependency-free. Two call formats share one Order struct:
 *
 *   0x3c2b4399  CTF Exchange / NegRisk CTF Exchange
 *     (bytes32 conditionId, Order taker, Order[] makers, uint256 takerFill,
 *      uint256[] makerFills, uint256 takerFee, uint256[] makerFees)
 *   0x0fb25ba4  ExchangeV3 (Protocol V2 markets)
 *     (Order taker, Order[] makers, uint256[] makerFills, uint256[] makerFees,
 *      uint256 takerFill, uint256 takerReceive, uint256 takerFee)
 *
 *   Order = (salt, maker, signer, tokenId, makerAmount, takerAmount, side,
 *            signatureType, timestamp, metadata, builder, bytes signature)
 *
 * A fill amount is denominated in that order's makerAmount unit: USDC for a
 * BUY (side 0), shares for a SELL (side 1). All amounts are 6-decimals.
 */
const { keccak256 } = require('./keccak');

const EXCHANGES = {
  '0xe111180000d2663c0091e4f400237545b87b996b': { name: 'ctf', sel: '0x3c2b4399' },
  '0xe2222d279d744050d28e00520010520000310f59': { name: 'negrisk', sel: '0x3c2b4399' },
  '0xe3333700ca9d93003f00f0f71f8515005f6c00aa': { name: 'v3', sel: '0x0fb25ba4' },
};

const ORDER_TYPE = 'Order(uint256 salt,address maker,address signer,uint256 tokenId,uint256 makerAmount,uint256 takerAmount,uint8 side,uint8 signatureType,uint256 timestamp,bytes32 metadata,bytes32 builder)';
const ORDER_TYPEHASH = keccak256(Buffer.from(ORDER_TYPE));
const DOMAIN_TYPEHASH = keccak256(Buffer.from('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));

const word = (n) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex');
function domainSeparator(name, version, contract) {
  return keccak256(Buffer.concat([
    DOMAIN_TYPEHASH, keccak256(Buffer.from(name)), keccak256(Buffer.from(version)),
    word(137), Buffer.from(contract.slice(2).padStart(64, '0'), 'hex'),
  ]));
}
const _domains = {};
function setDomain(contract, name, version) { _domains[contract.toLowerCase()] = domainSeparator(name, version, contract); }

class Reader {
  constructor(hex) { this.b = Buffer.from(hex, 'hex'); }
  w(off) {
    if (off < 0 || off + 32 > this.b.length) throw new Error('read past end at ' + off);
    return BigInt('0x' + this.b.subarray(off, off + 32).toString('hex'));
  }
  n(off) { const v = this.w(off); if (v > 0xffffffffn) throw new Error('offset/length too large at ' + off); return Number(v); }
  raw(off, len) { return this.b.subarray(off, off + len); }
}

function readOrder(r, at, contract) {
  const f = (i) => r.w(at + 32 * i);
  const addr = (i) => '0x' + r.raw(at + 32 * i + 12, 20).toString('hex');
  const side = f(6);
  if (side !== 0n && side !== 1n) throw new Error('bad side ' + side);
  const o = {
    salt: f(0), maker: addr(1), signer: addr(2), tokenId: f(3),
    makerAmount: f(4), takerAmount: f(5), side: side === 0n ? 'BUY' : 'SELL',
    signatureType: Number(f(7)), timestamp: f(8),
    metadata: '0x' + r.raw(at + 32 * 9, 32).toString('hex'),
    builder: '0x' + r.raw(at + 32 * 10, 32).toString('hex'),
  };
  const dom = _domains[contract];
  if (dom) {
    const structHash = keccak256(Buffer.concat([ORDER_TYPEHASH, r.raw(at, 32 * 11)]));
    o.orderHash = '0x' + keccak256(Buffer.concat([Buffer.from('1901', 'hex'), dom, structHash])).toString('hex');
  }
  o.structWords = r.raw(at, 32 * 11);
  return o;
}

function readOrderArray(r, at, contract) {
  const len = r.n(at);
  if (len > 500) throw new Error('implausible maker count ' + len);
  const out = [];
  for (let i = 0; i < len; i++) out.push(readOrder(r, at + 32 + r.n(at + 32 + 32 * i), contract));
  return out;
}
function readUintArray(r, at) {
  const len = r.n(at);
  if (len > 500) throw new Error('implausible array length ' + len);
  const out = [];
  for (let i = 0; i < len; i++) out.push(r.w(at + 32 + 32 * i));
  return out;
}

/** shares/usdc for one order filled by `fill` (in its makerAmount unit). */
function legOf(o, fill) {
  if (o.makerAmount === 0n) throw new Error('zero makerAmount');
  const taking = (fill * o.takerAmount) / o.makerAmount;
  return o.side === 'BUY' ? { usdc: fill, shares: taking, taking } : { usdc: taking, shares: fill, taking };
}

/**
 * @param {{to:string,input:string,hash?:string}} tx
 * @returns {null | object} null when the tx is not an exchange match call.
 * Throws on a recognised call that does not parse — never returns a partial trade.
 */
function decodeMatch(tx) {
  const to = (tx.to || '').toLowerCase();
  const ex = EXCHANGES[to];
  if (!ex || !tx.input || tx.input.slice(0, 10).toLowerCase() !== ex.sel) return null;
  const r = new Reader(tx.input.slice(10));
  let conditionId = null, taker, makers, makerFills, takerFill, takerReceive = null;
  if (ex.sel === '0x3c2b4399') {
    conditionId = '0x' + r.raw(0, 32).toString('hex');
    taker = readOrder(r, r.n(32), to);
    makers = readOrderArray(r, r.n(64), to);
    takerFill = r.w(96);
    makerFills = readUintArray(r, r.n(128));
  } else {
    taker = readOrder(r, r.n(0), to);
    makers = readOrderArray(r, r.n(32), to);
    makerFills = readUintArray(r, r.n(64));
    takerFill = r.w(128);
    takerReceive = r.w(160);
  }
  if (makers.length !== makerFills.length) throw new Error(`makers ${makers.length} != fills ${makerFills.length}`);
  if (makers.length === 0) return null;                 // a match call with no makers settles nothing

  const trades = [];
  let shares = 0n, takerUsdc = 0n;
  makers.forEach((o, i) => {
    const leg = legOf(o, makerFills[i]);
    shares += leg.shares;
    // Same side as the taker = a mint (both BUY) or a merge (both SELL): the two
    // legs sum to $1 per share. Opposite side = a plain swap of the same token.
    takerUsdc += o.side === taker.side ? leg.shares - leg.usdc : leg.usdc;
    trades.push({ role: 'maker', order: o, fill: makerFills[i], taking: leg.taking, shares: leg.shares, usdc: leg.usdc });
  });
  const tk = taker.side === 'BUY'
    ? { usdc: takerFill, shares: takerReceive !== null ? takerReceive : shares }
    : { usdc: takerReceive !== null ? takerReceive : takerUsdc, shares: takerFill };
  trades.push({ role: 'taker', order: taker, fill: takerFill, taking: taker.side === 'BUY' ? tk.shares : tk.usdc, shares: tk.shares, usdc: tk.usdc, derivedShares: shares, derivedUsdc: takerUsdc });
  return { txHash: tx.hash, exchange: to, exchangeName: ex.name, conditionId, takerWallet: taker.maker, trades };
}

module.exports = { decodeMatch, setDomain, domainSeparator, EXCHANGES, ORDER_TYPEHASH };
