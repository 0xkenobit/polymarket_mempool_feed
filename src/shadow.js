'use strict';
/**
 * Shadow client: connects to the local feed the way a PolyNode client
 * does (subscribe fills + settlements for a wallet list, ping every 10 s) and
 * records every frame with its receive time. Trades nothing.
 *
 * usage: node shadow.js <wallets-file> <out.ndjson> [ws-port]
 */
const net = require('net'), crypto = require('crypto'), fs = require('fs');
const [walletFile, outFile, port] = [process.argv[2], process.argv[3], Number(process.argv[4] || 18900)];
const wallets = fs.readFileSync(walletFile, 'utf8').split('\n').map((s) => s.trim().toLowerCase()).filter((s) => /^0x[0-9a-f]{40}$/.test(s));
const out = fs.createWriteStream(outFile, { flags: 'a' });
const log = (...a) => console.log(new Date().toISOString(), ...a);
let lastEventAt = 0;

function frame(text) {
  const p = Buffer.from(text), mask = crypto.randomBytes(4);
  let head;
  if (p.length < 126) head = Buffer.from([0x81, 0x80 | p.length]);
  else if (p.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 0x80 | 126; head.writeUInt16BE(p.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(p.length), 2); }
  const body = Buffer.from(p); for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

function connect() {
  const s = net.connect(port, '127.0.0.1');
  let buf = Buffer.alloc(0), up = false, lastPong = Date.now(), timers = [];
  const send = (o) => s.write(frame(JSON.stringify(o)));
  s.on('connect', () => s.write(`GET /ws?key=shadow HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
  s.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    if (!up) {
      const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      if (!buf.subarray(0, i).toString().startsWith('HTTP/1.1 101')) { log('handshake refused'); return s.destroy(); }
      buf = buf.subarray(i + 4); up = true; log('connected, wallets', wallets.length);
      const since = lastEventAt ? { since: lastEventAt } : {};
      send({ action: 'subscribe', type: 'fills', filters: { wallets, snapshot_count: 200, ...since } });
      send({ action: 'subscribe', type: 'settlements', filters: { wallets, status: 'all', snapshot_count: 200, ...since } });
      send({ action: 'subscribe', type: 'wallets', filters: { wallets, status: 'all', snapshot_count: 200, ...since } });
      timers.push(setInterval(() => send({ action: 'ping' }), 10000));
      timers.push(setInterval(() => { if (Date.now() - lastPong > 40000) { log('no pong for 40s - reconnecting'); s.destroy(); } }, 2000));
    }
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) return;
      const op = buf[0] & 0x0f, payload = buf.subarray(off, off + len); buf = buf.subarray(off + len);
      if (op === 0x8) return s.destroy();
      if (op !== 0x1) continue;
      const text = payload.toString('utf8');
      if (text === '{"type":"pong"}') { lastPong = Date.now(); continue; }
      const now = Date.now();
      let m; try { m = JSON.parse(text); } catch { continue; }
      if (m.type === 'event' || m.type === 'settlement') lastEventAt = now;
      out.write(JSON.stringify({ recv: now, frame: m }) + '\n');
    }
  });
  const down = () => { timers.forEach(clearInterval); timers = []; setTimeout(connect, 2000); };
  s.on('close', down); s.on('error', () => {});
}
connect();
