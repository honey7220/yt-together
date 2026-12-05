const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_MEMBERS = 4; // 방 최대 인원의 상한 (방마다 더 작게 정할 수 있음)
// 영상 ID: 유튜브(11자) 또는 넷플릭스(숫자)
const VID_RE = /^([\w-]{11}|\d{5,12})$/;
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

const room_max_label = (c) => (rooms.get(c) ? rooms.get(c).max : MAX_MEMBERS);
function getRoom(code) {
  if (!rooms.has(code)) {
    rooms.set(code, { max: MAX_MEMBERS, videoId: null, playing: false, pos: 0, at: Date.now(), queue: [], chat: [], members: new Map(), seq: 0,
      hostToken: null, controlMode: 'all', perm: new Map(), banned: new Set() });
  }
  return rooms.get(code);
}
const curPos = (r) => (r.playing ? r.pos + (Date.now() - r.at) / 1000 : r.pos);

// 다른 사람에게 보내는 정보에는 token(비밀)을 절대 넣지 않는다
const pub = (m) => (m ? { id: m.id, name: m.name, color: m.color } : null);
const isHost = (r, m) => !!m && !!r.hostToken && m.token === r.hostToken;
const flagsOf = (r, m) => r.perm.get(m.token) || {};
const canControl = (r, m) => isHost(r, m) || (r.controlMode === 'all' && !flagsOf(r, m).locked);

function snapshot(r) {
  return {
    videoId: r.videoId,
    playing: r.playing,
    pos: curPos(r),
    queue: r.queue,
    controlMode: r.controlMode,
    members: [...r.members.values()].map((m) => ({
      id: m.id, name: m.name, color: m.color,
      host: isHost(r, m), muted: !!flagsOf(r, m).muted, locked: !!flagsOf(r, m).locked,
    })),
  };
}
function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(r, msg, except) {
  for (const ws of r.members.keys()) if (ws !== except) send(ws, msg);
}
function pushState(r, by, what) {
  broadcast(r, { t: 'state', state: snapshot(r), by: pub(by), what });
}
function sysChat(r, text) {
  const msg = { id: 'sys', name: '알림', color: '#8b93a5', text, at: Date.now(), system: true };
  r.chat.push(msg);
  if (r.chat.length > 60) r.chat.shift();
  broadcast(r, { t: 'chat', msg });
}
const CONTROL = new Set(['play', 'pause', 'seek', 'load', 'enqueue', 'dequeue', 'reorder', 'next']);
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
      // 방을 처음 만드는 사람이 최대 인원을 정할 수 있다 (1~4)
      if (room.members.size === 0 && Number.isInteger(m.max)) room.max = Math.min(Math.max(m.max, 1), MAX_MEMBERS);
      if (room.members.size >= room.max) {
        room = null;
        return send(ws, { t: 'error', msg: `이 방은 가득 찼어요 (최대 ${room_max_label(code)}명).`, full: true });
      }
      const token = String(m.token || '').slice(0, 64) || Math.random().toString(36).slice(2);
      if (room.banned.has(token)) {
        room = null;
        return send(ws, { t: 'error', msg: '이 방에서 강퇴되어 다시 들어올 수 없어요.', kicked: true });
      }
      const used = new Set([...room.members.values()].map((x) => x.color));
      const color = COLORS.find((c) => !used.has(c)) || COLORS[0];
      me = { id: ++room.seq + '-' + Math.random().toString(36).slice(2, 6), name: String(m.name || '손님').slice(0, 12), color, token };
      if (!room.hostToken) room.hostToken = token; // 방을 처음 만든 사람이 방장
      room.members.set(ws, me);
      send(ws, { t: 'welcome', you: pub(me), state: snapshot(room), chat: room.chat });
      broadcast(room, { t: 'state', state: snapshot(room), by: pub(me), what: isHost(room, me) ? '방장 입장' : '입장' }, ws);
      return;
    }
    if (!room) return;

    const r = room;
    if (CONTROL.has(m.t) && !canControl(r, me)) {
      return send(ws, { t: 'denied', msg: r.controlMode === 'host' && !isHost(r, me) ? '지금은 방장만 조작할 수 있어요.' : '방장이 내 조작을 제한했어요.' });
    }
    switch (m.t) {
      case 'play': r.pos = typeof m.pos === 'number' ? m.pos : curPos(r); r.playing = true; r.at = Date.now(); pushState(r, me, '재생'); break;
      case 'pause': r.pos = typeof m.pos === 'number' ? m.pos : curPos(r); r.playing = false; r.at = Date.now(); pushState(r, me, '일시정지'); break;
      case 'seek': r.pos = Math.max(0, Number(m.pos) || 0); r.at = Date.now(); pushState(r, me, '탐색'); break;
      case 'load': {
        if (!VID_RE.test(m.videoId || '')) return;
        r.videoId = m.videoId; r.pos = 0; r.playing = true; r.at = Date.now();
        pushState(r, me, '영상 재생'); break;
      }
      case 'enqueue': {
        if (!VID_RE.test(m.videoId || '')) return;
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
        if (flagsOf(r, me).muted && !isHost(r, me)) { send(ws, { t: 'denied', msg: '방장이 채팅을 금지했어요.' }); break; }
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
      case 'mode': {
        if (!isHost(r, me)) { send(ws, { t: 'denied', msg: '방장만 할 수 있어요.' }); break; }
        r.controlMode = m.mode === 'host' ? 'host' : 'all';
        sysChat(r, r.controlMode === 'host' ? '방장만 조작할 수 있게 바뀌었어요.' : '모두 조작할 수 있게 바뀌었어요.');
        pushState(r, me, r.controlMode === 'host' ? '방장만 조작' : '모두 조작'); break;
      }
      case 'mod': {
        if (!isHost(r, me)) { send(ws, { t: 'denied', msg: '방장만 할 수 있어요.' }); break; }
        let tws = null, target = null;
        for (const [w, mem] of r.members) if (mem.id === m.id) { tws = w; target = mem; }
        if (!target || target === me || target.token === me.token) break; // 자기 자신에게는 못 함
        const f = { ...flagsOf(r, target) };
        const n = target.name;
        if (m.action === 'mute' || m.action === 'unmute') {
          f.muted = m.action === 'mute'; r.perm.set(target.token, f);
          sysChat(r, f.muted ? `${n}님의 채팅이 금지되었어요.` : `${n}님의 채팅 금지가 풀렸어요.`);
          pushState(r, me, f.muted ? `${n} 채팅 금지` : `${n} 채팅 허용`);
        } else if (m.action === 'lock' || m.action === 'unlock') {
          f.locked = m.action === 'lock'; r.perm.set(target.token, f);
          sysChat(r, f.locked ? `${n}님의 조작이 금지되었어요.` : `${n}님의 조작 금지가 풀렸어요.`);
          pushState(r, me, f.locked ? `${n} 조작 금지` : `${n} 조작 허용`);
        } else if (m.action === 'kick') {
          r.banned.add(target.token);
          sysChat(r, `${n}님이 강퇴되었어요.`);
          send(tws, { t: 'kicked', msg: '방장에게 강퇴되었어요.' });
          try { tws.close(); } catch {}
        } else if (m.action === 'transfer') {
          r.hostToken = target.token; r.perm.delete(target.token);
          sysChat(r, `${n}님이 새 방장이 되었어요.`);
          pushState(r, me, `${n}에게 방장 위임`);
        }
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
      broadcast(room, { t: 'state', state: snapshot(room), by: pub(left), what: '퇴장' });
      broadcast(room, { t: 'cursor-gone', id: left.id });
    }
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`yt-together listening on :${PORT}`));
}
module.exports = { server };
