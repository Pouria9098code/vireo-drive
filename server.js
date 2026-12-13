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
  if (url === '/admin' || url.startsWith('/admin/api/')) { adminRoute(req, res, url); return; }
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

const crypto = require('crypto');
const ADMIN_KEY = process.env.ADMIN_KEY || '';
function keyOk(k) {
  if (!ADMIN_KEY || typeof k !== 'string') return false;
  const a = crypto.createHash('sha256').update(k).digest(), b = crypto.createHash('sha256').update(ADMIN_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}
const ADMIN_PAGE = `<!doctype html><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1"><title>Vireo admin</title>
<style>body{font:15px sans-serif;background:#10161b;color:#eef;max-width:640px;margin:20px auto;padding:0 14px}table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid #345;text-align:left}button{padding:6px 12px;border:0;border-radius:6px;background:#e5484d;color:#fff;cursor:pointer}input{padding:7px;border-radius:6px;border:1px solid #456;background:#0a0f13;color:#fff}</style>
<h2>Vireo Drive – players</h2><p><input id=k type=password placeholder="Admin key"> <button style="background:#2a9d8f" onclick="load()">Open</button> <button onclick="kick('all')">Kick everyone</button></p><table id=t></table>
<script>
const q=new URLSearchParams(location.search);const K=document.getElementById('k');K.value=q.get('key')||sessionStorage.k||'';
async function load(){sessionStorage.k=K.value;const r=await fetch('/admin/api/list?key='+encodeURIComponent(K.value));if(!r.ok){t.innerHTML='<tr><td>Wrong key</td></tr>';return}
const d=await r.json();t.innerHTML='<tr><th>Room<th>Name<th>ID<th></tr>'+d.map(p=>'<tr><td>'+p.room+'<td>'+p.name+'<td>'+p.id+'<td><button onclick="kick('+p.id+')">Kick</button></tr>').join('')||'<tr><td>Nobody online</td></tr>'}
async function kick(id){await fetch('/admin/api/kick?key='+encodeURIComponent(K.value)+'&id='+id,{method:'POST'});load()}
if(K.value)load();setInterval(()=>{if(K.value)load()},5000);
</script>`;
function adminRoute(req, res, url) {
  const u = new URL(req.url, 'http://x'), key = u.searchParams.get('key') || '';
  if (url === '/admin') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(ADMIN_PAGE); return; }
  if (!keyOk(key)) { res.writeHead(403); res.end('forbidden'); return; }
  if (url === '/admin/api/list') {
    const out = []; for (const [rn, room] of rooms) for (const c of room.values()) out.push({ id: c.id, name: c.name, room: rn });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(out)); return;
  }
  if (url === '/admin/api/kick' && req.method === 'POST') {
    const id = u.searchParams.get('id');
    for (const room of rooms.values()) for (const c of room.values()) if (id === 'all' || String(c.id) === id) { send(c.ws, { t: 'kicked' }); setTimeout(() => { try { c.ws.close(); } catch (e) {} }, 200); }
    res.writeHead(200); res.end('ok'); return;
  }
  res.writeHead(404); res.end('not found');
}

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
}, 10000);

server.listen(PORT, () => console.log('Vireo Drive server on :' + PORT));
