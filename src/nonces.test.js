'use strict';
// node nonces.test.js   — the block-followed confirmed counts (nonces.js)
const assert = require('assert');
const { ChainNonces } = require('./nonces');
const EX = '0xe111180000d2663c0091e4f400237545b87b996b', A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), OTHER = '0x' + 'c'.repeat(40);
const hex = (n) => '0x' + n.toString(16);

function world() {
  const w = { t: 1_800_000_000_000, blocks: new Map(), head: 100, fail: false, seen: [] };
  w.add = (n, txs, { parent, ts } = {}) => w.blocks.set(n, { number: hex(n), hash: 'h' + n, parentHash: parent || 'h' + (n - 1), timestamp: hex(Math.floor((ts || w.t) / 1000)), transactions: txs.map(([from, to, nonce]) => ({ from, to, nonce: hex(nonce) })) });
  w.rpc = async (m, p) => {
    if (w.fail) return null;
    if (m === 'eth_blockNumber') return hex(w.head);
    if (m === 'eth_getBlockByNumber') return w.blocks.get(parseInt(p[0], 16)) || null;
    return null;
  };
  w.cn = new ChainNonces({ rpc: w.rpc, exchanges: { [EX]: 1 }, onSender: (ex, from) => w.seen.push(ex + '|' + from), now: () => w.t });
  return w;
}

let finished = false;
process.on('exit', () => { if (!finished) { console.error('FAILED: the test stopped before its last check (a promise never settled)'); process.exitCode = 1; } });
(async () => {
  // 1. unknown sender; learned from an exchange transaction; other destinations of a KNOWN sender move its count
  let w = world();
  w.add(100, [[A, EX, 10], [B, OTHER, 5]]);
  await w.cn.tick();
  assert.strictEqual(w.cn.check(B, 5), 'unknown', 'a sender that never called an exchange is not tracked');
  assert.strictEqual(w.cn.check(A, 10), 'stale', 'the mined nonce itself is stale');
  assert.strictEqual(w.cn.check(A, 11), 'fresh');
  assert.deepStrictEqual(w.seen, [EX + '|' + A]);
  w.add(101, [[A, OTHER, 11], [A, OTHER, 12]]);
  await w.cn.tick();
  assert.strictEqual(w.cn.check(A, 12), 'stale', 'a known sender is followed to any destination');
  assert.strictEqual(w.cn.check(A, 13), 'fresh');
  assert.strictEqual(w.cn.check(A, 13 + 2001), 'unknown', 'far ahead is not vouched for');

  // 2. the follower falls behind by the block's own timestamp: lower bound only
  w.t += 13000;
  assert.strictEqual(w.cn.check(A, 13), 'unknown', 'no fresh verdict when the last block read is old');
  assert.strictEqual(w.cn.check(A, 12), 'stale', 'a lower bound still proves stale');
  w.add(102, []); await w.cn.tick();
  assert.strictEqual(w.cn.check(A, 13), 'fresh', 'current again once a recent block is read');

  // 3. failed reads do not advance and do not vouch
  w.fail = true; w.add(103, [[A, EX, 13]]); await w.cn.tick();
  assert.strictEqual(w.cn.last, 102);
  w.fail = false; await w.cn.tick();
  assert.strictEqual(w.cn.last, 103); assert.strictEqual(w.cn.check(A, 13), 'stale');

  // 4. a block whose parent is not the block before it: nothing learned earlier is proof any more
  w.add(104, [[B, EX, 7]], { parent: 'other-branch' }); await w.cn.tick();
  assert.strictEqual(w.cn.stats.reorgs, 1);
  assert.strictEqual(w.cn.check(A, 14), 'unknown', 'entry from before the break cannot say fresh');
  assert.strictEqual(w.cn.check(A, 13), 'stale');
  assert.strictEqual(w.cn.check(B, 8), 'fresh', 'learned after the break');
  w.add(105, [[A, EX, 9]]); await w.cn.tick();
  assert.strictEqual(w.cn.check(A, 10), 'fresh', 'learned again after the break, from the block own nonce');

  // 5. a wrong block, or one that lists hashes, is a failed read
  w.blocks.set(106, { ...w.blocks.get(105) }); await w.cn.tick();
  assert.strictEqual(w.cn.last, 105, 'a block with another number is refused');
  w.blocks.set(106, { number: hex(106), hash: 'h106', parentHash: 'h105', timestamp: hex(w.t / 1000 | 0), transactions: ['0xabc'] }); await w.cn.tick();
  assert.strictEqual(w.cn.last, 105, 'a block of hashes is refused');

  // 6. stuck for two minutes: start again at the tip, and nothing held is proof
  w.blocks.delete(106); w.t += 121000; w.head = 500; w.add(500, []); await w.cn.tick();
  assert.strictEqual(w.cn.stats.resyncs, 1); assert.strictEqual(w.cn.last, 500);
  assert.strictEqual(w.cn.check(A, 10), 'unknown');
  assert.strictEqual(w.cn.check(A, 9), 'stale');

  // 8. a read that never answers must not freeze the follower (2026-12-09: it did, for 17 hours)
  {
    const h = world(); h.add(100, [[A, EX, 1]]);
    let hang = true;
    const cn = new ChainNonces({ rpc: (m, p) => (hang ? new Promise(() => {}) : h.rpc(m, p)), exchanges: { [EX]: 1 }, now: () => h.t, readMs: 30 });
    await cn.tick();
    assert.strictEqual(cn.busy, false, 'tick ends although the read never answered');
    assert.strictEqual(cn.last, null);
    hang = false; await cn.tick();
    assert.strictEqual(cn.last, 100, 'the next tick works');
  }

  // 7. start: nothing is read before the tip
  w = world(); w.add(99, [[A, EX, 1]]); w.add(100, []); await w.cn.tick();
  assert.strictEqual(w.cn.check(A, 0), 'unknown', 'history before the start is not replayed');
  finished = true;
  console.log('nonces: all checks passed');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
