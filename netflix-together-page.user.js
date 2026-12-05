// ==UserScript==
// @name         넷플릭스 같이 보기 - 페이지 연결 (아이패드용)
// @description  넷플릭스 플레이어에 시간 이동(seek)을 전달하는 작은 스크립트. 'netflix-together.user.js'와 함께 설치해야 한다.
// @version      1.0.0
// @match        https://www.netflix.com/*
// @noframes
// @run-at       document-start
// @inject-into  page
// ==/UserScript==
// 넷플릭스 페이지 안(MAIN world)에서 실행된다. 넷플릭스는 video.currentTime을 직접 바꾸면
// 오류(M7375 등)가 나서, 자체 플레이어 API로 시간을 이동해야 한다.
(() => {
  if (window.__ntInject) return;
  window.__ntInject = true;

  function getPlayer() {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = vp.getAllPlayerSessionIds();
      const id = ids.find((i) => i.startsWith('watch-')) || ids[0];
      return id ? vp.getVideoPlayerBySessionId(id) : null;
    } catch (e) { return null; }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.src !== 'nt-content') return;
    const { cmd, ms, id } = ev.data;
    let ok = false;
    const p = getPlayer();
    try {
      if (cmd === 'seek' && p) { p.seek(Math.max(0, Math.round(ms))); ok = true; }
      else if (cmd === 'play' && p) { p.play(); ok = true; }
      else if (cmd === 'pause' && p) { p.pause(); ok = true; }
    } catch (e) { ok = false; }
    window.postMessage({ src: 'nt-page', id, cmd, ok }, '*');
  });
})();
