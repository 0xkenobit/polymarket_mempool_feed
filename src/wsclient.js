'use strict';
/**
 * Minimal RFC 6455 client (ws:// and wss://), no packages. Text frames only,
 * fragmented messages reassembled, protocol pings answered.
 *
 *   const c = connect('wss://host/path', { onOpen, onMessage(text), onClose(reason) });
 *   c.send(text); c.close();
 */
const net = require('net'), tls = require('tls'), crypto = require('crypto');

function encode(text, opcode = 0x1) {
  const p = Buffer.from(text), mask = crypto.randomBytes(4);
  let head;
  if (p.length < 126) head = Buffer.from([0x80 | opcode, 0x80 | p.length]);
  else if (p.length < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(p.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(p.length), 2); }
  const body = Buffer.from(p); for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

function connect(url, { onOpen, onMessage, onClose, headers = {} } = {}) {
  const u = new URL(url), secure = u.protocol === 'wss:';
  const port = Number(u.port) || (secure ? 443 : 80);
  const s = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect(port, u.hostname);
  let buf = Buffer.alloc(0), up = false, closed = false, parts = [];
  const done = (why) => { if (closed) return; closed = true; s.destroy(); if (onClose) onClose(why); };
  const api = { open: false, send: (t) => { if (api.open) s.write(encode(t)); }, close: () => done('closed by us') };
  s.setTimeout(60000, () => done('socket idle 60s'));
  s.on(secure ? 'secureConnect' : 'connect', () => {
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    s.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
  });
  s.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    if (!up) {
      const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      const head = buf.subarray(0, i).toString();
      if (!head.startsWith('HTTP/1.1 101')) return done('handshake refused: ' + head.split('\r\n')[0]);
      buf = buf.subarray(i + 4); up = true; api.open = true; if (onOpen) onOpen();
    }
    for (;;) {
      if (buf.length < 2) return;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, payload = buf.subarray(off, off + len); buf = buf.subarray(off + len);
      if (op === 0x8) return done('server closed ' + (payload.length >= 2 ? payload.readUInt16BE(0) : ''));
      if (op === 0x9) { s.write(encode(payload, 0xA)); continue; }
      if (op === 0xA) continue;
      parts.push(Buffer.from(payload));
      if (!fin) continue;
      const text = Buffer.concat(parts).toString('utf8'); parts = [];
      try { if (onMessage) onMessage(text); } catch (e) { /* a consumer error must not kill the socket */ }
    }
  });
  s.on('close', () => { api.open = false; done('socket closed'); });
  s.on('error', (e) => { api.open = false; done('socket error: ' + e.message); });
  return api;
}

module.exports = { connect };
