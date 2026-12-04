const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_MEMBERS = 4;
const INDEX = path.join(__dirname, 'index.html');
const COLORS = ['#ff5a5f', '#2bb673', '#3b82f6', '#f5a623'];

const server = http.createServer((req, res) => {
  // 보안: index.html 한 파일만 제공 (server.js 등 다른 파일은 노출하지 않음)
  fs.readFile(INDEX, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

/** rooms: code -> { videoId, playing, pos, at, queue[], members: Map<ws, {id,name,color}> } */
const rooms = new Map();

function getRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, { videoId: null, playing: false, pos: 0, at: Date.now(), queue: [], chat: [], members: new Map(), seq: 0 });
  }
  return rooms.get(code);
}
const curPos = (r) => (r.playing ? r.pos + (Date.now() - r.at) / 1000 : r.pos);

function snapshot(r) {
  return {
    videoId: r.videoId,
    playing: r.playing,
    pos: curPos(r),
    queue: r.queue,
    members: [...r.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color })),
  };
}
function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(r, msg, except) {
  for (const ws of r.members.keys()) if (ws !== except) send(ws, msg);
}
function pushState(r, by, what) {
  broadcast(r, { t: 'state', state: snapshot(r), by, what });
}
function loadNext(r) {
  const next = r.queue.shift();
  if (next) { r.videoId = next.videoId; r.pos = 0; r.playing = true; }
  else { r.playing = false; r.pos = 0; }
  r.at = Date.now();
  return next;
}

wss.on('connection', (ws) => {
  let room = null, code = null, me = null;

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'join') {
      code = String(m.room || '').toLowerCase().replace(/[^a-z0-9가-힣-]/g, '').slice(0, 24);
      if (!code) return send(ws, { t: 'error', msg: '방 코드가 올바르지 않아요.' });
      room = getRoom(code);
      if (room.members.size >= MAX_MEMBERS) {
        room = null;
        return send(ws, { t: 'error', msg: `이 방은 가득 찼어요 (최대 ${MAX_MEMBERS}명).`, full: true });
      }
      const used = new Set([...room.members.values()].map((x) => x.color));
      const color = COLORS.find((c) => !used.has(c)) || COLORS[0];
      me = { id: ++room.seq + '-' + Math.random().toString(36).slice(2, 6), name: String(m.name || '손님').slice(0, 12), color };
      room.members.set(ws, me);
      send(ws, { t: 'welcome', you: me, state: snapshot(room), chat: room.chat });
      broadcast(room, { t: 'state', state: snapshot(room), by: me, what: '입장' }, ws);
      return;
    }
    if (!room) return;

    const r = room;
    switch (m.t) {
      case 'play': r.pos = typeof m.pos === 'number' ? m.pos : curPos(r); r.playing = true; r.at = Date.now(); pushState(r, me, '재생'); break;
      case 'pause': r.pos = typeof m.pos === 'number' ? m.pos : curPos(r); r.playing = false; r.at = Date.now(); pushState(r, me, '일시정지'); break;
      case 'seek': r.pos = Math.max(0, Number(m.pos) || 0); r.at = Date.now(); pushState(r, me, '탐색'); break;
      case 'load': {
        if (!/^[\w-]{11}$/.test(m.videoId || '')) return;
        r.videoId = m.videoId; r.pos = 0; r.playing = true; r.at = Date.now();
        pushState(r, me, '영상 재생'); break;
      }
      case 'enqueue': {
        if (!/^[\w-]{11}$/.test(m.videoId || '')) return;
        if (r.queue.length >= 50) return;
        const item = { qid: Math.random().toString(36).slice(2, 8), videoId: m.videoId, title: String(m.title || '').slice(0, 100), by: me.name };
        if (!r.videoId) { r.videoId = item.videoId; r.pos = 0; r.playing = true; r.at = Date.now(); }
        else r.queue.push(item);
        pushState(r, me, '대기열 추가'); break;
      }
      case 'dequeue': r.queue = r.queue.filter((q) => q.qid !== m.qid); pushState(r, me, '대기열 삭제'); break;
      case 'reorder': {
        const i = r.queue.findIndex((q) => q.qid === m.qid);
        if (i < 0) break;
        const to = Math.min(Math.max(parseInt(m.to, 10) || 0, 0), r.queue.length - 1);
        if (to === i) break;
        const [item] = r.queue.splice(i, 1);
        r.queue.splice(to, 0, item);
        pushState(r, me, '대기열 순서 변경'); break;
      }
      case 'next': loadNext(r); pushState(r, me, '다음 영상'); break;
      case 'ended':
        // 여러 명이 동시에 보내도 한 번만 처리
        if (m.videoId === r.videoId && r.playing) { loadNext(r); pushState(r, null, '다음 영상'); }
        break;
      case 'chat': {
        const text = String(m.text || '').trim().slice(0, 300);
        const now = Date.now();
        if (!text || now - (me.lastChat || 0) < 300) break; // 도배 방지
        me.lastChat = now;
        const msg = { id: me.id, name: me.name, color: me.color, text, at: now };
        r.chat.push(msg);
        if (r.chat.length > 60) r.chat.shift();
        broadcast(r, { t: 'chat', msg });
        break;
      }
      case 'cursor':
        broadcast(r, { t: 'cursor', id: me.id, x: m.x, y: m.y }, ws); break;
      case 'ping': send(ws, { t: 'pong', state: snapshot(r) }); break;
    }
  });

  ws.on('close', () => {
    if (!room) return;
    const left = me;
    room.members.delete(ws);
    if (room.members.size === 0) {
      const r = room, c = code;
      setTimeout(() => { if (rooms.get(c) === r && r.members.size === 0) rooms.delete(c); }, 10 * 60 * 1000);
    } else {
      broadcast(room, { t: 'state', state: snapshot(room), by: left, what: '퇴장' });
      broadcast(room, { t: 'cursor-gone', id: left.id });
    }
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`yt-together listening on :${PORT}`));
}
module.exports = { server };
