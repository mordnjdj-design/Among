'use strict';
// سيرفر ريلاي خفيف للعبة: غرف بايدي + نقل الحزم بين الهوست واللاعبين (WebSocket بدون أي مكتبات)
// التشغيل: node server.js   (المنفذ من متغير PORT أو 8080)
const http = require('http');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const MAX_PLAYERS = 32;
const MAX_PAYLOAD = 1 << 16;
const BACKPRESSURE = 64 * 1024;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms = new Map();

function frame(opcode, payload) {
  const len = payload.length;
  let h;
  if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
  else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  h[0] = 0x80 | opcode;
  return Buffer.concat([h, payload]);
}

function makeCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 5; i++) c += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
}

class Client {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.fragOp = 0;
    this.room = null;
    this.id = 0;
    this.isHost = false;
    this.alive = true;
    this.closed = false;
    socket.on('data', (d) => this.onData(d));
    socket.on('close', () => this.onClose());
    socket.on('error', () => this.kill());
  }

  kill() { this.socket.destroy(); this.onClose(); }

  raw(buf) { if (!this.closed && this.socket.writable) this.socket.write(buf); }
  json(obj) { this.raw(frame(1, Buffer.from(JSON.stringify(obj)))); }

  onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_PAYLOAD)) return this.kill();
        len = Number(big); off = 10;
      }
      if (len > MAX_PAYLOAD || !masked) return this.kill();
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this.onFrame(fin, op, data);
      if (this.closed) return;
    }
  }

  onFrame(fin, op, data) {
    if (op === 8) { this.raw(frame(8, data.subarray(0, 2))); this.socket.end(); return; }
    if (op === 9) { this.raw(frame(10, data)); return; }
    if (op === 10) { this.alive = true; return; }
    this.alive = true;
    if (op === 1 || op === 2) {
      if (fin) return this.dispatch(op, data);
      this.fragOp = op; this.frag = [data]; return;
    }
    if (op === 0 && this.frag) {
      this.frag.push(data);
      if (fin) { const all = Buffer.concat(this.frag); this.frag = null; this.dispatch(this.fragOp, all); }
    }
  }

  dispatch(op, data) {
    if (op === 1) {
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch (e) { return; }
      this.control(msg);
    } else {
      this.binary(data);
    }
  }

  control(msg) {
    if (this.room) return;
    if (msg.t === 'create') {
      const code = makeCode();
      const room = { code, host: this, clients: new Map(), nextId: 2 };
      rooms.set(code, room);
      this.room = room; this.id = 1; this.isHost = true;
      this.json({ t: 'created', room: code, id: 1 });
    } else if (msg.t === 'join') {
      const code = String(msg.room || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return this.json({ t: 'error', code: 'no_room' });
      if (room.clients.size + 1 >= MAX_PLAYERS) return this.json({ t: 'error', code: 'full' });
      this.room = room; this.id = room.nextId++;
      room.clients.set(this.id, this);
      this.json({ t: 'joined', room: code, id: this.id });
      room.host.json({ t: 'peer_in', id: this.id });
    }
  }

  // الصيغة: [هدف/مرسل int32 LE][وضع الإرسال u8][البيانات]
  binary(data) {
    const room = this.room;
    if (!room || data.length < 5) return;
    const mode = data[4];
    const out = Buffer.allocUnsafe(data.length);
    data.copy(out, 0);
    if (!this.isHost) {
      out.writeInt32LE(this.id, 0);
      send(room.host, frame(2, out), mode);
      return;
    }
    const target = data.readInt32LE(0);
    out.writeInt32LE(1, 0);
    const f = frame(2, out);
    if (target > 0) {
      const c = room.clients.get(target);
      if (c) send(c, f, mode);
    } else {
      for (const [id, c] of room.clients) if (target === 0 || id !== -target) send(c, f, mode);
    }
  }

  onClose() {
    if (this.closed) return;
    this.closed = true;
    const room = this.room;
    if (!room) return;
    if (this.isHost) {
      rooms.delete(room.code);
      for (const c of room.clients.values()) { c.json({ t: 'closed' }); c.socket.end(); }
    } else {
      room.clients.delete(this.id);
      room.host.json({ t: 'peer_out', id: this.id });
    }
  }
}

function send(client, f, mode) {
  if (client.closed) return;
  if (mode !== 2 && client.socket.writableLength > BACKPRESSURE) return; // الحزم غير المضمونة تُهمل لو الاتصال مزدحم
  client.raw(f);
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('skeld relay ok, rooms: ' + rooms.size + '\n');
});

server.on('upgrade', (req, socket, head) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 20000);
  const c = new Client(socket);
  if (head && head.length) c.onData(head);
  c.connected = true;
});

const clientsOf = () => {
  const all = [];
  for (const r of rooms.values()) { all.push(r.host); for (const c of r.clients.values()) all.push(c); }
  return all;
};

setInterval(() => {
  for (const c of clientsOf()) {
    if (!c.alive) { c.kill(); continue; }
    c.alive = false;
    c.raw(frame(9, Buffer.alloc(0)));
  }
}, 15000);

if (require.main === module) {
  server.listen(PORT, () => console.log('relay listening on ' + PORT));
}
module.exports = { server, rooms };
