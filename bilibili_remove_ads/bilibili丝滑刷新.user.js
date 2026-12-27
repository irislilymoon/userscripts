// ==UserScript==
// @name         Bilibili 首页丝滑预加载
// @namespace    https://local.userscripts/bilibili-smooth
// @version      2.1.3
// @description  B 站首页提前预加载：跟踪 feed 请求在飞状态实现无空转接力加载，维护视口下方充足的真实内容缓冲；加载哨兵移出网格流，不占位、不干扰原生滚动触发。
// @match        https://www.bilibili.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // 目标：让视口下方始终保持约 TARGET_AHEAD 像素的真实视频内容（骨架区不计入）
  const TARGET_AHEAD_PX = 7000;
  // 未进入预取窗口时，剩余真实内容超过该值则不触发；超过 DISARM_AHEAD 退出（迟滞回差）
  const ENTER_AHEAD_PX = 5600;
  const DISARM_AHEAD_PX = 7600;
  // 在飞请求为 0 时的最小接力间隔（避开 200ms 节流窗口的相位冲突）
  const IDLE_RETRY_MS = 100;
  const SETTLE_DELAY_MS = 60;
  // 慢网/风控容错：超过该时间无任何真实内容增长且仍有在飞请求也照样等待，不空刷事件
  const NO_GROWTH_LIMIT_MS = 4000;
  const PAUSE_COOLDOWN_MS = 1500;

  const STYLE_ID = 'bili-smooth-style';
  const ACTIVE_CLASS = 'bili-smooth-armed';
  window.__biliSmoothV = '2.1.3';

  // 让哨兵脱离网格流（不占格子、不挤压卡片），默认放在视口下方远处不触发 B 站判定；
  // armed 时贴到视口底部（bottom≈innerHeight），B 站原生 scroll 判定条件即成立；
  // visibility:hidden 保留矩形（display:none 会导致 rect 全 0 被 B 站跳过）。同时关闭滚动锚定避免隐藏广告时跳动。
  const STYLE_TEXT = `
html { overflow-anchor: none !important; }
html body .container.is-version8 > .load-more-anchor {
  position: fixed !important;
  top: auto !important;
  bottom: -2000px !important;
  left: 0 !important;
  width: 1px !important;
  height: 1px !important;
  margin: 0 !important;
  transform: none !important;
  visibility: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
  z-index: -1 !important;
}
html body .container.is-version8 > .load-more-anchor.${ACTIVE_CLASS} {
  bottom: 0 !important;
}
`;

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = STYLE_TEXT;
    parent.appendChild(st);
  }

  injectStyle();

  // ==================== 跟踪 feed 请求在飞数 ====================
  let feedInFlight = 0;
  let lastFeedDoneAt = 0;
  const FEED_RE = /\/index\/top\/feed\/rcmd/;
  let settleTimer = 0;

  function scheduleSettleCheck() {
    lastFeedDoneAt = Date.now();
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = 0;
      check(true);
    }, SETTLE_DELAY_MS);
  }

  // fetch 钩子（B 站主请求库使用 fetch）
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const isFeed = FEED_RE.test(url);
    if (!isFeed) return origFetch.apply(this, arguments);
    feedInFlight++;
    const p = origFetch.apply(this, arguments);
    p.then(
      (resp) => {
        // 等正文完整下载后再释放“在飞”标记，避免响应头刚到就误判请求结束
        if (resp && typeof resp.clone === 'function') {
          try {
            resp.clone().text().then(
              () => { feedInFlight = Math.max(0, feedInFlight - 1); scheduleSettleCheck(); },
              () => { feedInFlight = Math.max(0, feedInFlight - 1); scheduleSettleCheck(); }
            );
          } catch (e) {
            feedInFlight = Math.max(0, feedInFlight - 1);
            scheduleSettleCheck();
          }
        } else {
          feedInFlight = Math.max(0, feedInFlight - 1);
          scheduleSettleCheck();
        }
        return resp;
      },
      (err) => {
        feedInFlight = Math.max(0, feedInFlight - 1);
        scheduleSettleCheck();
        throw err;
      }
    );
    return p;
  };
  }

  // XHR 兜底
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__biliIsFeed = FEED_RE.test(String(url || ''));
    if (this.__biliIsFeed) {
      feedInFlight++;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        feedInFlight = Math.max(0, feedInFlight - 1);
        scheduleSettleCheck();
      };
      this.addEventListener('loadend', finish);
      this.addEventListener('error', finish);
      this.addEventListener('abort', finish);
    }
    return origOpen.apply(this, arguments);
  };

  // ==================== 真实内容缓冲测量 ====================
  function isHome() {
    const p = location.pathname;
    return p === '/' || p === '/index.html';
  }

  function measureContentEnd() {
    const grid = document.querySelector('.container.is-version8');
    if (!grid) return { endY: 0, grid: null };
    const kids = grid.children;
    let maxBottom = 0;
    let found = 0;
    for (let i = kids.length - 1; i >= 0 && found < 40; i--) {
      const el = kids[i];
      if (!el || el.nodeType !== 1) continue;
      const cls = typeof el.className === 'string' ? el.className : '';
      if (cls.indexOf('floor-single-card') !== -1 || cls.indexOf('load-more-anchor') !== -1 || cls.indexOf('recommended-swipe') !== -1) continue;
      if (el.querySelector('.bili-video-card__skeleton')) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 10) continue;
      const bottom = r.bottom + window.scrollY;
      if (bottom > maxBottom) maxBottom = bottom;
      found++;
    }
    return { endY: maxBottom, grid };
  }

  let armed = false;
  let lastDispatchAt = 0;
  let lastGrowthAt = 0;
  let bestContentEnd = 0;
  let lastGrid = null;
  let pauseUntil = 0;

  function setArmed(anchor, next) {
    if (armed === next) return;
    armed = next;
    anchor.classList.toggle(ACTIVE_CLASS, next);
  }

  function check(force) {
    if (!isHome() || document.hidden) return;
    const now = Date.now();
    const anchor = document.querySelector('.container.is-version8 > .load-more-anchor');
    if (!anchor) return;

    const { endY, grid } = measureContentEnd();
    if (!endY) return;

    if (grid !== lastGrid || endY < bestContentEnd - 400) {
      lastGrid = grid;
      bestContentEnd = endY;
      lastGrowthAt = now;
      pauseUntil = 0;
    }

    const ahead = endY - (window.scrollY + window.innerHeight);
    if (!armed && ahead <= ENTER_AHEAD_PX) setArmed(anchor, true);
    else if (armed && ahead >= DISARM_AHEAD_PX) setArmed(anchor, false);

    if (!armed) {
      pauseUntil = 0;
      return;
    }

    // 在飞请求未完成时不派发（避免被 pe 丢弃造成空转）；force 来自请求完成回调，稍后由下次检查接手
    if (feedInFlight > 0) return;
    if (!force && now - lastDispatchAt < IDLE_RETRY_MS) return;
    if (now < pauseUntil) return;

    if (endY > bestContentEnd + 40) {
      bestContentEnd = endY;
      lastGrowthAt = now;
    } else if (now - lastGrowthAt > NO_GROWTH_LIMIT_MS) {
      // 长时间无任何新内容（到底或风控）：短暂冷却后再尝试
      pauseUntil = now + PAUSE_COOLDOWN_MS;
      lastGrowthAt = now;
      return;
    }

    lastDispatchAt = now;
    window.dispatchEvent(new Event('scroll'));
  }

  window.__biliSmoothDebug = () => {
    const { endY } = measureContentEnd();
    return { armed, feedInFlight, endY: Math.round(endY), ahead: Math.round(endY - (window.scrollY + window.innerHeight)), y: Math.round(window.scrollY), docH: document.documentElement.scrollHeight, bestContentEnd: Math.round(bestContentEnd), pauseLeft: Math.max(0, Math.round(pauseUntil - Date.now())), hidden: document.hidden };
  };

  window.addEventListener('scroll', () => check(false), { passive: true });
  setInterval(() => check(false), IDLE_RETRY_MS);

  function initPrefill() {
    injectStyle();
    [250, 700, 1300].forEach((ms) => setTimeout(() => check(true), ms));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPrefill, { once: true });
  } else {
    initPrefill();
  }
})();
