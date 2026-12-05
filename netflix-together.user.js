// ==UserScript==
// @name         넷플릭스 같이 보기 (아이패드용)
// @description  각자 자기 넷플릭스 화면에서 재생/일시정지/탐색을 맞추고 채팅, 대기열을 쓴다. 'netflix-together-page.user.js'와 함께 설치해야 한다.
// @version      1.0.0
// @match        https://www.netflix.com/*
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @connect      yt-together.onrender.com
// ==/UserScript==
// 넷플릭스 페이지에 붙는 패널(채팅/대기열/접속자/방장 기능)과 재생 동기화.
(() => {
  if (window.__ntContent) return;
  window.__ntContent = true;

  const DEFAULT_SERVER = 'https://yt-together.onrender.com';
  const ROOM_PREFIX = 'nf-';           // 유튜브 사이트의 방 코드와 섞이지 않게 붙이는 접두어
  const MAX_MEMBERS = 2;               // 이 확장으로 만드는 방의 최대 인원
  const NAV_KEY = 'nt-nav';            // 동기화 때문에 이동한 영상 (직접 고른 영상과 구분)

  // ---------- 설정 저장 (넷플릭스 페이지의 localStorage) ----------
  const LS = 'nt-cfg';
  const store = {
    get: () => Promise.resolve((() => { try { return JSON.parse(localStorage.getItem(LS) || '{}'); } catch { return {}; } })()),
    set: (o) => { try { const cur = JSON.parse(localStorage.getItem(LS) || '{}'); localStorage.setItem(LS, JSON.stringify({ ...cur, ...o })); } catch {} },
  };
  let cfg = {};

  // GM.xmlHttpRequest (Userscripts 앱이 제공). 페이지의 보안 정책(CSP)과 상관없이 서버에 요청할 수 있다.
  const GMX = (typeof GM_xmlhttpRequest === 'function') ? GM_xmlhttpRequest
    : (typeof GM !== 'undefined' && GM.xmlHttpRequest) ? GM.xmlHttpRequest.bind(GM) : null;

  // ---------- 상태 ----------
  let sid = null, session = 0, wanted = false, connected = false, retryTimer = null, hbTimer = null, sendChain = Promise.resolve();
  let me = null;                       // { id, name, color }
  let S = null;                        // 서버가 준 방 상태
  let chat = [];
  const pend = { seek: 0, play: 0, pause: 0 };   // 동기화가 일으킨 이벤트를 기다리는 표시 (만료 시각)
  let video = null, lastEventAt = 0;
  let lastWatchId = null, pendingNavId = null, lastVidSeen = undefined;
  let confirmKey = null, confirmTimer = null;

  const watchId = () => {
    const m = location.pathname.match(/^\/watch\/(\d+)/);
    return m ? m[1] : null;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (t) => {
    t = Math.max(0, Math.floor(t));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  };
  function parseTitleId(text) {
    text = String(text || '').trim();
    let m = text.match(/netflix\.com\/(?:[a-z-]+\/)?(?:watch|title)\/(\d{5,12})/i);
    if (m) return m[1];
    m = text.match(/[?&]jbv=(\d{5,12})/);
    if (m) return m[1];
    m = text.match(/^\d{5,12}$/);
    return m ? m[0] : null;
  }

  // ---------- 서버 연결 (HTTP 롱폴링) ----------
  const base = () => (cfg.server || DEFAULT_SERVER).replace(/^ws/, 'http').replace(/\/+$/, '');
  function req(method, path, body, timeout) {
    return new Promise((resolve, reject) => {
      if (!GMX) return reject(new Error('GM.xmlHttpRequest를 쓸 수 없어요 (스크립트 권한 확인)'));
      GMX({
        method, url: base() + path, timeout,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        data: body ? JSON.stringify(body) : undefined,
        onload: (r) => { let j = null; try { j = JSON.parse(r.responseText); } catch {} resolve({ status: r.status, json: j }); },
        onerror: () => reject(new Error('network')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }
  async function connect() {
    wanted = true;
    clearTimeout(retryTimer);
    const my = ++session;
    setStatus('서버에 연결하는 중… (처음엔 최대 1분 걸릴 수 있어요)');
    try {
      const r = await req('POST', '/api/join', { room: ROOM_PREFIX + cfg.room, name: cfg.name, token: cfg.token, max: MAX_MEMBERS }, 70000);
      if (my !== session) return;
      if (!r.json || !r.json.sid) throw new Error('join failed');
      sid = r.json.sid; connected = true;
      clearInterval(hbTimer);
      hbTimer = setInterval(() => send({ t: 'ping' }), 20000);
      poll(my);
    } catch (e) {
      if (my !== session) return;
      connected = false; setStatus('연결하지 못했어요. 다시 시도하는 중…'); scheduleRetry();
    }
  }
  async function poll(my) {
    while (wanted && my === session) {
      try {
        const r = await req('GET', '/api/poll?sid=' + sid + '&_=' + Date.now(), null, 35000);
        if (my !== session) return;
        if (r.status === 404) throw new Error('gone');
        ((r.json && r.json.msgs) || []).forEach((d) => { if (my === session) onServer(d); });
      } catch (e) {
        if (my !== session) return;
        connected = false; setStatus('연결이 끊겼어요. 다시 연결하는 중…'); render(); scheduleRetry(); return;
      }
    }
  }
  function scheduleRetry() {
    if (!wanted) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, 3000);
  }
  function disconnect() {
    wanted = false; session++;
    clearTimeout(retryTimer); clearInterval(hbTimer);
    if (sid) req('POST', '/api/leave?sid=' + sid, {}, 5000).catch(() => {});
    sid = null; connected = false; S = null; me = null; chat = [];
  }
  function send(obj) {
    if (!sid || !connected) return;
    const s = sid;
    sendChain = sendChain.then(() => req('POST', '/api/send?sid=' + s, obj, 15000)).catch(() => {});   // 보낸 순서를 지킨다
  }

  // ---------- 서버 메시지 ----------
  function onServer(d) {
    switch (d.t) {
      case 'welcome':
        me = d.you; S = d.state; chat = d.chat || [];
        setStatus('');
        handleState(S, null, '', true);
        render();
        break;
      case 'state':
        S = d.state;
        if (d.what && d.by && d.by.id !== (me && me.id)) toast(`${d.by.name} · ${d.what}`);
        handleState(S, d.by, d.what, false);
        render();
        break;
      case 'pong':
        S = d.state;
        driftCorrect(S);
        break;
      case 'chat':
        chat.push(d.msg); if (chat.length > 60) chat.shift();
        renderChat();
        if (!openState && !d.msg.system) toast(`${d.msg.name}: ${d.msg.text}`);
        break;
      case 'denied': toast(d.msg); break;
      case 'error':
        toast(d.msg); setStatus(d.msg);
        if (d.full || d.kicked) { wanted = false; cfg.joined = false; store.set({ joined: false }); }
        render(); break;
      case 'kicked':
        toast(d.msg); wanted = false; cfg.joined = false; store.set({ joined: false });
        disconnect(); render(); break;
      case 'cursor': case 'cursor-gone': break;
    }
  }

  // ---------- 재생 동기화 ----------
  function handleState(st, by, what, isWelcome) {
    const cur = watchId();
    const vid = st.videoId;
    const changed = vid !== lastVidSeen;
    lastVidSeen = vid;

    if (!vid) {
      // 방에 영상이 없는데 내가 영상을 보고 있으면, 그 영상으로 방을 시작한다
      if (cur && isWelcome) send({ t: 'load', videoId: cur });
      pendingNavId = null;
      return;
    }
    if (vid !== cur) {
      if (cur || !isWelcome) {
        if (isWelcome || changed) return navigate(vid);
      }
      pendingNavId = vid;   // 넷플릭스 시청 화면이 아니면 버튼으로 안내
      return;
    }
    pendingNavId = null;
    applyPlayback(st);
  }
  function navigate(vid) {
    try { sessionStorage.setItem(NAV_KEY, vid); } catch {}
    location.href = `https://www.netflix.com/watch/${vid}`;
  }
  // 내가 일으킨 재생 변화는 서버로 다시 보내지 않도록, 해당 이벤트 한 번만 무시한다
  const expect = (k) => { pend[k] = Date.now() + 4000; };
  const consume = (k) => { if (pend[k] > Date.now()) { pend[k] = 0; return true; } return false; };
  function page(cmd, ms) {
    window.postMessage({ src: 'nt-content', cmd, ms, id: Math.random() }, '*');
  }
  function applyPlayback(st) {
    waitVideo((v) => {
      const target = st.pos;
      if (Math.abs(v.currentTime - target) > 1.5) { expect('seek'); page('seek', target * 1000); }
      if (st.playing && v.paused) { expect('play'); page('play'); v.play && v.play().catch(() => {}); }
      if (!st.playing && !v.paused) { expect('pause'); page('pause'); v.pause(); }
    });
  }
  function driftCorrect(st) {
    if (!st || !st.playing || watchId() !== st.videoId || !video) return;
    if (Math.abs(video.currentTime - st.pos) > 3) { expect('seek'); page('seek', st.pos * 1000); }
  }
  function waitVideo(cb, tries = 80) {
    const v = document.querySelector('video');
    if (v && v.readyState >= 1) return cb(v);
    if (tries > 0) setTimeout(() => waitVideo(cb, tries - 1), 250);
  }

  // 내가 직접 한 조작을 방 전체에 보낸다
  function bindVideo(v) {
    if (video === v) return;
    video = v;
    const guard = () => !connected || !S || watchId() !== S.videoId;
    v.addEventListener('play', () => { if (consume('play') || guard() || Date.now() - lastEventAt < 400) return; send({ t: 'play', pos: v.currentTime }); });
    v.addEventListener('pause', () => { if (consume('pause') || guard() || Date.now() - lastEventAt < 400 || v.ended) return; send({ t: 'pause', pos: v.currentTime }); });
    v.addEventListener('seeked', () => { if (consume('seek') || guard()) return; lastEventAt = Date.now(); send({ t: 'seek', pos: v.currentTime }); });
    v.addEventListener('ended', () => { if (!connected || !S) return; send({ t: 'ended', videoId: watchId() }); });
  }
  setInterval(() => {
    const v = document.querySelector('video');
    if (v) bindVideo(v);
    // 주소가 바뀌었는지 확인 (넷플릭스는 화면 전환 없이 주소만 바뀌기도 한다)
    const cur = watchId();
    if (cur !== lastWatchId) {
      const prev = lastWatchId; lastWatchId = cur;
      let navTarget = null; try { navTarget = sessionStorage.getItem(NAV_KEY); } catch {}
      if (cur && navTarget === cur) { try { sessionStorage.removeItem(NAV_KEY); } catch {} }
      else if (cur && connected && prev !== undefined) {
        // 내가 새 영상을 골랐다면(다음 회차 자동 재생 포함) 잠시 뒤에도 방과 다를 때만 방에 알린다
        setTimeout(() => {
          if (watchId() === cur && connected && S && S.videoId !== cur) send({ t: 'load', videoId: cur });
        }, 1500);
      }
      render();
    }
  }, 1000);

  // ---------- 패널 UI ----------
  let host, root, openState = true;
  const CSS = `
  :host{all:initial}
  *{box-sizing:border-box;font-family:-apple-system,"Segoe UI","Malgun Gothic",sans-serif}
  .tab{position:fixed;right:0;border-radius:10px 0 0 10px;top:45%;width:46px;height:70px;border-radius:12px 0 0 12px;border:0;background:#e50914;color:#fff;font-size:18px;cursor:pointer;z-index:3;opacity:.85}
  .tab:hover{opacity:1}
  .panel{position:fixed;right:0;top:0;bottom:0;width:310px;background:rgba(18,19,24,.94);color:#e8eaf0;display:flex;flex-direction:column;font-size:13px;border-left:1px solid #2a2d38;z-index:2}
  .panel.hide{display:none}
  .head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #2a2d38}
  .head b{flex:1;font-size:14px}
  .x{background:none;border:0;color:#9aa1b2;cursor:pointer;font-size:18px;padding:4px 8px}
  .sec{padding:8px 12px;border-bottom:1px solid #2a2d38}
  .sec h4{margin:0 0 6px;font-size:11px;color:#8b93a5;letter-spacing:.04em;font-weight:600}
  .scroll{flex:1;overflow:auto;min-height:0;display:flex;flex-direction:column}
  .chatbox{flex:1;min-height:90px;overflow:auto;padding:8px 12px}
  .msg{margin:0 0 6px;line-height:1.35;word-break:break-word}
  .msg b{margin-right:6px}.msg.sys{color:#8b93a5;font-style:italic}
  input,button.b{font:inherit}
  input{font-size:16px!important}  /* iOS는 16px 미만 입력칸을 누르면 화면을 확대한다 */
  input[type=text],input:not([type]){width:100%;padding:7px 9px;border-radius:7px;border:1px solid #343848;background:#1c1e27;color:#e8eaf0;outline:none}
  input:focus{border-color:#e50914}
  .b{border:0;border-radius:7px;background:#2a2d3a;color:#e8eaf0;padding:6px 9px;cursor:pointer}
  .b:hover{background:#363a4b}.b.red{background:#e50914}.b.red:hover{background:#f6121d}
  .b.sm{padding:6px 9px;font-size:13px}
  .row{display:flex;gap:6px;align-items:center}
  .row>.grow{flex:1;min-width:0}
  .mem{display:flex;align-items:center;gap:5px;margin:4px 0}
  .dot{width:9px;height:9px;border-radius:50%;flex:none}
  .mem .n{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .q{display:flex;align-items:center;gap:5px;margin:4px 0}
  .q .t{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .muted{color:#8b93a5}.warn{color:#f5a623}
  .toast{position:fixed;left:50%;top:18px;transform:translateX(-50%);background:rgba(18,19,24,.92);color:#fff;padding:8px 14px;border-radius:999px;font-size:13px;z-index:5;pointer-events:none;transition:opacity .25s;max-width:70vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .form{padding:14px 12px;display:flex;flex-direction:column;gap:8px}
  label{font-size:12px;color:#9aa1b2}
  details summary{cursor:pointer;color:#8b93a5;font-size:12px}
  `;

  function build() {
    host = document.createElement('div');
    host.id = 'nt-root';
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>
      <button class="tab" id="tab" title="같이 보기 열기/닫기" style="pointer-events:auto">🎬</button>
      <div class="panel" id="panel" style="pointer-events:auto"></div>
      <div class="toast" id="toast" style="opacity:0"></div>`;
    // 넷플릭스 단축키(스페이스, F, M, 방향키 등)가 채팅 입력과 섞이지 않게 한다
    for (const ev of ['keydown', 'keyup', 'keypress']) host.addEventListener(ev, (e) => e.stopPropagation());
    root.getElementById('tab').onclick = () => setOpen(!openState);
    attach();
    document.addEventListener('fullscreenchange', attach);
    document.addEventListener('webkitfullscreenchange', attach);
  }
  function attach() {
    const parent = document.fullscreenElement || document.webkitFullscreenElement || document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
  }
  function setOpen(v) {
    openState = v; store.set({ open: v });
    root.getElementById('panel').classList.toggle('hide', !v);
    placeTab();
  }
  // 패널이 열려 있으면 탭 버튼을 패널 왼쪽에 둬서 내용이 가려지지 않게 한다
  function placeTab() { const t = root.getElementById('tab'); if (t) t.style.right = openState ? '310px' : '0'; }
  let toastTimer;
  function toast(text) {
    if (!root) return;
    const t = root.getElementById('toast');
    t.textContent = text; t.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.opacity = '0'; }, 2600);
  }
  let statusText = '';
  function setStatus(s) { statusText = s; const el = root && root.getElementById('status'); if (el) el.textContent = s; }

  const $ = (id) => root.getElementById(id);
  const amHost = () => !!(S && me && S.members.some((x) => x.id === me.id && x.host));

  function render() {
    if (!root) return;
    const panel = $('panel');
    panel.classList.toggle('hide', !openState);
    placeTab();
    if (!cfg.joined) return renderJoin(panel);
    // 다시 그리는 동안 입력 중이던 글이 지워지지 않게 보관한다
    const keep = ['qurl', 'qname', 'chatin'].map((id) => { const el = root.getElementById(id); return el ? [id, el.value, root.activeElement === el] : null; }).filter(Boolean);
    const mem = S ? S.members : [];
    const cur = watchId();
    const hostMode = amHost();
    panel.innerHTML = `
      <div class="head"><b>🎬 같이 보기</b><span class="muted">${esc(cfg.room)} · ${mem.length}/${MAX_MEMBERS}</span><button class="x" id="leave" title="방 나가기">⏻</button><button class="x" id="close" title="접기">✕</button></div>
      <div class="scroll">
      ${statusText ? `<div class="sec warn" id="status">${esc(statusText)}</div>` : '<div id="status"></div>'}
      <div class="sec"><h4>지금 영상</h4>${nowPlaying(cur)}</div>
      <div class="sec"><h4>접속자${hostMode ? ' · 방장 메뉴' : ''}</h4>${mem.map((m) => memberRow(m, hostMode)).join('') || '<span class="muted">연결 중…</span>'}
        ${hostMode ? `<div class="row" style="margin-top:6px"><span class="muted grow">조작 권한</span><button class="b sm" id="mode">${S.controlMode === 'host' ? '방장만' : '모두'}</button></div>` : ''}</div>
      <div class="sec"><h4>대기열 (${S ? S.queue.length : 0})</h4>${queueRows()}
        <div class="row" style="margin-top:6px"><input id="qurl" class="grow" placeholder="넷플릭스 링크 붙여넣기" /></div>
        <div class="row" style="margin-top:6px"><input id="qname" class="grow" placeholder="제목 (선택)" /></div>
        <div class="row" style="margin-top:6px"><button class="b red grow" id="qplay">바로 재생</button><button class="b grow" id="qadd">대기열에 추가</button><button class="b" id="qnext" title="다음 영상">⏭</button></div></div>
      <div class="sec" style="border:0;padding-bottom:0"><h4>채팅</h4></div>
      <div class="chatbox" id="chatbox"></div>
      </div>
      <div class="sec" style="border-top:1px solid #2a2d38;border-bottom:0"><div class="row"><input id="chatin" class="grow" maxlength="300" placeholder="${me && S && S.members.find((x) => x.id === me.id && x.muted) ? '채팅이 금지되었어요' : '메시지 입력 후 Enter'}" ${me && S && S.members.find((x) => x.id === me.id && x.muted) ? 'disabled' : ''}/></div></div>`;
    bindPanel();
    renderChat();
    for (const [id, val, focused] of keep) { const el = root.getElementById(id); if (el && !el.disabled) { el.value = val; if (focused) el.focus(); } }
  }
  function nowPlaying(cur) {
    if (!S || !S.videoId) return '<span class="muted">아직 없어요. 넷플릭스에서 영상을 틀면 여기에 같이 반영돼요.</span>';
    const q = `Netflix #${esc(S.videoId)}`;
    const sync = cur === S.videoId
      ? `<div class="muted">${S.playing ? '▶ 재생 중' : '⏸ 일시정지'} · ${fmt(S.pos)}</div>`
      : `<div class="warn">다른 영상을 보고 있어요.</div><button class="b red" id="gonav" style="margin-top:6px">함께 보는 영상으로 이동</button>`;
    return `<div>${q}</div>${sync}`;
  }
  function memberRow(m, hostMode) {
    const isMe = me && m.id === me.id;
    const flags = (m.host ? '👑' : '') + (m.muted ? '🔇' : '') + (m.locked ? '🔒' : '');
    let btns = '';
    if (hostMode && !isMe) {
      const ck = (a) => (confirmKey === a + m.id ? '정말?' : null);
      btns = `<button class="b sm" data-mod="${m.muted ? 'unmute' : 'mute'}" data-id="${esc(m.id)}" title="채팅 금지/허용">${m.muted ? '🔊' : '🔇'}</button>
              <button class="b sm" data-mod="${m.locked ? 'unlock' : 'lock'}" data-id="${esc(m.id)}" title="조작 금지/허용">${m.locked ? '🔓' : '🔒'}</button>
              <button class="b sm" data-mod="transfer" data-id="${esc(m.id)}" title="방장 넘기기">${ck('transfer') || '👑'}</button>
              <button class="b sm" data-mod="kick" data-id="${esc(m.id)}" title="강퇴">${ck('kick') || '🚪'}</button>`;
    }
    return `<div class="mem"><span class="dot" style="background:${esc(m.color)}"></span><span class="n">${esc(m.name)}${isMe ? ' (나)' : ''} ${flags}</span>${btns}</div>`;
  }
  function queueRows() {
    if (!S || !S.queue.length) return '<div class="muted">비어 있어요</div>';
    return S.queue.map((q, i) => `<div class="q"><span class="t" title="${esc(q.title || '')}">${i + 1}. ${esc(q.title || 'Netflix #' + q.videoId)} <span class="muted">· ${esc(q.by)}</span></span>
      <button class="b sm" data-up="${esc(q.qid)}" data-i="${i}" ${i === 0 ? 'disabled' : ''}>▲</button>
      <button class="b sm" data-down="${esc(q.qid)}" data-i="${i}" ${i === S.queue.length - 1 ? 'disabled' : ''}>▼</button>
      <button class="b sm" data-del="${esc(q.qid)}">✕</button></div>`).join('');
  }
  function renderChat() {
    const box = root && $('chatbox');
    if (!box) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.innerHTML = chat.map((m) => m.system
      ? `<div class="msg sys">${esc(m.text)}</div>`
      : `<div class="msg"><b style="color:${esc(m.color)}">${esc(m.name)}</b>${esc(m.text)}</div>`).join('');
    if (atBottom) box.scrollTop = box.scrollHeight;
  }
  function bindPanel() {
    const on = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
    on('close', () => setOpen(false));
    on('leave', () => { cfg.joined = false; store.set({ joined: false }); disconnect(); render(); });
    on('gonav', () => pendingNavId ? navigate(pendingNavId) : S && S.videoId && navigate(S.videoId));
    on('mode', () => send({ t: 'mode', mode: S.controlMode === 'host' ? 'all' : 'host' }));
    on('qnext', () => send({ t: 'next' }));
    const add = (play) => {
      const id = parseTitleId($('qurl').value);
      if (!id) return toast('넷플릭스 영상 링크(netflix.com/watch/숫자)를 붙여넣어 주세요.');
      const title = $('qname').value.trim();
      send({ t: play ? 'load' : 'enqueue', videoId: id, title });
      $('qurl').value = ''; $('qname').value = '';
    };
    on('qplay', () => add(true));
    on('qadd', () => add(false));
    $('qurl').onkeydown = (e) => { if (e.key === 'Enter') add(false); };
    $('chatin').onkeydown = (e) => {
      if (e.key === 'Enter' && e.target.value.trim()) { send({ t: 'chat', text: e.target.value }); e.target.value = ''; }
    };
    root.querySelectorAll('[data-up]').forEach((b) => (b.onclick = () => send({ t: 'reorder', qid: b.dataset.up, to: +b.dataset.i - 1 })));
    root.querySelectorAll('[data-down]').forEach((b) => (b.onclick = () => send({ t: 'reorder', qid: b.dataset.down, to: +b.dataset.i + 1 })));
    root.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => send({ t: 'dequeue', qid: b.dataset.del })));
    root.querySelectorAll('[data-mod]').forEach((b) => (b.onclick = () => {
      const action = b.dataset.mod, id = b.dataset.id;
      if (action === 'kick' || action === 'transfer') {          // 실수 방지: 한 번 더 눌러야 실행
        if (confirmKey !== action + id) {
          confirmKey = action + id; clearTimeout(confirmTimer);
          confirmTimer = setTimeout(() => { confirmKey = null; render(); }, 3000);
          return render();
        }
        confirmKey = null;
      }
      send({ t: 'mod', action, id });
    }));
  }
  function renderJoin(panel) {
    panel.innerHTML = `
      <div class="head"><b>🎬 넷플릭스 같이 보기</b><button class="x" id="close" title="접기">✕</button></div>
      <div class="form">
        <div class="muted">두 사람이 같은 방 코드로 들어오면, 각자 자기 넷플릭스 화면에서 재생이 맞춰져요.</div>
        <label>내 이름</label><input id="jname" maxlength="12" value="${esc(cfg.name || '')}" placeholder="예: 민수" />
        <label>방 코드 (둘이 똑같이)</label><input id="jroom" maxlength="20" value="${esc(cfg.room || '')}" placeholder="예: our-movie" />
        <button class="b red" id="join">입장</button>
        <div id="status" class="warn">${esc(statusText)}</div>
        <details><summary>고급 설정</summary><label>서버 주소</label><input id="jserver" value="${esc(cfg.server || DEFAULT_SERVER)}" /></details>
      </div>`;
    $('close').onclick = () => setOpen(false);
    $('join').onclick = doJoin;
    $('jroom').onkeydown = (e) => { if (e.key === 'Enter') doJoin(); };
  }
  function doJoin() {
    const name = $('jname').value.trim().slice(0, 12), room = $('jroom').value.trim().toLowerCase().replace(/[^a-z0-9가-힣-]/g, '');
    if (!name || !room) return setStatus('이름과 방 코드를 입력해 주세요.');
    cfg.name = name; cfg.room = room; cfg.server = $('jserver').value.trim() || DEFAULT_SERVER; cfg.joined = true;
    store.set({ name, room, server: cfg.server, joined: true });
    lastVidSeen = undefined;
    render(); connect();
  }

  // ---------- 시작 ----------
  (async () => {
    cfg = await store.get();
    if (!cfg.token) { cfg.token = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)) + ''; store.set({ token: cfg.token }); }
    openState = cfg.open !== false;
    lastWatchId = watchId();
    build();
    render();
    if (cfg.joined && cfg.room) connect();
  })();
})();
