// ==UserScript==
// @name         Bilibili 去广告与推广（整合重构版）
// @namespace    http://tampermonkey.net/
// @version      2.2.0
// @description  整合去除首页瀑布流广告卡、推广板块楼层、详情页广告与小火箭推广、固定悬浮广告，并拦截 B 站 AdGuard/AdBlock 灰色占位样式与检测提示；修复去楼层后的网格错位。单独使用或与 AdGuard/AdBlock 同时启用均生效。
// @match        https://www.bilibili.com/*
// @match        https://search.bilibili.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const HIDE_CLASS = 'bili-clean-hidden';
  const AD_WORDS = new Set(['广告', '推广', '赞助']);
  // 广告/小火箭 SVG path 特征片段
  const AD_PATH_KEYS = ['M16.9122', 'M6.079 13.1514', '11.2743 1.00196'];

  // 固定隐藏的基础样式：只针对明确的广告/推广容器
  const BASE_CSS = `
html body .header-channel-fixed,
html body .adblock-tips,
html body .extension-tips-v2,
html body .floor-single-card,
html body .video-card-ad-small,
html body .video-page-special-card-small,
html body #slide_ad,
html body .slide-ad-exp,
html body .ad-report,
html body .fixed-card,
html body .fixed-card-inner,
html body .palette-button-adcard,
html body .video-resource-list,
html body .video-resource-card,
html body > .adcard,
html body .${HIDE_CLASS} {
  display: none !important;
}
/* 去楼层后统一所有 grid 子项顶部对齐、自然高度，消除跨行轮播造成的第6张卡下沉 */
html body .container.is-version8 {
  align-items: start !important;
}
html body .container.is-version8 > * {
  align-self: start !important;
  margin-top: 0 !important;
  margin-bottom: 0 !important;
}
html body .container.is-version8 > .bili-feed-card,
html body .container.is-version8 > .feed-card {
  height: auto !important;
}
`;

  // JS 内联强制隐藏的固定广告/提示节点（绕过站点或广告插件的 display !important 优先级竞争）
  const INLINE_HIDE_SELECTOR =
    '.adblock-tips, .extension-tips-v2, #slide_ad, .slide-ad-exp, .ad-report, ' +
    '.video-card-ad-small, .video-page-special-card-small, .fixed-card, .fixed-card-inner, .palette-button-adcard, ' +
    '.video-resource-list, .video-resource-card';

  window.__biliCleanV = '2.2.0';

  function ensureStyle() {
    if (document.getElementById('bili-clean-style')) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const style = document.createElement('style');
    style.id = 'bili-clean-style';
    style.textContent = BASE_CSS;
    parent.appendChild(style);
  }

  // 内联 display:none !important，标记节点属性避免重复写样式
  function hideInline(el) {
    if (!el || el.nodeType !== 1 || el.__biliCleanDone) return;
    el.__biliCleanDone = true;
    if (!el.classList.contains(HIDE_CLASS)) el.classList.add(HIDE_CLASS);
    el.style.setProperty('display', 'none', 'important');
  }

  // 拦截 B 站注入的随机类名反广告遮罩样式（伪元素绘制“该内容被AdGuard/AdBlock类插件屏蔽”灰色块）
  // 同时记下随机类名，用于定位被替换成空遮罩的广告卡片容器
  const nagClasses = new Set();
  function disableAntiAdblockStyles() {
    const styles = document.querySelectorAll('style');
    for (let i = 0; i < styles.length; i++) {
      const st = styles[i];
      if (st.id === 'bili-clean-style' || st.disabled) continue;
      const txt = st.textContent || '';
      if (txt.indexOf('插件屏蔽') !== -1 && txt.indexOf('content') !== -1) {
        st.disabled = true;
        const clsRe = /\.([a-z0-9]{6,24})/gi;
        let m;
        while ((m = clsRe.exec(txt)) !== null) {
          if (m[1].indexOf('bili-') !== 0) nagClasses.add(m[1]);
        }
      }
    }
    // 命中随机类的遮罩：隐藏其所在的整张卡片/grid 子项，消除空占位
    if (nagClasses.size) {
      const clsList = Array.from(nagClasses);
      const selector = clsList.map((c) => '.' + c).join(',');
      const marked = document.querySelectorAll(selector);
      for (let i = 0; i < marked.length; i++) {
        const el = marked[i];
        if (el.closest('.recommended-swipe')) {
          hideInline(el); // 轮播内的遮罩只隐藏自身
          continue;
        }
        const gridItem = el.closest('.container.is-version8 > .feed-card, .container.is-version8 > .bili-feed-card');
        hideInline(gridItem || el.closest('.bili-video-card') || el);
      }
    }
  }

  function hasCmLinkWithText(root) {
    const links = root.querySelectorAll('a[href*="cm.bilibili.com"]');
    for (let i = 0; i < links.length; i++) {
      const a = links[i];
      // 排除 B 站反广告诱饵（无文本、data-target-url="**"）
      const dt = a.getAttribute('data-target-url') || '';
      if (dt === '**' || !a.textContent.trim()) continue;
      return true;
    }
    return false;
  }

  // 仅排除明确的空文本诱饵，用于详情页卡片（详情页广告链接可能无内联文本但带封面）
  function hasRealAdLink(root) {
    const links = root.querySelectorAll('a[href*="cm.bilibili.com"]');
    for (let i = 0; i < links.length; i++) {
      if ((links[i].getAttribute('data-target-url') || '') !== '**') return true;
    }
    return false;
  }

  function hasAdLabel(root) {
    const nodes = root.querySelectorAll('.bili-video-card__stats--ad, .bili-video-card__info--ad, .bili-video-card__stats--text, .badge-text');
    for (let i = 0; i < nodes.length; i++) {
      if (AD_WORDS.has(nodes[i].textContent.trim())) return true;
    }
    return false;
  }

  function hasAdSvg(root) {
    const paths = root.querySelectorAll('svg path[d]');
    for (let i = 0; i < paths.length; i++) {
      const d = paths[i].getAttribute('d') || '';
      for (let j = 0; j < AD_PATH_KEYS.length; j++) {
        if (d.indexOf(AD_PATH_KEYS[j]) !== -1) return true;
      }
    }
    return false;
  }

  function isAdCard(card, requireCmText) {
    const sk = card.querySelector('.bili-video-card__skeleton');
    if (sk && !sk.classList.contains('hide')) return false;
    if (requireCmText ? hasCmLinkWithText(card) : hasRealAdLink(card)) return true;
    if (hasAdLabel(card)) return true;
    if (hasAdSvg(card)) return true;
    return false;
  }

  function scanHomeGrid() {
    const grid = document.querySelector('.container.is-version8');
    if (!grid) return;
    const kids = grid.children;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child.nodeType !== 1 || child.__biliCleanDone) continue;
      if (child.matches('.recommended-swipe, .floor-single-card, .load-more-anchor')) continue;
      // grid 直接子元素里的 .bili-video-card 是下一屏骨架占位，不隐藏
      if (child.classList.contains('bili-video-card') && child.querySelector('.bili-video-card__skeleton')) continue;
      if (child.querySelector('.bili-video-card__skeleton')) continue;
      // 兜底结构特征：B 站检测到拦截插件后把广告卡替换成无 .bili-video-card__wrap、无链接的空容器
      const hasCardShell = child.classList.contains('bili-video-card') || child.querySelector('.bili-video-card');
      if (hasCardShell && !child.querySelector('.bili-video-card__wrap') && child.querySelectorAll('a[href]').length === 0) {
        hideInline(child);
        continue;
      }
      if (isAdCard(child, true)) hideInline(child);
    }
  }

  function scanDetailCards() {
    const cards = document.querySelectorAll(
      '.right-container .vcd, .right-container .video-page-card-small, ' +
      '.right-container .video-card-ad-small, .right-container .bili-video-card'
    );
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (card.__biliCleanDone || card.closest('.' + HIDE_CLASS)) continue;
      if (isAdCard(card, false)) {
        const target = card.closest('.video-page-card-small, .vcd, .video-card-ad-small') || card;
        hideInline(target);
      }
    }
  }

  // 搜索结果页：广告卡（cm.bilibili.com 跳转 + “广告”角标）内层常被广告插件隐藏成空壳，
  // 但外层列容器仍占位形成白块；这里直接隐藏整列，让网格自动回流。
  function scanSearchCards() {
    const cards = document.querySelectorAll('.video-list .bili-video-card');
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (card.closest('.' + HIDE_CLASS)) continue;
      if (isAdCard(card, true)) {
        const item = card.closest('.video-list-item') ||
          (card.parentElement && card.parentElement.parentElement && card.parentElement.parentElement.classList.contains('video-list') ? card.parentElement : card);
        hideInline(item);
      }
    }
  }

  function scanSlots() {
    const nodes = document.querySelectorAll(INLINE_HIDE_SELECTOR);
    for (let i = 0; i < nodes.length; i++) hideInline(nodes[i]);
    const bodyKids = document.body ? document.body.children : [];
    for (let i = 0; i < bodyKids.length; i++) {
      if (bodyKids[i].classList && bodyKids[i].classList.contains('adcard')) hideInline(bodyKids[i]);
    }
  }

  function runScan() {
    ensureStyle();
    disableAntiAdblockStyles();
    scanSlots();
    scanHomeGrid();
    scanSearchCards();
    scanDetailCards();
  }

  ensureStyle();

  let timer = 0;
  function scheduleScan() {
    if (timer) return;
    timer = window.setTimeout(() => {
      timer = 0;
      runScan();
    }, 100);
  }

  // 只监听节点增删；改 style/class 不会触发回调，无自触发循环
  const observer = new MutationObserver(scheduleScan);
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      observer.observe(document.documentElement, { childList: true, subtree: true });
      runScan();
    }, { once: true });
  }

  document.addEventListener('DOMContentLoaded', runScan, { once: true });
  runScan();
})();
