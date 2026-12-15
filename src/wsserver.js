'use strict';
/**
 * Minimal RFC 6455 WebSocket server (text frames only, no extensions).
 * Dependency-free on purpose: this process is meant to run beside a live
 * trading system and should not pull packages onto its host.
 */
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 4 * 1024 * 1024;

class Conn extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket; this.url = req.url; this.open = true;
    this.buf = Buffer.alloc(0); this.parts = [];
    socket.setNoDelay(true);
    socket.on('data', (c) => this._data(c));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }
  _closed() { if (this.open) { this.open = false; this.emit('close'); } }
  _data(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; const big = this.buf.readBigUInt64BE(2); if (big > BigInt(MAX_MESSAGE)) return this.close(1009); len = Number(big); off = 10; }
      if (!masked) return this.close(1002);          // clients MUST mask
      if (len > MAX_MESSAGE) return this.close(1009);
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      if (op === 0x8) { this._frame(0x8, payload.subarray(0, 2)); this.socket.end(); return this._closed(); }
      if (op === 0x9) { this._frame(0xA, payload); continue; }
      if (op === 0xA) continue;
      if (op === 0x1 || op === 0x0) {
        this.parts.push(payload);
        if (fin) { const text = Buffer.concat(this.parts).toString('utf8'); this.parts = []; this.emit('message', text); }
        continue;
      }
      return this.close(1003);                       // binary and unknown opcodes are not supported
    }
  }
  _frame(op, payload) {
    if (!this.open || this.socket.destroyed) return false;
    const n = payload.length;
    let head;
    if (n < 126) head = Buffer.from([0x80 | op, n]);
    else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(n, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    return this.socket.write(Buffer.concat([head, payload]));
  }
  send(text) { return this._frame(0x1, Buffer.from(text, 'utf8')); }
  close(code = 1000) { const b = Buffer.alloc(2); b.writeUInt16BE(code); this._frame(0x8, b); this.socket.end(); this._closed(); }
}

const ALLOW_FROM = new Set((process.env.FEED_ALLOW_FROM || '127.0.0.1').split(',').map((x) => x.trim()).filter(Boolean));

/** @returns {http.Server} emits 'connection' (Conn) */
function createServer({ host = '127.0.0.1', port, onHttp }) {
  const onRequest = (req, res) => {
    if (onHttp) return onHttp(req, res);
    res.writeHead(426); res.end('websocket only');
  };
  const onUpgrade = (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    server.emit('wsconnection', new Conn(socket, req));
  };
  const server = http.createServer(onRequest);
  server.on('upgrade', onUpgrade);
  server.listen(port, host);
  // Extra listening addresses (FEED_EXTRA_HOSTS, comma separated), e.g. a private
  // (VPN) address so a consumer on another host can connect. Never '*' or 0.0.0.0. An address that
  // is not up yet (VPN down at boot) is retried every 30 s and never stops the server.
  for (const h of (process.env.FEED_EXTRA_HOSTS || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    if (h === '0.0.0.0' || h === '::' || h === '*') { console.error(`wsserver: refusing to listen on ${h}`); continue; }
    const extra = http.createServer(onRequest);
    // Only the listed source addresses may connect on an extra address (FEED_ALLOW_FROM).
    extra.on('connection', (sock) => {
      const from = (sock.remoteAddress || '').replace(/^::ffff:/, '');
      if (!ALLOW_FROM.has(from)) { console.error(`${new Date().toISOString()} wsserver: refused ${from} on ${h}:${port}`); sock.destroy(); }
    });
    extra.on('upgrade', onUpgrade);
    extra.on('listening', () => console.log(`${new Date().toISOString()} wsserver: also listening on ${h}:${port}`));
    extra.on('error', (e) => { console.error(`${new Date().toISOString()} wsserver: ${h}:${port} ${e.code || e.message} - retry in 30s`); setTimeout(() => extra.listen(port, h), 30000).unref(); });
    extra.listen(port, h);
  }
  return server;
}

module.exports = { createServer };
