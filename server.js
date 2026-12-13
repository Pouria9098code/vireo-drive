// Vireo Drive multiplayer relay: serves index.html and relays car states between players in the same room.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PER_ROOM = 16;
const INDEX = path.join(__dirname, 'index.html');

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
  if (url === '/' || url === '/index.html') {
    fs.readFile(INDEX, (err, data) => {
      if (err) { res.writeHead(500); res.end('index.html missing'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(data);
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ server, maxPayload: 4096 });
const rooms = new Map();            // room name -> Map(id -> client)
let nextId = 1;

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>&"']/g, '').trim().slice(0, n);

wss.on('connection', ws => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  let me = null;

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'join' && !me) {
      const roomName = clean(m.room, 20) || 'main';
      let room = rooms.get(roomName); if (!room) rooms.set(roomName, room = new Map());
      if (room.size >= MAX_PER_ROOM) { send(ws, { t: 'full' }); ws.close(); return; }
      let name = clean(m.name, 14) || 'Player';
      const taken = new Set([...room.values()].map(c => c.name));
      if (taken.has(name)) { let i = 2; while (taken.has(name + i)) i++; name += i; }
      me = { id: nextId++, name, ws, room, roomName };
      send(ws, { t: 'welcome', id: me.id, name, peers: [...room.values()].map(c => ({ id: c.id, name: c.name })) });
      for (const c of room.values()) send(c.ws, { t: 'join', id: me.id, name });
      room.set(me.id, me);
      return;
    }
    if (!me) return;
    if (m.t === 's' && Array.isArray(m.p) && m.p.length <= 24) {
      const out = JSON.stringify({ t: 's', id: me.id, p: m.p });
      for (const c of me.room.values()) if (c !== me && c.ws.readyState === 1) c.ws.send(out);
    } else if (m.t === 'chat') {
      const text = clean(m.text, 120); if (!text) return;
      const out = JSON.stringify({ t: 'chat', id: me.id, name: me.name, text });
      for (const c of me.room.values()) if (c.ws.readyState === 1) c.ws.send(out);
    }
  });

  ws.on('close', () => {
    if (!me) return;
    me.room.delete(me.id);
    for (const c of me.room.values()) send(c.ws, { t: 'leave', id: me.id });
    if (!me.room.size) rooms.delete(me.roomName);
  });
  ws.on('error', () => {});
});

// drop dead connections
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} }
}, 20000);

server.listen(PORT, () => console.log('Vireo Drive server on :' + PORT));
