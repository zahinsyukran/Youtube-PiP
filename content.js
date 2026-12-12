(() => {
  'use strict';

  if (window.__ytDocPipInitialized) return;
  window.__ytDocPipInitialized = true;

  const DEFAULT_WIDTH = 480;
  const DEFAULT_HEIGHT = 270;
  const MIN_WIDTH = 240;
  const MIN_HEIGHT = 135;
  const MAX_WIDTH = 1280;
  const MAX_HEIGHT = 720;
  const ISLAND_INNER_WIDTH = 340;
  const ISLAND_INNER_HEIGHT = 64;

  const SPEED_STEPS = [1, 1.25, 1.5, 2];
  const CAPTION_SIZES = [
    { key: 'S', px: 13, name: 'Small' },
    { key: 'M', px: 16, name: 'Medium' },
    { key: 'L', px: 20, name: 'Large' },
  ];
  const HIDE_DELAY_MS = 2000;

  const BUTTON_ID = 'yt-doc-pip-btn';
  const PLACEHOLDER_ID = 'yt-doc-pip-placeholder';
  const HOST_STYLE_ID = 'yt-doc-pip-host-style';

  const savedPrefs = {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    playbackRate: 1,
    captionSize: 'M',
    viewMode: 'video',
    lyricsOpen: false,
  };

  const pipState = {
    active: false,
    isOpening: false,
    pipWindow: null,
    rootEl: null,
    video: null,
    originalParent: null,
    originalNextSibling: null,
    originalVideoCssText: '',
    placeholder: null,
    captionsEl: null,
    captionObserver: null,
    captionContainerObserver: null,
    observedCaptionContainer: null,
    captionSyncRaf: null,
    subtitlesBtnObserver: null,
    observedSubtitlesBtn: null,
    syncSubtitlesBtn: null,
    syncProgress: null,
    syncPlayIcon: null,
    syncSpeedBtn: null,
    syncTrackMeta: null,
    syncMarquee: null,
    layoutObserver: null,
    syncLayoutClearance: null,
    requestLyricsForCurrentVideo: null,
    syncActiveLyricLine: null,
    lyricsCues: [],
    lyricsVideoId: '',
    lyricsActiveIndex: -1,
    lyricsRetryTimer: null,
    placeholderBgImg: null,
    placeholderArtImg: null,
    placeholderTitleEl: null,
    placeholderChannelEl: null,
    lastCaptionText: '',
    listenerCleanups: [],
    resizeTimer: null,
    hideControlsTimer: null,
    metaSyncTimer: null,
    hudToastTimer: null,
    hoverGuardTimer: null,
    isIslandMode: false,
    preIslandBounds: null,
    preIslandInnerSize: null,
    waveRafId: null,
    stopWaveVisualizer: null,
  };

  let ensureScheduled = false;
  let cachedPipCss = '';
  const audioGraphByVideo = new WeakMap();

  function getOrCreateAudioAnalyser(video) {
    if (!video) return null;
    const existing = audioGraphByVideo.get(video);
    if (existing) {
      if (existing.audioCtx && existing.audioCtx.state === 'suspended') {
        existing.audioCtx.resume().catch(() => {});
      }
      return existing;
    }

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      const audioCtx = new AudioCtx();
      const source = audioCtx.createMediaElementSource(video);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.8;
      analyser.minDecibels = -85;
      analyser.maxDecibels = -18;
      source.connect(analyser);
      analyser.connect(audioCtx.destination);

      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }

      const graph = {
        audioCtx,
        source,
        analyser,
        freqData: new Uint8Array(analyser.frequencyBinCount),
      };
      audioGraphByVideo.set(video, graph);
      return graph;
    } catch (_) {
      return null;
    }
  }

  function addSessionListener(target, type, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, options);
    pipState.listenerCleanups.push(() => {
      try {
        target.removeEventListener(type, handler, options);
      } catch (_) {
        // Ignore removal errors on destroyed windows.
      }
    });
  }

  function preloadPipCss() {
    try {
      const url = chrome.runtime.getURL('pip.css');
      fetch(url)
        .then((res) => (res.ok ? res.text() : ''))
        .then((css) => {
          if (css) cachedPipCss = css;
        })
        .catch(() => {});
    } catch (_) {
      // Ignore preload errors; <link rel="stylesheet"> will still be injected.
    }
  }

  /**
   * Clamp a dimension to supported PiP window bounds.
   */
  function clampDimension(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function getCaptionSizeConfig(key) {
    return CAPTION_SIZES.find((item) => item.key === key) || CAPTION_SIZES[1];
  }

  function persistPref(obj) {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set(obj);
      }
    } catch (_) {
      // Ignore storage write errors (e.g., invalidated extension context).
    }
  }

  /**
   * Preload saved PiP preferences asynchronously at startup so openPiP() never awaits storage.
   */
  function loadSavedPrefs() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(
          {
            pipWidth: DEFAULT_WIDTH,
            pipHeight: DEFAULT_HEIGHT,
            pipPlaybackRate: 1,
            pipCaptionSize: 'M',
            pipViewMode: 'video',
            pipLyricsOpen: false,
          },
          (result) => {
            if (chrome.runtime && chrome.runtime.lastError) return;
            savedPrefs.width = clampDimension(
              result.pipWidth,
              MIN_WIDTH,
              MAX_WIDTH,
              DEFAULT_WIDTH
            );
            savedPrefs.height = clampDimension(
              result.pipHeight,
              MIN_HEIGHT,
              MAX_HEIGHT,
              DEFAULT_HEIGHT
            );
            const rate = Number(result.pipPlaybackRate);
            savedPrefs.playbackRate = SPEED_STEPS.includes(rate) ? rate : 1;
            savedPrefs.captionSize = CAPTION_SIZES.some((s) => s.key === result.pipCaptionSize)
              ? result.pipCaptionSize
              : 'M';
            savedPrefs.viewMode = result.pipViewMode === 'music' ? 'music' : 'video';
            savedPrefs.lyricsOpen = Boolean(result.pipLyricsOpen);
          }
        );
      }
    } catch (_) {
      // Ignore storage read errors and keep defaults.
    }
  }

  function saveDimensions(pipWin) {
    if (!pipWin || pipWin.closed || pipState.isIslandMode) return;
    try {
      const width = clampDimension(pipWin.innerWidth, MIN_WIDTH, MAX_WIDTH, DEFAULT_WIDTH);
      const height = clampDimension(pipWin.innerHeight, MIN_HEIGHT, MAX_HEIGHT, DEFAULT_HEIGHT);
      savedPrefs.width = width;
      savedPrefs.height = height;
      persistPref({ pipWidth: width, pipHeight: height });
    } catch (_) {
      // Ignore dimension read/storage errors.
    }
  }

  function snapPiPWindowBounds(currentBounds, fallbackBounds, targetBounds) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage(
            {
              type: 'SNAP_PIP_WINDOW',
              currentBounds,
              fallbackBounds,
              targetBounds,
            },
            (response) => {
              if (chrome.runtime && chrome.runtime.lastError) {
                resolve({ ok: false, reason: chrome.runtime.lastError.message });
                return;
              }
              resolve(response || { ok: false });
            }
          );
          return;
        }
      } catch (_) {
        // Ignore messaging errors on invalidated extension context.
      }
      resolve({ ok: false });
    });
  }

  function isShortsPage() {
    return window.location.pathname.startsWith('/shorts');
  }

  function isWatchPage() {
    const path = window.location.pathname;
    return path === '/watch' || path.startsWith('/live/');
  }

  function isTypingTarget(event) {
    const target = event.target;
    if (!(target instanceof Element)) return false;

    const tagName = target.tagName;
    if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') {
      return true;
    }
    if (target.isContentEditable) {
      return true;
    }
    return Boolean(
      target.closest('[contenteditable="true"], [contenteditable=""], [role="textbox"]')
    );
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const total = Math.floor(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
  }

  function isYouTubeControlVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      el.getAttribute('aria-disabled') !== 'true'
    );
  }

  function triggerPreviousVideo() {
    const prevBtn = document.querySelector('#movie_player .ytp-prev-button');
    if (isYouTubeControlVisible(prevBtn)) {
      prevBtn.click();
    } else {
      window.history.back();
    }
  }

  function triggerNextVideo() {
    const nextBtn = document.querySelector('#movie_player .ytp-next-button');
    if (nextBtn && nextBtn.getAttribute('aria-disabled') !== 'true') {
      nextBtn.click();
    }
  }

  function toggleYouTubeCaptions() {
    const subBtn = document.querySelector('#movie_player .ytp-subtitles-button');
    if (subBtn && !subBtn.disabled && subBtn.getAttribute('aria-disabled') !== 'true') {
      subBtn.click();
      setTimeout(() => {
        if (typeof pipState.syncSubtitlesBtn === 'function') {
          pipState.syncSubtitlesBtn();
        }
      }, 50);
    }
  }

  function applyCaptionFontSize(captionsEl, sizeKey) {
    if (!captionsEl) return;
    const cfg = getCaptionSizeConfig(sizeKey);
    captionsEl.style.setProperty('--pip-caption-font-size', `${cfg.px}px`);
  }

  /**
   * Inject minimal host styles for the player control button and PiP placeholder.
   */
  function ensureHostStyles() {
    if (document.getElementById(HOST_STYLE_ID)) return;
    const head = document.head || document.documentElement;
    if (!head) return;

    const style = document.createElement('style');
    style.id = HOST_STYLE_ID;
    style.textContent = `
      #${BUTTON_ID} {
        vertical-align: top;
        color: #fff;
      }
      #${BUTTON_ID} svg {
        width: 100%;
        height: 100%;
        display: block;
      }
      #${BUTTON_ID}[aria-pressed="true"] {
        color: #3ea6ff;
      }
      #${PLACEHOLDER_ID} {
        position: absolute;
        inset: 0;
        z-index: 35;
        background: radial-gradient(ellipse at 30% 20%, #3c1e4d 0%, #14121f 58%, #09090d 100%);
        color: #f5f5f7;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "YouTube Sans", "Roboto", Arial, sans-serif;
        padding: 20px;
        box-sizing: border-box;
        overflow: hidden;
      }
      .yt-doc-pip-ph-bg {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: cover;
        filter: blur(44px) saturate(190%) brightness(0.46);
        transform: scale(1.25);
        pointer-events: none;
        transition: opacity 0.3s ease;
      }
      .yt-doc-pip-ph-bg.is-hidden {
        opacity: 0;
      }
      .yt-doc-pip-ph-scrim {
        position: absolute;
        inset: 0;
        background: radial-gradient(ellipse at center, rgba(0, 0, 0, 0.14) 0%, rgba(0, 0, 0, 0.56) 100%);
        pointer-events: none;
      }
      .yt-doc-pip-ph-card {
        position: relative;
        z-index: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 10px;
        max-width: 340px;
        width: 100%;
        padding: 20px 22px;
        border-radius: 22px;
        background: linear-gradient(145deg, rgba(255, 255, 255, 0.16), rgba(255, 255, 255, 0.06));
        backdrop-filter: blur(26px) saturate(180%);
        -webkit-backdrop-filter: blur(26px) saturate(180%);
        border: 1px solid rgba(255, 255, 255, 0.2);
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.32),
          inset 0 -1px 0 rgba(255, 255, 255, 0.06),
          0 20px 48px rgba(0, 0, 0, 0.52);
        text-align: center;
        box-sizing: border-box;
      }
      .yt-doc-pip-ph-art {
        width: 72px;
        height: 72px;
        border-radius: 14px;
        object-fit: cover;
        background: rgba(255, 255, 255, 0.1);
        box-shadow: 0 10px 24px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.2);
      }
      .yt-doc-pip-ph-art.is-hidden {
        display: none;
      }
      .yt-doc-pip-ph-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 10px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.14);
        border: 1px solid rgba(255, 255, 255, 0.16);
        font-size: 11px;
        font-weight: 600;
        color: rgba(255, 255, 255, 0.88);
        letter-spacing: 0.01em;
      }
      .yt-doc-pip-ph-badge svg {
        width: 14px;
        height: 14px;
        fill: currentColor;
      }
      .yt-doc-pip-ph-title {
        font-size: 15px;
        font-weight: 700;
        color: #fff;
        line-height: 1.3;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .yt-doc-pip-ph-channel {
        font-size: 12px;
        font-weight: 500;
        color: rgba(255, 255, 255, 0.7);
        margin-top: -4px;
      }
      .yt-doc-pip-return-btn {
        margin-top: 4px;
        padding: 8px 20px;
        border: 1px solid rgba(255, 255, 255, 0.24);
        border-radius: 999px;
        background: linear-gradient(135deg, rgba(255, 255, 255, 0.24), rgba(255, 255, 255, 0.12));
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.36), 0 6px 16px rgba(0, 0, 0, 0.3);
        color: #fff;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.15s ease, transform 0.16s cubic-bezier(0.34, 1.56, 0.64, 1);
      }
      .yt-doc-pip-return-btn:hover {
        background: linear-gradient(135deg, rgba(255, 255, 255, 0.34), rgba(255, 255, 255, 0.18));
      }
      .yt-doc-pip-return-btn:active {
        transform: scale(0.94);
      }
      .yt-doc-pip-return-btn:focus-visible {
        outline: 2px solid #3ea6ff;
        outline-offset: 2px;
      }
    `;
    head.appendChild(style);
  }

  function createSvgElement(doc, viewBox, paths) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const el = doc.createElementNS(svgNS, def.tag || 'path');
      for (const [key, val] of Object.entries(def)) {
        if (key !== 'tag') el.setAttribute(key, val);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function createPiPButton() {
    const btn = document.createElement('button');
    btn.id = BUTTON_ID;
    btn.type = 'button';
    btn.className = 'ytp-button yt-doc-pip-button';
    btn.title = 'Picture-in-Picture (Alt+P)';
    btn.setAttribute('aria-label', 'Picture-in-Picture (Alt+P)');
    btn.setAttribute('aria-pressed', pipState.active ? 'true' : 'false');

    const svg = createSvgElement(document, '0 0 36 36', [
      {
        d: 'M25 17h-8v6h8v-6zm4-7H7c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h22c1.1 0 2-.9 2-2V12c0-1.1-.9-2-2-2zm0 14H7V12h22v12z',
        fill: 'currentColor',
      },
    ]);
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    btn.appendChild(svg);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePiP();
    });

    return btn;
  }

  function updateButtonState(isActive) {
    const btn = document.getElementById(BUTTON_ID);
    if (btn) {
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }
  }

  function removePiPButton() {
    const btn = document.getElementById(BUTTON_ID);
    if (btn) btn.remove();
  }

  function ensureButton() {
    if (isShortsPage() || !isWatchPage()) {
      removePiPButton();
      return;
    }

    ensureHostStyles();

    const controls = document.querySelector('#movie_player .ytp-right-controls');
    if (!controls) return;

    const existing = controls.querySelector(`#${BUTTON_ID}`);
    if (existing) {
      existing.setAttribute('aria-pressed', pipState.active ? 'true' : 'false');
      return;
    }

    // Remove stray button if it exists elsewhere before re-inserting.
    removePiPButton();

    const btn = createPiPButton();
    const anchor = controls.querySelector(
      '.ytp-miniplayer-button, .ytp-size-button, .ytp-fullscreen-button'
    );

    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(btn, anchor);
    } else {
      controls.prepend(btn);
    }
  }

  function scheduleEnsureButton() {
    if (ensureScheduled) return;
    ensureScheduled = true;
    requestAnimationFrame(() => {
      ensureScheduled = false;
      ensureButton();
    });
  }

  function getVideoId() {
    try {
      const url = new URL(window.location.href);
      const v = url.searchParams.get('v');
      if (v) return v;
      const liveMatch = url.pathname.match(/^\/live\/([^/?#]+)/);
      if (liveMatch) return liveMatch[1];
    } catch (_) {
      // Ignore URL parse errors.
    }
    return '';
  }

  function getThumbnailUrl(videoId) {
    if (!videoId) return '';
    return `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`;
  }

  function getVideoTitle() {
    const selectors = [
      'ytd-watch-metadata h1 yt-formatted-string',
      '#title h1 yt-formatted-string',
      '#movie_player .ytp-title-link',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const txt = el && el.textContent ? el.textContent.trim() : '';
      if (txt) return txt;
    }
    const raw = (document.title || 'YouTube Picture-in-Picture')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*-\s*YouTube\s*$/, '')
      .trim();
    return raw || 'YouTube';
  }

  function getChannelName() {
    const selectors = [
      'ytd-watch-metadata #owner ytd-channel-name a',
      '#upload-info #channel-name a',
      'ytd-video-owner-renderer #text a',
      'ytd-watch-metadata ytd-channel-name yt-formatted-string a',
      'link[itemprop="name"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const val =
        el.tagName === 'LINK'
          ? (el.getAttribute('content') || '').trim()
          : (el.textContent || '').trim();
      if (val) return val;
    }
    return 'YouTube';
  }

  function createPlaceholder() {
    const placeholder = document.createElement('div');
    placeholder.id = PLACEHOLDER_ID;

    placeholder.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    const bgImg = document.createElement('img');
    bgImg.className = 'yt-doc-pip-ph-bg is-hidden';
    bgImg.alt = '';
    bgImg.setAttribute('aria-hidden', 'true');

    const scrim = document.createElement('div');
    scrim.className = 'yt-doc-pip-ph-scrim';

    const card = document.createElement('div');
    card.className = 'yt-doc-pip-ph-card';

    const artImg = document.createElement('img');
    artImg.className = 'yt-doc-pip-ph-art is-hidden';
    artImg.alt = '';

    bgImg.addEventListener('load', () => bgImg.classList.remove('is-hidden'));
    bgImg.addEventListener('error', () => bgImg.classList.add('is-hidden'));
    artImg.addEventListener('load', () => artImg.classList.remove('is-hidden'));
    artImg.addEventListener('error', () => artImg.classList.add('is-hidden'));

    const badge = document.createElement('div');
    badge.className = 'yt-doc-pip-ph-badge';
    const icon = createSvgElement(document, '0 0 24 24', [
      {
        d: 'M19 11h-8v6h8v-6zm4 8V4.98C23 3.88 22.1 3 21 3H3c-1.1 0-2 .88-2 1.98V19c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2zm-2 .02H3V4.97h18v14.05z',
        fill: 'currentColor',
      },
    ]);
    const badgeLabel = document.createElement('span');
    badgeLabel.textContent = 'Playing in Picture-in-Picture';
    badge.append(icon, badgeLabel);

    const titleEl = document.createElement('div');
    titleEl.className = 'yt-doc-pip-ph-title';
    titleEl.textContent = getVideoTitle();

    const channelEl = document.createElement('div');
    channelEl.className = 'yt-doc-pip-ph-channel';
    channelEl.textContent = getChannelName();

    const thumbUrl = getThumbnailUrl(getVideoId());
    if (thumbUrl) {
      bgImg.src = thumbUrl;
      artImg.src = thumbUrl;
    }

    const returnBtn = document.createElement('button');
    returnBtn.type = 'button';
    returnBtn.className = 'yt-doc-pip-return-btn';
    returnBtn.textContent = 'Return to Tab';
    returnBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closePiP();
    });

    pipState.placeholderBgImg = bgImg;
    pipState.placeholderArtImg = artImg;
    pipState.placeholderTitleEl = titleEl;
    pipState.placeholderChannelEl = channelEl;

    card.append(artImg, badge, titleEl, channelEl, returnBtn);
    placeholder.append(bgImg, scrim, card);
    return placeholder;
  }

  function isCaptionNodeVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function cleanCaptionChunk(str) {
    return (str || '').replace(/[\u200B-\u200D\uFEFF]/g, '');
  }

  function extractLineFromSegments(rootEl) {
    const allSegs = Array.from(rootEl.querySelectorAll('.ytp-caption-segment'));
    const leafSegs = allSegs.filter(
      (seg) => !seg.querySelector('.ytp-caption-segment') && isCaptionNodeVisible(seg)
    );

    if (leafSegs.length === 0) {
      if (allSegs.length > 0) return '';
      return cleanCaptionChunk(rootEl.textContent).replace(/[ \t]+/g, ' ').trim();
    }

    let lineText = '';
    let prevTrimmed = '';
    let prevLeft = null;
    let prevTop = null;

    for (const seg of leafSegs) {
      const chunk = cleanCaptionChunk(seg.textContent);
      const trimmed = chunk.replace(/[ \t]+/g, ' ').trim();
      if (!trimmed) continue;

      const left = seg.offsetLeft;
      const top = seg.offsetTop;
      const samePos =
        prevLeft !== null &&
        prevTop !== null &&
        left === prevLeft &&
        top === prevTop &&
        (left !== 0 || top !== 0);
      const isDuplicateMultiWord = trimmed === prevTrimmed && /\s/.test(trimmed);

      if (trimmed === prevTrimmed && (samePos || isDuplicateMultiWord)) {
        continue;
      }

      lineText += chunk;
      prevTrimmed = trimmed;
      prevLeft = left;
      prevTop = top;
    }

    return lineText.replace(/[ \t]+/g, ' ').trim();
  }

  /**
   * Extract active caption text from YouTube's caption container while deduplicating
   * overlapping/repeated segments and handling rolling ASR captions cleanly.
   */
  function extractCaptionText(container) {
    if (!container || !isCaptionNodeVisible(container)) return '';

    const rawWindows = Array.from(container.querySelectorAll('.caption-window'));
    const visibleWindows =
      rawWindows.length > 0 ? rawWindows.filter(isCaptionNodeVisible) : [container];

    if (visibleWindows.length === 0) return '';

    const allLines = [];
    const seenLines = new Set();

    for (const win of visibleWindows) {
      const isRollup = win.classList && win.classList.contains('ytp-caption-window-rollup');
      const visualLines = Array.from(win.querySelectorAll('.caption-visual-line')).filter(
        isCaptionNodeVisible
      );

      if (visualLines.length > 0) {
        let windowLines = [];
        for (const line of visualLines) {
          const text = extractLineFromSegments(line);
          if (!text) continue;
          if (windowLines[windowLines.length - 1] !== text) {
            windowLines.push(text);
          }
        }
        if (isRollup && windowLines.length > 2) {
          windowLines = windowLines.slice(-2);
        }
        for (const text of windowLines) {
          if (!seenLines.has(text)) {
            seenLines.add(text);
            allLines.push(text);
          }
        }
      } else {
        const segs = Array.from(win.querySelectorAll('.ytp-caption-segment')).filter(
          (seg) => !seg.querySelector('.ytp-caption-segment') && isCaptionNodeVisible(seg)
        );
        for (const seg of segs) {
          const text = cleanCaptionChunk(seg.textContent).replace(/[ \t]+/g, ' ').trim();
          if (text && !seenLines.has(text)) {
            seenLines.add(text);
            allLines.push(text);
          }
        }
      }
    }

    return allLines.join('\n');
  }

  function syncCaptions() {
    const captionsEl = pipState.captionsEl;
    if (!captionsEl) return;

    const container = document.querySelector('#movie_player .ytp-caption-window-container');
    const text = extractCaptionText(container);

    if (text === pipState.lastCaptionText) return;
    pipState.lastCaptionText = text;

    if (!text) {
      captionsEl.textContent = '';
      captionsEl.classList.add('is-empty');
      captionsEl.classList.remove('lyric-enter');
      captionsEl.hidden = true;
      if (pipState.rootEl) pipState.rootEl.classList.remove('has-captions');
    } else {
      captionsEl.textContent = text;
      captionsEl.classList.remove('is-empty');
      captionsEl.hidden = false;
      captionsEl.classList.remove('lyric-enter');
      void captionsEl.offsetWidth;
      captionsEl.classList.add('lyric-enter');
      if (pipState.rootEl) pipState.rootEl.classList.add('has-captions');
    }
    if (typeof pipState.syncLayoutClearance === 'function') {
      pipState.syncLayoutClearance();
    }
  }

  function scheduleCaptionSync() {
    if (pipState.captionSyncRaf !== null) return;
    pipState.captionSyncRaf = requestAnimationFrame(() => {
      pipState.captionSyncRaf = null;
      if (pipState.active) syncCaptions();
    });
  }

  function stopCaptionMirroring() {
    if (pipState.captionSyncRaf !== null) {
      cancelAnimationFrame(pipState.captionSyncRaf);
      pipState.captionSyncRaf = null;
    }
    if (pipState.captionObserver) {
      pipState.captionObserver.disconnect();
      pipState.captionObserver = null;
    }
    if (pipState.captionContainerObserver) {
      pipState.captionContainerObserver.disconnect();
      pipState.captionContainerObserver = null;
    }
    pipState.observedCaptionContainer = null;
  }

  function startCaptionMirroring() {
    stopCaptionMirroring();
    if (!pipState.active || !pipState.captionsEl) return;

    const player = document.getElementById('movie_player');
    if (!player) {
      syncCaptions();
      return;
    }

    const syncContainerAttachment = () => {
      const currentContainer = player.querySelector('.ytp-caption-window-container');
      const needsReattach =
        currentContainer !== pipState.observedCaptionContainer ||
        (pipState.observedCaptionContainer && !pipState.observedCaptionContainer.isConnected);

      if (needsReattach) {
        if (pipState.captionObserver) {
          pipState.captionObserver.disconnect();
          pipState.captionObserver = null;
        }
        pipState.observedCaptionContainer = currentContainer || null;

        if (currentContainer) {
          pipState.captionObserver = new MutationObserver(scheduleCaptionSync);
          pipState.captionObserver.observe(currentContainer, {
            childList: true,
            subtree: true,
            characterData: true,
          });
        }
      }
      syncCaptions();
    };

    syncContainerAttachment();

    // Keep watching #movie_player children for the entire PiP session in case YouTube rebuilds
    // or mounts .ytp-caption-window-container dynamically or on SPA video transitions.
    pipState.captionContainerObserver = new MutationObserver(syncContainerAttachment);
    pipState.captionContainerObserver.observe(player, { childList: true });
  }

  function buildPiPOverlay(pipWin, pipDoc, root, video, captionsEl) {
    let isHoveringControls = false;
    let isScrubbing = false;
    let showRemainingTime = true;
    let lastNonZeroVolume = video.volume > 0 ? video.volume : 1;
    let currentVideoId = '';
    let userScrollLockUntil = 0;
    let topBarElRef = null;
    let controlsElRef = null;
    let islandPillElRef = null;
    let clearIslandHoverRef = null;

    const isMusicMode = () => root.classList.contains('mode-music');
    const isLyricsMode = () =>
      root.classList.contains('mode-music') && root.classList.contains('mode-lyrics');

    const isPointerOverBar = () => {
      try {
        return Boolean(
          (controlsElRef && controlsElRef.matches(':hover')) ||
            (topBarElRef && topBarElRef.matches(':hover'))
        );
      } catch (_) {
        return false;
      }
    };

    // --- Center HUD Toast ---
    const hudToast = pipDoc.createElement('div');
    hudToast.id = 'pip-hud-toast';
    hudToast.setAttribute('aria-hidden', 'true');

    const showHudToast = (text) => {
      if (!text) return;
      if (pipState.hudToastTimer) {
        clearTimeout(pipState.hudToastTimer);
        pipState.hudToastTimer = null;
      }
      hudToast.textContent = text;
      hudToast.classList.remove('is-visible');
      void hudToast.offsetWidth;
      hudToast.classList.add('is-visible');
      pipState.hudToastTimer = setTimeout(() => {
        pipState.hudToastTimer = null;
        hudToast.classList.remove('is-visible');
      }, 850);
    };

    const clearHideTimer = () => {
      if (pipState.hideControlsTimer) {
        clearTimeout(pipState.hideControlsTimer);
        pipState.hideControlsTimer = null;
      }
    };

    const clearHoverGuard = () => {
      if (pipState.hoverGuardTimer) {
        clearInterval(pipState.hoverGuardTimer);
        pipState.hoverGuardTimer = null;
      }
    };

    const startHoverGuard = () => {
      if (pipState.hoverGuardTimer) return;
      pipState.hoverGuardTimer = setInterval(() => {
        if (!pipState.active) {
          clearHoverGuard();
          return;
        }
        if (pipState.isIslandMode) {
          if (islandPillElRef && islandPillElRef.classList.contains('island-hovered')) {
            try {
              if (!islandPillElRef.matches(':hover') && typeof clearIslandHoverRef === 'function') {
                clearIslandHoverRef();
              }
            } catch (_) {}
          }
          if (!islandPillElRef || !islandPillElRef.classList.contains('island-hovered')) {
            clearHoverGuard();
          }
          return;
        }
        if (video.paused || !root.classList.contains('controls-visible')) {
          clearHoverGuard();
          return;
        }
        if (isHoveringControls && !isPointerOverBar()) {
          isHoveringControls = false;
          clearHoverGuard();
          scheduleHide();
        } else if (!isHoveringControls && !isScrubbing) {
          clearHoverGuard();
        }
      }, 600);
    };

    const scheduleHide = () => {
      clearHideTimer();
      if (pipState.isIslandMode) {
        root.classList.remove('controls-visible');
        return;
      }
      if (isHoveringControls && !isPointerOverBar()) {
        isHoveringControls = false;
      }
      if (video.paused || isHoveringControls || isScrubbing) {
        root.classList.add('controls-visible');
        return;
      }
      pipState.hideControlsTimer = setTimeout(() => {
        pipState.hideControlsTimer = null;
        if (isHoveringControls && !isPointerOverBar()) {
          isHoveringControls = false;
        }
        if (!pipState.isIslandMode && !video.paused && !isHoveringControls && !isScrubbing) {
          root.classList.remove('controls-visible');
        }
      }, HIDE_DELAY_MS);
    };

    const showControls = () => {
      if (pipState.isIslandMode) {
        clearHideTimer();
        root.classList.remove('controls-visible');
        return;
      }
      root.classList.add('controls-visible');
      scheduleHide();
    };

    const togglePlayPause = () => {
      if (video.paused) {
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    };

    const seekBy = (delta) => {
      const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
      video.currentTime = Math.min(duration, Math.max(0, video.currentTime + delta));
    };

    const toggleMute = () => {
      if (video.muted || video.volume === 0) {
        video.muted = false;
        if (video.volume === 0) {
          video.volume = lastNonZeroVolume > 0 ? lastNonZeroVolume : 1;
        }
      } else {
        if (video.volume > 0) lastNonZeroVolume = video.volume;
        video.muted = true;
      }
    };

    // --- Living Apple Music Mesh Background ---
    const ambientBg = pipDoc.createElement('div');
    ambientBg.id = 'pip-ambient-bg';

    const ambientImgA = pipDoc.createElement('img');
    ambientImgA.id = 'pip-ambient-img-a';
    ambientImgA.alt = '';
    ambientImgA.setAttribute('aria-hidden', 'true');
    ambientImgA.className = 'is-hidden';

    const ambientImgB = pipDoc.createElement('img');
    ambientImgB.id = 'pip-ambient-img-b';
    ambientImgB.alt = '';
    ambientImgB.setAttribute('aria-hidden', 'true');
    ambientImgB.className = 'is-hidden';

    const ambientGrain = pipDoc.createElement('div');
    ambientGrain.className = 'pip-ambient-grain';
    ambientBg.append(ambientImgA, ambientImgB, ambientGrain);

    // --- Apple Music Center Stage Card ---
    const musicStage = pipDoc.createElement('div');
    musicStage.id = 'pip-music-stage';

    const musicCard = pipDoc.createElement('div');
    musicCard.className = 'pip-music-card';

    const artWrap = pipDoc.createElement('div');
    artWrap.className = 'pip-art-wrap';
    artWrap.title = 'Play / Pause (Space)';
    const artImg = pipDoc.createElement('img');
    artImg.id = 'pip-art-img';
    artImg.alt = '';
    artImg.className = 'is-hidden';
    artWrap.appendChild(artImg);

    addSessionListener(artWrap, 'click', (e) => {
      e.stopPropagation();
      const willPlay = video.paused;
      togglePlayPause();
      showHudToast(willPlay ? 'Playing' : 'Paused');
      showControls();
    });

    addSessionListener(artImg, 'load', () => artImg.classList.remove('is-hidden'));
    addSessionListener(artImg, 'error', () => artImg.classList.add('is-hidden'));
    addSessionListener(ambientImgA, 'load', () => ambientImgA.classList.remove('is-hidden'));
    addSessionListener(ambientImgA, 'error', () => ambientImgA.classList.add('is-hidden'));
    addSessionListener(ambientImgB, 'load', () => ambientImgB.classList.remove('is-hidden'));
    addSessionListener(ambientImgB, 'error', () => ambientImgB.classList.add('is-hidden'));

    const musicMeta = pipDoc.createElement('div');
    musicMeta.className = 'pip-meta';

    const marqueeViewport = pipDoc.createElement('div');
    marqueeViewport.className = 'pip-marquee-viewport';
    const marqueeTrack = pipDoc.createElement('div');
    marqueeTrack.className = 'pip-marquee-track';
    const musicTitlePrimary = pipDoc.createElement('span');
    musicTitlePrimary.id = 'pip-music-title-primary';
    const musicTitleClone = pipDoc.createElement('span');
    musicTitleClone.id = 'pip-music-title-clone';
    musicTitleClone.setAttribute('aria-hidden', 'true');
    marqueeTrack.append(musicTitlePrimary, musicTitleClone);
    marqueeViewport.appendChild(marqueeTrack);

    const musicChannelEl = pipDoc.createElement('div');
    musicChannelEl.id = 'pip-music-channel';

    musicMeta.append(marqueeViewport, musicChannelEl);
    musicCard.append(artWrap, musicMeta);
    musicStage.appendChild(musicCard);

    const syncMarquee = () => {
      pipWin.requestAnimationFrame(() => {
        if (!pipState.active) return;
        marqueeViewport.classList.remove('is-scrolling');
        const textWidth = musicTitlePrimary.scrollWidth;
        const viewportWidth = marqueeViewport.clientWidth;
        if (viewportWidth > 0 && textWidth > viewportWidth + 2) {
          const shiftPx = textWidth + 36;
          const durationSec = Math.max(9, Math.round(textWidth / 28) + 6);
          marqueeViewport.style.setProperty('--marquee-shift', `${shiftPx}px`);
          marqueeViewport.style.setProperty('--marquee-duration', `${durationSec}s`);
          marqueeViewport.classList.add('is-scrolling');
        }
      });
    };

    pipState.syncMarquee = syncMarquee;

    // --- Apple Music Full Synced Lyrics Stage ---
    const lyricsStage = pipDoc.createElement('div');
    lyricsStage.id = 'pip-lyrics-stage';
    const lyricsList = pipDoc.createElement('div');
    lyricsList.id = 'pip-lyrics-list';
    lyricsList.setAttribute('aria-label', 'Synced lyrics');
    lyricsStage.appendChild(lyricsList);

    const lockLyricsScroll = () => {
      userScrollLockUntil = Date.now() + 3000;
    };
    addSessionListener(lyricsList, 'wheel', lockLyricsScroll, { passive: true });
    addSessionListener(lyricsList, 'touchstart', lockLyricsScroll, { passive: true });

    const syncActiveLyricLine = (forceScroll = false) => {
      if (!isLyricsMode() || pipState.lyricsCues.length === 0) return;

      const t = video.currentTime || 0;
      const cues = pipState.lyricsCues;
      let activeIdx = -1;
      for (let i = 0; i < cues.length; i++) {
        if (cues[i].start <= t + 0.15) {
          activeIdx = i;
        } else {
          break;
        }
      }

      if (activeIdx === pipState.lyricsActiveIndex && !forceScroll) return;
      pipState.lyricsActiveIndex = activeIdx;

      const lineEls = lyricsList.querySelectorAll('.pip-lyric-line');
      let activeEl = null;
      for (let i = 0; i < lineEls.length; i++) {
        const el = lineEls[i];
        const isAct = i === activeIdx;
        el.classList.toggle('is-active', isAct);
        el.classList.toggle('is-past', activeIdx >= 0 && i < activeIdx);
        if (isAct) activeEl = el;
      }

      if (activeEl && (forceScroll || Date.now() > userScrollLockUntil)) {
        const listRect = lyricsList.getBoundingClientRect();
        const activeRect = activeEl.getBoundingClientRect();
        const delta =
          activeRect.top + activeRect.height / 2 - (listRect.top + listRect.height / 2);
        const targetTop = Math.max(0, lyricsList.scrollTop + delta);
        lyricsList.scrollTo({
          top: targetTop,
          behavior: forceScroll ? 'auto' : 'smooth',
        });
      }
    };

    pipState.syncActiveLyricLine = syncActiveLyricLine;

    const renderLyricsList = (statusText, cues) => {
      if (Array.isArray(cues) && cues.length > 0) {
        const fragment = pipDoc.createDocumentFragment();
        for (let i = 0; i < cues.length; i++) {
          const cue = cues[i];
          const btn = pipDoc.createElement('button');
          btn.type = 'button';
          btn.className = 'pip-lyric-line';
          btn.textContent = cue.text;
          btn.title = `Jump to ${formatTime(cue.start)}`;
          addSessionListener(btn, 'click', (e) => {
            e.stopPropagation();
            video.currentTime = cue.start;
            userScrollLockUntil = 0;
            syncActiveLyricLine(true);
            showHudToast(formatTime(cue.start));
          });
          fragment.appendChild(btn);
        }
        lyricsList.replaceChildren(fragment);
        pipState.lyricsActiveIndex = -1;
        syncActiveLyricLine(true);
        return;
      }

      const statusWrap = pipDoc.createElement('div');
      statusWrap.className = 'pip-lyrics-status';
      const msg = pipDoc.createElement('div');
      msg.textContent = statusText || 'No synced lyrics for this video';
      statusWrap.appendChild(msg);

      if (statusText && !statusText.includes('Loading')) {
        const backCoverBtn = pipDoc.createElement('button');
        backCoverBtn.type = 'button';
        backCoverBtn.className = 'pip-glass-pill';
        backCoverBtn.textContent = 'Back to Cover';
        addSessionListener(backCoverBtn, 'click', (e) => {
          e.stopPropagation();
          applyLyricsMode(false);
        });
        statusWrap.appendChild(backCoverBtn);
      }

      lyricsList.replaceChildren(statusWrap);
    };

    const requestLyricsForCurrentVideo = () => {
      if (pipState.lyricsRetryTimer) {
        clearTimeout(pipState.lyricsRetryTimer);
        pipState.lyricsRetryTimer = null;
      }

      const videoId = getVideoId();
      if (!videoId) {
        renderLyricsList('No synced lyrics for this video', []);
        return;
      }

      if (pipState.lyricsVideoId === videoId && pipState.lyricsCues.length > 0) {
        renderLyricsList('', pipState.lyricsCues);
        return;
      }

      pipState.lyricsVideoId = videoId;
      pipState.lyricsCues = [];
      pipState.lyricsActiveIndex = -1;
      renderLyricsList('Loading synced lyrics…', []);

      try {
        window.dispatchEvent(
          new CustomEvent('yt-doc-pip-request-lyrics', { detail: { videoId } })
        );
      } catch (_) {
        renderLyricsList('No synced lyrics for this video', []);
      }
    };

    pipState.requestLyricsForCurrentVideo = requestLyricsForCurrentVideo;

    addSessionListener(window, 'yt-doc-pip-lyrics-data', (e) => {
      if (!pipState.active || !e || !e.detail) return;
      const { videoId, cues, unavailable, needsPlayerTrigger } = e.detail;
      if (videoId && videoId !== getVideoId()) return;

      if (pipState.lyricsRetryTimer) {
        clearTimeout(pipState.lyricsRetryTimer);
        pipState.lyricsRetryTimer = null;
      }

      if (Array.isArray(cues) && cues.length > 0) {
        pipState.lyricsVideoId = videoId || getVideoId();
        pipState.lyricsCues = cues;
        pipState.lyricsActiveIndex = -1;
        renderLyricsList('', cues);
        return;
      }

      if (needsPlayerTrigger && isLyricsMode()) {
        const ytSubBtn = document.querySelector('#movie_player .ytp-subtitles-button');
        const canTrigger = Boolean(
          ytSubBtn &&
            !ytSubBtn.disabled &&
            ytSubBtn.getAttribute('aria-disabled') !== 'true' &&
            ytSubBtn.getAttribute('aria-pressed') !== 'true'
        );
        if (canTrigger) {
          toggleYouTubeCaptions();
        }
        pipState.lyricsRetryTimer = setTimeout(() => {
          pipState.lyricsRetryTimer = null;
          if (pipState.active && pipState.lyricsCues.length === 0) {
            renderLyricsList('No synced lyrics for this video', []);
          }
        }, 2500);
        return;
      }

      if (unavailable) {
        renderLyricsList('No synced lyrics for this video', []);
      }
    });

    // --- Top frosted header bar ---
    const topBar = pipDoc.createElement('div');
    topBar.id = 'pip-top-bar';

    const topMeta = pipDoc.createElement('div');
    topMeta.className = 'pip-top-meta';

    const topMiniArt = pipDoc.createElement('img');
    topMiniArt.id = 'pip-top-mini-art';
    topMiniArt.alt = '';
    topMiniArt.className = 'is-hidden';
    addSessionListener(topMiniArt, 'load', () => topMiniArt.classList.remove('is-hidden'));
    addSessionListener(topMiniArt, 'error', () => topMiniArt.classList.add('is-hidden'));

    const eqEl = pipDoc.createElement('div');
    eqEl.className = 'pip-eq';
    eqEl.setAttribute('aria-hidden', 'true');
    eqEl.append(
      pipDoc.createElement('span'),
      pipDoc.createElement('span'),
      pipDoc.createElement('span')
    );

    const topText = pipDoc.createElement('div');
    topText.className = 'pip-top-text';
    const topTitleEl = pipDoc.createElement('span');
    topTitleEl.id = 'pip-top-title';
    const topChannelEl = pipDoc.createElement('span');
    topChannelEl.id = 'pip-top-channel';
    topText.append(topTitleEl, topChannelEl);
    topMeta.append(topMiniArt, eqEl, topText);

    const topActions = pipDoc.createElement('div');
    topActions.className = 'pip-top-actions';

    const lyricsBtn = pipDoc.createElement('button');
    lyricsBtn.id = 'pip-lyrics-btn';
    lyricsBtn.type = 'button';
    lyricsBtn.className = 'pip-glass-pill';
    lyricsBtn.title = 'Synced Lyrics (Y)';
    lyricsBtn.setAttribute('aria-label', 'Synced Lyrics (Y)');
    lyricsBtn.append(
      createSvgElement(pipDoc, '0 0 24 24', [
        {
          d: 'M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-9 10H7V8h4v4zm6 0h-4V8h4v4z',
        },
      ]),
      (() => {
        const s = pipDoc.createElement('span');
        s.textContent = 'Lyrics';
        return s;
      })()
    );

    const modeBtn = pipDoc.createElement('button');
    modeBtn.id = 'pip-mode-btn';
    modeBtn.type = 'button';
    modeBtn.className = 'pip-glass-pill';

    const syncTopTitleText = () => {
      if (isLyricsMode() || !isMusicMode()) {
        topTitleEl.textContent = musicTitlePrimary.textContent;
      } else {
        topTitleEl.textContent = video.paused ? 'Paused' : 'Now Playing';
      }
    };

    const applyLyricsMode = (open) => {
      const active = Boolean(open);
      if (active && !isMusicMode()) {
        savedPrefs.viewMode = 'music';
        persistPref({ pipViewMode: 'music' });
        applyViewMode('music');
      }
      root.classList.toggle('mode-lyrics', active);
      lyricsBtn.classList.toggle('is-active', active);
      lyricsBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      syncTopTitleText();

      if (active) {
        requestLyricsForCurrentVideo();
      }
      scheduleHide();
      pipWin.requestAnimationFrame(syncLayoutClearance);
    };

    const toggleLyricsMode = () => {
      if (pipState.isIslandMode) {
        exitIslandMode();
      }
      const nextOpen = !isLyricsMode();
      savedPrefs.lyricsOpen = nextOpen;
      persistPref({ pipLyricsOpen: nextOpen });
      applyLyricsMode(nextOpen);
      showHudToast(nextOpen ? 'Synced Lyrics' : 'Album View');
    };

    addSessionListener(lyricsBtn, 'click', (e) => {
      e.stopPropagation();
      toggleLyricsMode();
    });

    const applyViewMode = (mode) => {
      const music = mode === 'music';
      root.classList.toggle('mode-music', music);
      modeBtn.classList.toggle('is-active', music);
      modeBtn.setAttribute('aria-pressed', music ? 'true' : 'false');
      modeBtn.title = music ? 'Switch to Video view (V)' : 'Switch to Apple Music view (V)';
      modeBtn.setAttribute('aria-label', modeBtn.title);

      const icon = createSvgElement(pipDoc, '0 0 24 24', [
        {
          d: music
            ? 'M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z'
            : 'M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z',
        },
      ]);
      const label = pipDoc.createElement('span');
      label.textContent = music ? 'Video' : 'Music';
      modeBtn.replaceChildren(icon, label);

      syncTopTitleText();
      if (music) {
        syncMarquee();
        if (root.classList.contains('mode-lyrics')) {
          requestLyricsForCurrentVideo();
        }
      }
      scheduleHide();
      pipWin.requestAnimationFrame(syncLayoutClearance);
    };

    const toggleViewMode = () => {
      if (pipState.isIslandMode) {
        exitIslandMode();
      }
      const nextMode = isMusicMode() ? 'video' : 'music';
      savedPrefs.viewMode = nextMode;
      persistPref({ pipViewMode: nextMode });
      applyViewMode(nextMode);
      showHudToast(nextMode === 'music' ? 'Music View' : 'Video View');
    };

    addSessionListener(modeBtn, 'click', (e) => {
      e.stopPropagation();
      toggleViewMode();
    });

    // --- Apple Dynamic Island Stage & Controls ---
    const islandStage = pipDoc.createElement('div');
    islandStage.id = 'pip-island-stage';

    const islandPill = pipDoc.createElement('div');
    islandPill.id = 'pip-island-pill';
    islandPill.title = 'Click to expand (I)';
    islandPill.setAttribute('role', 'region');
    islandPill.setAttribute('aria-label', 'Dynamic Island mini player');

    const islandArtWrap = pipDoc.createElement('div');
    islandArtWrap.className = 'pip-island-art-wrap';
    islandArtWrap.title = 'Play / Pause (Space)';
    const islandArtImg = pipDoc.createElement('img');
    islandArtImg.id = 'pip-island-art';
    islandArtImg.alt = '';
    islandArtImg.className = 'is-hidden';
    addSessionListener(islandArtImg, 'load', () => islandArtImg.classList.remove('is-hidden'));
    addSessionListener(islandArtImg, 'error', () => islandArtImg.classList.add('is-hidden'));
    addSessionListener(islandArtWrap, 'click', (e) => {
      e.stopPropagation();
      togglePlayPause();
    });
    islandArtWrap.appendChild(islandArtImg);

    const islandInfo = pipDoc.createElement('div');
    islandInfo.className = 'pip-island-info';
    const islandTitleEl = pipDoc.createElement('div');
    islandTitleEl.id = 'pip-island-title';
    const islandArtistEl = pipDoc.createElement('div');
    islandArtistEl.id = 'pip-island-artist';
    islandInfo.append(islandTitleEl, islandArtistEl);

    const islandWave = pipDoc.createElement('div');
    islandWave.id = 'pip-island-wave';
    islandWave.setAttribute('aria-hidden', 'true');
    const islandWaveBars = [];
    for (let i = 0; i < 6; i++) {
      const bar = pipDoc.createElement('span');
      islandWaveBars.push(bar);
      islandWave.appendChild(bar);
    }

    const WAVE_BANDS = [
      [10, 17],
      [3, 6],
      [1, 3],
      [6, 10],
      [17, 26],
      [26, 36],
    ];
    const BELL_ENVELOPE = [0.8, 0.94, 1, 1, 0.94, 0.8];
    const barLevels = [0, 0, 0, 0, 0, 0];
    const bandPeaks = [0.25, 0.25, 0.25, 0.25, 0.25, 0.25];
    const bandAvgs = [0, 0, 0, 0, 0, 0];
    let silentFrames = 0;

    const clearWaveBarStyles = () => {
      islandWave.classList.remove('is-live-wave');
      for (let i = 0; i < islandWaveBars.length; i++) {
        islandWaveBars[i].style.height = '';
        islandWaveBars[i].style.opacity = '';
      }
      barLevels.fill(0);
      bandPeaks.fill(0.25);
      bandAvgs.fill(0);
      silentFrames = 0;
    };

    const stopWaveVisualizer = () => {
      if (pipState.waveRafId !== null) {
        try {
          pipWin.cancelAnimationFrame(pipState.waveRafId);
        } catch (_) {}
        pipState.waveRafId = null;
      }
      clearWaveBarStyles();
    };

    pipState.stopWaveVisualizer = stopWaveVisualizer;

    const startWaveVisualizer = () => {
      if (!pipState.active || !pipState.isIslandMode || video.paused) {
        stopWaveVisualizer();
        return;
      }
      if (pipState.waveRafId !== null) return;

      const graph = getOrCreateAudioAnalyser(video);
      if (!graph) return;

      silentFrames = 0;

      const tick = () => {
        if (!pipState.active || !pipState.isIslandMode || video.paused) {
          stopWaveVisualizer();
          return;
        }

        if (graph.audioCtx && graph.audioCtx.state === 'suspended') {
          graph.audioCtx.resume().catch(() => {});
        }

        graph.analyser.getByteFrequencyData(graph.freqData);
        const freqData = graph.freqData;
        const binCount = freqData.length;

        const bandVals = new Array(WAVE_BANDS.length);
        let frameMax = 0;

        for (let b = 0; b < WAVE_BANDS.length; b++) {
          const start = Math.min(binCount - 1, WAVE_BANDS[b][0]);
          const end = Math.min(binCount, WAVE_BANDS[b][1]);
          let sum = 0;
          let count = 0;
          for (let k = start; k < end; k++) {
            sum += freqData[k];
            count++;
          }
          const avg = count > 0 ? sum / (count * 255) : 0;
          bandVals[b] = avg;
          if (avg > frameMax) frameMax = avg;
        }

        if (video.muted || video.volume === 0) {
          islandWave.classList.add('is-live-wave');
          for (let i = 0; i < islandWaveBars.length; i++) {
            barLevels[i] += (0 - barLevels[i]) * 0.25;
            const heightPx = 4 + barLevels[i] * 16;
            islandWaveBars[i].style.height = `${heightPx.toFixed(1)}px`;
            islandWaveBars[i].style.opacity = '0.45';
          }
        } else if (frameMax === 0) {
          silentFrames++;
          if (silentFrames > 90) {
            clearWaveBarStyles();
            pipState.waveRafId = null;
            return;
          }
        } else {
          silentFrames = 0;
          islandWave.classList.add('is-live-wave');

          const volScale = 1 / Math.max(0.2, video.volume || 1);
          const energyGate = Math.min(1, (frameMax * volScale) / 0.14);

          const rawTargets = new Array(WAVE_BANDS.length);
          for (let i = 0; i < WAVE_BANDS.length; i++) {
            const val = bandVals[i];
            bandPeaks[i] = Math.max(bandPeaks[i] * 0.994, val, 0.08);
            bandAvgs[i] += (val - bandAvgs[i]) * 0.04;
            const relLevel = Math.min(1, val / bandPeaks[i]);
            const transient = Math.max(
              0,
              (val - bandAvgs[i] * 0.85) / Math.max(0.06, bandPeaks[i] * 0.55)
            );
            rawTargets[i] = Math.min(1, relLevel * 0.52 + Math.min(1, transient) * 0.58);
          }

          for (let i = 0; i < islandWaveBars.length; i++) {
            const left = i > 0 ? rawTargets[i - 1] : rawTargets[i];
            const right = i < rawTargets.length - 1 ? rawTargets[i + 1] : rawTargets[i];
            const blended =
              (rawTargets[i] * 0.68 + left * 0.16 + right * 0.16) *
              BELL_ENVELOPE[i] *
              energyGate;
            const shaped = Math.pow(Math.min(1, Math.max(0, blended)), 1.15);
            const coeff = shaped > barLevels[i] ? 0.34 : 0.15;
            barLevels[i] += (shaped - barLevels[i]) * coeff;

            const heightPx = 4 + barLevels[i] * 16;
            islandWaveBars[i].style.height = `${heightPx.toFixed(1)}px`;
            islandWaveBars[i].style.opacity = String(0.62 + barLevels[i] * 0.38);
          }
        }

        pipState.waveRafId = pipWin.requestAnimationFrame(tick);
      };

      pipState.waveRafId = pipWin.requestAnimationFrame(tick);
    };

    const islandActions = pipDoc.createElement('div');
    islandActions.className = 'pip-island-actions';

    const islandPrevBtn = pipDoc.createElement('button');
    islandPrevBtn.id = 'pip-island-prev';
    islandPrevBtn.type = 'button';
    islandPrevBtn.className = 'pip-island-btn';
    islandPrevBtn.title = 'Previous video';
    islandPrevBtn.setAttribute('aria-label', 'Previous video');
    islandPrevBtn.appendChild(
      createSvgElement(pipDoc, '0 0 24 24', [{ d: 'M6 6h2v12H6zm3.5 6l8.5 6V6z' }])
    );
    addSessionListener(islandPrevBtn, 'click', (e) => {
      e.stopPropagation();
      triggerPreviousVideo();
      islandPrevBtn.blur();
    });

    const islandPlayBtn = pipDoc.createElement('button');
    islandPlayBtn.id = 'pip-island-play';
    islandPlayBtn.type = 'button';
    islandPlayBtn.className = 'pip-island-btn pip-island-btn--play';
    addSessionListener(islandPlayBtn, 'click', (e) => {
      e.stopPropagation();
      togglePlayPause();
      islandPlayBtn.blur();
    });

    const islandNextBtn = pipDoc.createElement('button');
    islandNextBtn.id = 'pip-island-next';
    islandNextBtn.type = 'button';
    islandNextBtn.className = 'pip-island-btn';
    islandNextBtn.title = 'Next video';
    islandNextBtn.setAttribute('aria-label', 'Next video');
    islandNextBtn.appendChild(
      createSvgElement(pipDoc, '0 0 24 24', [{ d: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z' }])
    );
    addSessionListener(islandNextBtn, 'click', (e) => {
      e.stopPropagation();
      triggerNextVideo();
      islandNextBtn.blur();
    });

    const islandExpandBtn = pipDoc.createElement('button');
    islandExpandBtn.id = 'pip-island-expand';
    islandExpandBtn.type = 'button';
    islandExpandBtn.className = 'pip-island-btn pip-island-btn--expand';
    islandExpandBtn.title = 'Expand (I)';
    islandExpandBtn.setAttribute('aria-label', 'Expand player');
    islandExpandBtn.appendChild(
      createSvgElement(pipDoc, '0 0 24 24', [
        {
          d: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
        },
      ])
    );

    const islandProgress = pipDoc.createElement('div');
    islandProgress.className = 'pip-island-progress';
    const islandProgressFill = pipDoc.createElement('div');
    islandProgressFill.id = 'pip-island-progress-fill';
    islandProgress.appendChild(islandProgressFill);

    islandActions.append(islandPrevBtn, islandPlayBtn, islandNextBtn, islandExpandBtn);
    islandPill.append(islandArtWrap, islandInfo, islandWave, islandActions, islandProgress);
    islandStage.appendChild(islandPill);
    islandPillElRef = islandPill;

    const clearIslandHover = () => {
      islandPill.classList.remove('island-hovered');
      if (pipState.isIslandMode) {
        clearHoverGuard();
      }
      try {
        const active = pipDoc.activeElement;
        if (active && islandPill.contains(active) && typeof active.blur === 'function') {
          active.blur();
        }
      } catch (_) {}
    };
    clearIslandHoverRef = clearIslandHover;

    const onIslandPointerActive = () => {
      islandPill.classList.add('island-hovered');
      startHoverGuard();
    };

    addSessionListener(islandPill, 'pointerenter', onIslandPointerActive);
    addSessionListener(islandPill, 'pointermove', onIslandPointerActive);
    addSessionListener(islandPill, 'pointerleave', clearIslandHover);
    addSessionListener(pipDoc.documentElement, 'mouseleave', clearIslandHover);
    addSessionListener(pipWin, 'blur', clearIslandHover);

    const enterIslandMode = () => {
      if (pipState.isIslandMode || !pipState.active) return;

      saveDimensions(pipWin);

      const beforeBounds = {
        left: pipWin.screenX,
        top: pipWin.screenY,
        width: pipWin.outerWidth,
        height: pipWin.outerHeight,
      };
      const frameW = Math.max(0, (pipWin.outerWidth || 0) - (pipWin.innerWidth || 0));
      const frameH = Math.max(0, (pipWin.outerHeight || 0) - (pipWin.innerHeight || 0));

      pipState.preIslandBounds = beforeBounds;
      pipState.preIslandInnerSize = {
        width: clampDimension(pipWin.innerWidth, MIN_WIDTH, MAX_WIDTH, savedPrefs.width),
        height: clampDimension(pipWin.innerHeight, MIN_HEIGHT, MAX_HEIGHT, savedPrefs.height),
      };

      const targetOuterW = Math.max(ISLAND_INNER_WIDTH + frameW, 300);
      const targetOuterH = Math.max(ISLAND_INNER_HEIGHT + frameH, 84);

      const scr = pipWin.screen || window.screen || {};
      const availLeft = Number.isFinite(scr.availLeft) ? scr.availLeft : 0;
      const availTop = Number.isFinite(scr.availTop) ? scr.availTop : 0;
      const availWidth = Number.isFinite(scr.availWidth) && scr.availWidth > 0 ? scr.availWidth : 1920;
      const targetLeft = Math.round(availLeft + (availWidth - targetOuterW) / 2);
      const targetTop = Math.round(availTop + 12);

      pipState.isIslandMode = true;
      clearIslandHover();
      root.classList.add('mode-island');
      clearHideTimer();
      root.classList.remove('controls-visible');
      startWaveVisualizer();

      try {
        pipWin.resizeTo(targetOuterW, targetOuterH);
      } catch (_) {
        // Ignore if browser disallows resizeTo in this context.
      }

      const afterBounds = {
        left: pipWin.screenX,
        top: pipWin.screenY,
        width: pipWin.outerWidth,
        height: pipWin.outerHeight,
      };

      snapPiPWindowBounds(afterBounds, beforeBounds, {
        left: targetLeft,
        top: targetTop,
        width: targetOuterW,
        height: targetOuterH,
      }).then((res) => {
        if (res && res.previousBounds && pipState.isIslandMode && pipState.preIslandBounds) {
          if (Number.isFinite(res.previousBounds.left)) {
            pipState.preIslandBounds.left = res.previousBounds.left;
          }
          if (Number.isFinite(res.previousBounds.top)) {
            pipState.preIslandBounds.top = res.previousBounds.top;
          }
        }
      });
    };

    const exitIslandMode = () => {
      if (!pipState.isIslandMode || !pipState.active) return;

      const islandBounds = {
        left: pipWin.screenX,
        top: pipWin.screenY,
        width: pipWin.outerWidth,
        height: pipWin.outerHeight,
      };
      const savedPreBounds = pipState.preIslandBounds;
      const savedInner = pipState.preIslandInnerSize;
      const frameW = Math.max(0, (pipWin.outerWidth || 0) - (pipWin.innerWidth || 0));
      const frameH = Math.max(0, (pipWin.outerHeight || 0) - (pipWin.innerHeight || 0));

      const rawInnerW =
        savedInner && Number.isFinite(savedInner.width) && savedInner.width >= 360
          ? savedInner.width
          : savedPrefs.width >= 360
            ? savedPrefs.width
            : DEFAULT_WIDTH;
      const rawInnerH =
        savedInner && Number.isFinite(savedInner.height) && savedInner.height >= 200
          ? savedInner.height
          : savedPrefs.height >= 200
            ? savedPrefs.height
            : DEFAULT_HEIGHT;

      const targetInnerW = Math.min(MAX_WIDTH, Math.max(440, rawInnerW));
      const targetInnerH = Math.min(MAX_HEIGHT, Math.max(250, rawInnerH));
      const restoreW = Math.round(targetInnerW + frameW);
      const restoreH = Math.round(targetInnerH + frameH);

      pipState.isIslandMode = false;
      clearIslandHover();
      stopWaveVisualizer();
      root.classList.remove('mode-island');
      pipState.preIslandBounds = null;
      pipState.preIslandInnerSize = null;

      try {
        pipWin.resizeTo(restoreW, restoreH);
      } catch (_) {
        // Ignore if browser disallows resizeTo in this context.
      }

      const afterBounds = {
        left: pipWin.screenX,
        top: pipWin.screenY,
        width: pipWin.outerWidth,
        height: pipWin.outerHeight,
      };

      const targetRestoreBounds = {
        width: restoreW,
        height: restoreH,
      };
      if (savedPreBounds && Number.isFinite(savedPreBounds.left) && Number.isFinite(savedPreBounds.top)) {
        const scr = pipWin.screen || window.screen || {};
        const availLeft = Number.isFinite(scr.availLeft) ? scr.availLeft : 0;
        const availTop = Number.isFinite(scr.availTop) ? scr.availTop : 0;
        const availWidth =
          Number.isFinite(scr.availWidth) && scr.availWidth > 0 ? scr.availWidth : 1920;
        const availHeight =
          Number.isFinite(scr.availHeight) && scr.availHeight > 0 ? scr.availHeight : 1080;
        const maxLeft = Math.max(availLeft, availLeft + availWidth - restoreW);
        const maxTop = Math.max(availTop, availTop + availHeight - restoreH);
        targetRestoreBounds.left = Math.min(maxLeft, Math.max(availLeft, Math.round(savedPreBounds.left)));
        targetRestoreBounds.top = Math.min(maxTop, Math.max(availTop, Math.round(savedPreBounds.top)));
      }
      snapPiPWindowBounds(afterBounds, islandBounds, targetRestoreBounds);

      isHoveringControls = false;
      isScrubbing = false;
      showControls();
      syncMarquee();
      pipWin.requestAnimationFrame(() => {
        syncLayoutClearance();
        if (isLyricsMode()) syncActiveLyricLine(true);
      });
    };

    const toggleIslandMode = () => {
      if (pipState.isIslandMode) {
        exitIslandMode();
      } else {
        enterIslandMode();
      }
    };

    addSessionListener(islandExpandBtn, 'click', (e) => {
      e.stopPropagation();
      exitIslandMode();
    });

    addSessionListener(islandPill, 'click', (e) => {
      e.stopPropagation();
      exitIslandMode();
    });

    const islandBtn = pipDoc.createElement('button');
    islandBtn.id = 'pip-island-btn';
    islandBtn.type = 'button';
    islandBtn.className = 'pip-glass-pill pip-glass-pill--icon';
    islandBtn.title = 'Dynamic Island (I)';
    islandBtn.setAttribute('aria-label', 'Minimize to Dynamic Island');
    islandBtn.appendChild(
      createSvgElement(pipDoc, '0 0 24 24', [
        {
          d: 'M7 7h10a5 5 0 0 1 0 10H7A5 5 0 0 1 7 7zm1 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm5 .5a1 1 0 0 0-1 1v0a1 1 0 0 0 2 0v0a1 1 0 0 0-1-1zm3-.5a1 1 0 0 0-1 1v1a1 1 0 0 0 2 0v-1a1 1 0 0 0-1-1z',
        },
      ])
    );
    addSessionListener(islandBtn, 'click', (e) => {
      e.stopPropagation();
      toggleIslandMode();
    });

    const returnBtn = pipDoc.createElement('button');
    returnBtn.id = 'pip-return-btn';
    returnBtn.type = 'button';
    returnBtn.className = 'pip-glass-pill';
    returnBtn.title = 'Return to tab (Esc)';
    returnBtn.setAttribute('aria-label', 'Return to tab');
    const returnIcon = createSvgElement(pipDoc, '0 0 24 24', [
      {
        d: 'M19 19H5V5h7V3H5c-1.11 0-2 .9-2 2v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z',
      },
    ]);
    const returnLabel = pipDoc.createElement('span');
    returnLabel.textContent = 'Tab';
    returnBtn.append(returnIcon, returnLabel);
    addSessionListener(returnBtn, 'click', (e) => {
      e.stopPropagation();
      closePiP();
    });

    topActions.append(lyricsBtn, modeBtn, islandBtn, returnBtn);
    topBar.append(topMeta, topActions);
    topBarElRef = topBar;

    const syncTrackMeta = () => {
      const title = getVideoTitle();
      const channel = getChannelName();
      const videoId = getVideoId();

      musicTitlePrimary.textContent = title;
      musicTitleClone.textContent = title;
      musicChannelEl.textContent = channel;
      islandTitleEl.textContent = title;
      islandArtistEl.textContent = channel;
      topChannelEl.textContent = channel ? `· ${channel}` : '';
      syncTopTitleText();

      if (pipState.placeholderTitleEl) {
        pipState.placeholderTitleEl.textContent = title;
      }
      if (pipState.placeholderChannelEl) {
        pipState.placeholderChannelEl.textContent = channel;
      }

      try {
        pipDoc.title = channel && channel !== 'YouTube' ? `${title} — ${channel}` : title;
      } catch (_) {
        // Ignore title errors.
      }

      if (videoId !== currentVideoId) {
        currentVideoId = videoId;
        const thumbUrl = getThumbnailUrl(videoId);
        if (thumbUrl) {
          root.style.setProperty('--pip-thumb-url', `url("${thumbUrl}")`);
          root.classList.add('has-thumb');
          artImg.src = thumbUrl;
          topMiniArt.src = thumbUrl;
          islandArtImg.src = thumbUrl;
          ambientImgA.src = thumbUrl;
          ambientImgB.src = thumbUrl;
          if (pipState.placeholderBgImg) pipState.placeholderBgImg.src = thumbUrl;
          if (pipState.placeholderArtImg) pipState.placeholderArtImg.src = thumbUrl;
        } else {
          root.style.removeProperty('--pip-thumb-url');
          root.classList.remove('has-thumb');
          artImg.classList.add('is-hidden');
          topMiniArt.classList.add('is-hidden');
          islandArtImg.classList.add('is-hidden');
          ambientImgA.classList.add('is-hidden');
          ambientImgB.classList.add('is-hidden');
          artImg.removeAttribute('src');
          topMiniArt.removeAttribute('src');
          islandArtImg.removeAttribute('src');
          ambientImgA.removeAttribute('src');
          ambientImgB.removeAttribute('src');
          if (pipState.placeholderBgImg) {
            pipState.placeholderBgImg.classList.add('is-hidden');
            pipState.placeholderBgImg.removeAttribute('src');
          }
          if (pipState.placeholderArtImg) {
            pipState.placeholderArtImg.classList.add('is-hidden');
            pipState.placeholderArtImg.removeAttribute('src');
          }
        }
      }

      syncMarquee();
    };

    pipState.syncTrackMeta = syncTrackMeta;

    // --- Bottom Liquid-Glass Dock ---
    const controls = pipDoc.createElement('div');
    controls.id = 'pip-controls';
    controlsElRef = controls;

    // 1. Apple Music Scrubber Block
    const progressBlock = pipDoc.createElement('div');
    progressBlock.id = 'pip-progress-block';

    const scrubber = pipDoc.createElement('div');
    scrubber.id = 'pip-scrubber';
    scrubber.setAttribute('role', 'slider');
    scrubber.setAttribute('aria-label', 'Seek video');
    scrubber.setAttribute('aria-valuemin', '0');

    const track = pipDoc.createElement('div');
    track.className = 'pip-progress-track';
    const bufferedBar = pipDoc.createElement('div');
    bufferedBar.className = 'pip-progress-buffered';
    const playedBar = pipDoc.createElement('div');
    playedBar.className = 'pip-progress-played';
    track.append(bufferedBar, playedBar);

    const thumb = pipDoc.createElement('div');
    thumb.className = 'pip-progress-thumb';

    const scrubTooltip = pipDoc.createElement('div');
    scrubTooltip.id = 'pip-scrub-tooltip';
    scrubTooltip.className = 'is-hidden';
    scrubTooltip.textContent = '0:00';

    scrubber.append(track, thumb, scrubTooltip);

    const timeRow = pipDoc.createElement('div');
    timeRow.className = 'pip-time-row';
    const timeElapsedEl = pipDoc.createElement('span');
    timeElapsedEl.id = 'pip-time-elapsed';
    timeElapsedEl.textContent = '0:00';
    const timeRemainingEl = pipDoc.createElement('span');
    timeRemainingEl.id = 'pip-time-remaining';
    timeRemainingEl.textContent = '-0:00';
    timeRemainingEl.title = 'Click to toggle remaining / total time';

    timeRow.append(timeElapsedEl, timeRemainingEl);
    progressBlock.append(scrubber, timeRow);

    const formatEndTimestamp = (current, duration) => {
      if (showRemainingTime) {
        const rem = Math.max(0, duration - current);
        return `-${formatTime(rem)}`;
      }
      return formatTime(duration);
    };

    const syncProgress = () => {
      const duration = video.duration;
      const current = video.currentTime || 0;

      if (duration === Infinity) {
        playedBar.style.width = '100%';
        thumb.style.left = '100%';
        bufferedBar.style.width = '100%';
        islandProgressFill.style.width = '100%';
        timeElapsedEl.textContent = '● LIVE';
        timeRemainingEl.textContent = '';
        scrubTooltip.classList.add('is-hidden');
        return;
      }

      if (!Number.isFinite(duration) || duration <= 0) {
        playedBar.style.width = '0%';
        thumb.style.left = '0%';
        bufferedBar.style.width = '0%';
        islandProgressFill.style.width = '0%';
        timeElapsedEl.textContent = '0:00';
        timeRemainingEl.textContent = showRemainingTime ? '-0:00' : '0:00';
        scrubTooltip.classList.add('is-hidden');
        return;
      }

      if (!isScrubbing) {
        const pct = Math.min(100, Math.max(0, (current / duration) * 100));
        playedBar.style.width = `${pct}%`;
        thumb.style.left = `${pct}%`;
        islandProgressFill.style.width = `${pct}%`;
        timeElapsedEl.textContent = formatTime(current);
        timeRemainingEl.textContent = formatEndTimestamp(current, duration);
        scrubber.setAttribute('aria-valuemax', String(Math.floor(duration)));
        scrubber.setAttribute('aria-valuenow', String(Math.floor(current)));
      }

      let bufferedEnd = 0;
      const ranges = video.buffered;
      if (ranges && ranges.length > 0) {
        for (let i = 0; i < ranges.length; i++) {
          if (current >= ranges.start(i) && current <= ranges.end(i)) {
            bufferedEnd = ranges.end(i);
            break;
          }
        }
        if (bufferedEnd === 0) {
          bufferedEnd = ranges.end(ranges.length - 1);
        }
      }
      const bufPct = Math.min(100, Math.max(0, (bufferedEnd / duration) * 100));
      bufferedBar.style.width = `${bufPct}%`;
    };

    addSessionListener(timeRemainingEl, 'click', (e) => {
      e.stopPropagation();
      showRemainingTime = !showRemainingTime;
      syncProgress();
      showControls();
    });

    const getScrubRatio = (clientX) => {
      const rect = scrubber.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    };

    const updateScrubTooltip = (ratio) => {
      const duration = video.duration;
      if (!Number.isFinite(duration) || duration <= 0) {
        scrubTooltip.classList.add('is-hidden');
        return;
      }
      const clampedPct = Math.min(92, Math.max(8, ratio * 100));
      scrubTooltip.style.setProperty('--scrub-pct', `${clampedPct}%`);
      scrubTooltip.textContent = formatTime(ratio * duration);
      scrubTooltip.classList.remove('is-hidden');
    };

    const applyScrubPreview = (ratio) => {
      const duration = video.duration;
      if (!Number.isFinite(duration) || duration <= 0) return;
      const pct = ratio * 100;
      const targetTime = ratio * duration;
      playedBar.style.width = `${pct}%`;
      thumb.style.left = `${pct}%`;
      timeElapsedEl.textContent = formatTime(targetTime);
      timeRemainingEl.textContent = formatEndTimestamp(targetTime, duration);
      updateScrubTooltip(ratio);
    };

    const commitScrub = (ratio) => {
      const duration = video.duration;
      if (Number.isFinite(duration) && duration > 0) {
        video.currentTime = ratio * duration;
      }
    };

    addSessionListener(scrubber, 'pointerdown', (e) => {
      if (e.button !== 0 || !Number.isFinite(video.duration) || video.duration <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      isScrubbing = true;
      scrubber.classList.add('is-scrubbing');
      try {
        scrubber.setPointerCapture(e.pointerId);
      } catch (_) {}
      clearHideTimer();
      root.classList.add('controls-visible');

      const ratio = getScrubRatio(e.clientX);
      applyScrubPreview(ratio);
      commitScrub(ratio);
    });

    addSessionListener(scrubber, 'pointermove', (e) => {
      const ratio = getScrubRatio(e.clientX);
      updateScrubTooltip(ratio);
      if (!isScrubbing) return;
      applyScrubPreview(ratio);
      commitScrub(ratio);
    });

    const endScrub = (e) => {
      if (!isScrubbing) return;
      isScrubbing = false;
      scrubber.classList.remove('is-scrubbing');
      try {
        if (scrubber.hasPointerCapture(e.pointerId)) {
          scrubber.releasePointerCapture(e.pointerId);
        }
      } catch (_) {}
      syncProgress();
      scheduleHide();
    };

    addSessionListener(scrubber, 'pointerup', endScrub);
    addSessionListener(scrubber, 'pointercancel', endScrub);

    // 2. Control Grid (Transport + Volume + Utilities)
    const controlsGrid = pipDoc.createElement('div');
    controlsGrid.id = 'pip-controls-grid';

    const transportGroup = pipDoc.createElement('div');
    transportGroup.className = 'pip-transport';

    const utilitiesGroup = pipDoc.createElement('div');
    utilitiesGroup.className = 'pip-utilities';

    const prevBtn = pipDoc.createElement('button');
    prevBtn.id = 'pip-prev-btn';
    prevBtn.type = 'button';
    prevBtn.className = 'pip-ctrl-btn';
    prevBtn.title = 'Previous video';
    prevBtn.setAttribute('aria-label', 'Previous video');
    prevBtn.appendChild(
      createSvgElement(pipDoc, '0 0 24 24', [
        { d: 'M6 6h2v12H6zm3.5 6l8.5 6V6z' },
      ])
    );
    addSessionListener(prevBtn, 'click', (e) => {
      e.stopPropagation();
      triggerPreviousVideo();
      showControls();
    });

    const backBtn = pipDoc.createElement('button');
    backBtn.id = 'pip-back-btn';
    backBtn.type = 'button';
    backBtn.className = 'pip-ctrl-btn pip-ctrl-btn--text';
    backBtn.textContent = '-10';
    backBtn.title = 'Rewind 10s (J)';
    backBtn.setAttribute('aria-label', 'Rewind 10 seconds');
    addSessionListener(backBtn, 'click', (e) => {
      e.stopPropagation();
      seekBy(-10);
      showHudToast('-10s');
      showControls();
    });

    const playBtn = pipDoc.createElement('button');
    playBtn.id = 'pip-play-btn';
    playBtn.type = 'button';
    playBtn.className = 'pip-ctrl-btn pip-ctrl-btn--play';
    addSessionListener(playBtn, 'click', (e) => {
      e.stopPropagation();
      togglePlayPause();
      showControls();
    });

    const fwdBtn = pipDoc.createElement('button');
    fwdBtn.id = 'pip-fwd-btn';
    fwdBtn.type = 'button';
    fwdBtn.className = 'pip-ctrl-btn pip-ctrl-btn--text';
    fwdBtn.textContent = '+10';
    fwdBtn.title = 'Forward 10s (L)';
    fwdBtn.setAttribute('aria-label', 'Forward 10 seconds');
    addSessionListener(fwdBtn, 'click', (e) => {
      e.stopPropagation();
      seekBy(10);
      showHudToast('+10s');
      showControls();
    });

    const nextBtn = pipDoc.createElement('button');
    nextBtn.id = 'pip-next-btn';
    nextBtn.type = 'button';
    nextBtn.className = 'pip-ctrl-btn';
    nextBtn.title = 'Next video';
    nextBtn.setAttribute('aria-label', 'Next video');
    nextBtn.appendChild(
      createSvgElement(pipDoc, '0 0 24 24', [
        { d: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z' },
      ])
    );
    addSessionListener(nextBtn, 'click', (e) => {
      e.stopPropagation();
      triggerNextVideo();
      showControls();
    });

    const volumeWrap = pipDoc.createElement('div');
    volumeWrap.className = 'pip-volume-wrap';

    const muteBtn = pipDoc.createElement('button');
    muteBtn.id = 'pip-mute-btn';
    muteBtn.type = 'button';
    muteBtn.className = 'pip-ctrl-btn';
    addSessionListener(muteBtn, 'click', (e) => {
      e.stopPropagation();
      toggleMute();
      showHudToast(video.muted ? 'Muted' : `Volume ${Math.round(video.volume * 100)}%`);
      showControls();
      muteBtn.blur();
    });

    const volumeSlider = pipDoc.createElement('input');
    volumeSlider.type = 'range';
    volumeSlider.className = 'pip-volume-slider';
    volumeSlider.min = '0';
    volumeSlider.max = '1';
    volumeSlider.step = '0.02';
    volumeSlider.setAttribute('aria-label', 'Volume');

    addSessionListener(volumeSlider, 'pointerdown', (e) => {
      e.stopPropagation();
      isScrubbing = true;
      clearHideTimer();
      root.classList.add('controls-visible');
    });
    const endVolScrub = () => {
      if (isScrubbing) {
        isScrubbing = false;
        scheduleHide();
      }
    };
    addSessionListener(volumeSlider, 'pointerup', endVolScrub);
    addSessionListener(volumeSlider, 'pointercancel', endVolScrub);
    addSessionListener(volumeSlider, 'change', endVolScrub);
    addSessionListener(pipWin, 'pointerup', endVolScrub);

    addSessionListener(volumeSlider, 'input', (e) => {
      e.stopPropagation();
      const val = Number(volumeSlider.value);
      video.volume = val;
      video.muted = val === 0;
      if (val > 0) lastNonZeroVolume = val;
      showControls();
    });

    const volMaxIcon = createSvgElement(pipDoc, '0 0 24 24', [
      {
        d: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
      },
    ]);
    volMaxIcon.classList.add('pip-vol-max-icon');

    volumeWrap.append(muteBtn, volumeSlider, volMaxIcon);

    // Utilities: Speed cycler, CC toggle, Caption font-size cycler
    const speedBtn = pipDoc.createElement('button');
    speedBtn.id = 'pip-speed-btn';
    speedBtn.type = 'button';
    speedBtn.className = 'pip-ctrl-btn pip-ctrl-btn--text';

    const syncSpeedBtn = () => {
      const rate = video.playbackRate || 1;
      speedBtn.textContent = `${rate}x`;
      speedBtn.title = `Playback speed (${rate}x)`;
      speedBtn.setAttribute('aria-label', `Playback speed ${rate}x`);
      speedBtn.classList.toggle('is-active', rate !== 1);
    };

    if (SPEED_STEPS.includes(savedPrefs.playbackRate) && video.playbackRate !== savedPrefs.playbackRate) {
      video.playbackRate = savedPrefs.playbackRate;
    }

    addSessionListener(speedBtn, 'click', (e) => {
      e.stopPropagation();
      const current = video.playbackRate || 1;
      const idx = SPEED_STEPS.indexOf(current);
      const nextRate = idx >= 0 ? SPEED_STEPS[(idx + 1) % SPEED_STEPS.length] : SPEED_STEPS[0];
      video.playbackRate = nextRate;
      savedPrefs.playbackRate = nextRate;
      persistPref({ pipPlaybackRate: nextRate });
      syncSpeedBtn();
      showHudToast(`${nextRate}x`);
      showControls();
    });

    const ccBtn = pipDoc.createElement('button');
    ccBtn.id = 'pip-cc-btn';
    ccBtn.type = 'button';
    ccBtn.className = 'pip-ctrl-btn';
    ccBtn.title = 'Subtitles/closed captions (C)';
    ccBtn.setAttribute('aria-label', 'Subtitles/closed captions');
    ccBtn.appendChild(
      createSvgElement(pipDoc, '0 0 24 24', [
        {
          d: 'M19 4H5c-1.11 0-2 .9-2 2v12c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1c0 .55-.45 1-1 1H7c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1c0 .55-.45 1-1 1h-3c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1z',
        },
      ])
    );
    addSessionListener(ccBtn, 'click', (e) => {
      e.stopPropagation();
      toggleYouTubeCaptions();
      showControls();
    });

    const syncSubtitlesBtn = () => {
      const ytSubBtn = document.querySelector('#movie_player .ytp-subtitles-button');
      const available = Boolean(
        ytSubBtn &&
          !ytSubBtn.disabled &&
          ytSubBtn.getAttribute('aria-disabled') !== 'true' &&
          window.getComputedStyle(ytSubBtn).display !== 'none'
      );
      const pressed = Boolean(ytSubBtn && ytSubBtn.getAttribute('aria-pressed') === 'true');
      root.classList.toggle('cc-enabled', pressed);
      ccBtn.classList.toggle('is-cc-active', pressed);
      ccBtn.classList.toggle('is-unavailable', !available);
      ccBtn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    };

    const attachSubtitlesObserver = () => {
      const ytSubBtn = document.querySelector('#movie_player .ytp-subtitles-button');
      const needsReattach =
        ytSubBtn !== pipState.observedSubtitlesBtn ||
        (pipState.observedSubtitlesBtn && !pipState.observedSubtitlesBtn.isConnected);

      if (needsReattach) {
        if (pipState.subtitlesBtnObserver) {
          pipState.subtitlesBtnObserver.disconnect();
          pipState.subtitlesBtnObserver = null;
        }
        pipState.observedSubtitlesBtn = ytSubBtn || null;
        if (ytSubBtn) {
          pipState.subtitlesBtnObserver = new MutationObserver(syncSubtitlesBtn);
          pipState.subtitlesBtnObserver.observe(ytSubBtn, {
            attributes: true,
            attributeFilter: ['aria-pressed', 'disabled', 'aria-disabled', 'style'],
          });
        }
      }
      syncSubtitlesBtn();
    };

    pipState.syncSubtitlesBtn = attachSubtitlesObserver;
    attachSubtitlesObserver();

    const captionSizeBtn = pipDoc.createElement('button');
    captionSizeBtn.id = 'pip-caption-size-btn';
    captionSizeBtn.type = 'button';
    captionSizeBtn.className = 'pip-ctrl-btn pip-ctrl-btn--text';

    const syncCaptionSizeBtn = () => {
      const cfg = getCaptionSizeConfig(savedPrefs.captionSize);
      captionSizeBtn.textContent = cfg.key;
      captionSizeBtn.title = `Caption size: ${cfg.name} (${cfg.px}px)`;
      captionSizeBtn.setAttribute('aria-label', `Caption size ${cfg.name}`);
      applyCaptionFontSize(captionsEl, cfg.key);
    };

    addSessionListener(captionSizeBtn, 'click', (e) => {
      e.stopPropagation();
      const idx = CAPTION_SIZES.findIndex((s) => s.key === savedPrefs.captionSize);
      const nextCfg = CAPTION_SIZES[(idx + 1) % CAPTION_SIZES.length];
      savedPrefs.captionSize = nextCfg.key;
      persistPref({ pipCaptionSize: nextCfg.key });
      syncCaptionSizeBtn();
      showHudToast(`Captions ${nextCfg.key}`);
      showControls();
    });

    const syncPlayIcon = () => {
      const isPaused = video.paused;
      root.classList.toggle('is-playing', !isPaused);
      syncTopTitleText();
      const label = isPaused ? 'Play' : 'Pause';
      const pathD = isPaused ? 'M8 5v14l11-7z' : 'M6 19h4V5H6v14zm8-14v14h4V5h-4z';

      playBtn.title = isPaused ? 'Play (Space / K)' : 'Pause (Space / K)';
      playBtn.setAttribute('aria-label', label);
      playBtn.replaceChildren(createSvgElement(pipDoc, '0 0 24 24', [{ d: pathD }]));

      islandPlayBtn.title = playBtn.title;
      islandPlayBtn.setAttribute('aria-label', label);
      islandPlayBtn.replaceChildren(createSvgElement(pipDoc, '0 0 24 24', [{ d: pathD }]));
    };

    const syncVolumeUI = () => {
      const effectiveVol = video.muted ? 0 : video.volume;
      if (video.volume > 0) lastNonZeroVolume = video.volume;
      const isMuted = effectiveVol === 0;
      muteBtn.title = isMuted ? 'Unmute (M)' : 'Mute (M)';
      muteBtn.setAttribute('aria-label', isMuted ? 'Unmute' : 'Mute');
      const icon = createSvgElement(pipDoc, '0 0 24 24', [
        {
          d: isMuted
            ? 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z'
            : 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
        },
      ]);
      muteBtn.replaceChildren(icon);

      volumeSlider.value = String(effectiveVol);
      volumeSlider.style.setProperty('--vol-pct', `${Math.round(effectiveVol * 100)}%`);

      if (pipState.isIslandMode && !video.paused && !video.muted && video.volume > 0 && pipState.waveRafId === null) {
        startWaveVisualizer();
      }
    };

    const onPlay = () => {
      syncPlayIcon();
      scheduleHide();
      if (pipState.isIslandMode) {
        startWaveVisualizer();
      } else {
        const existingGraph = audioGraphByVideo.get(video);
        if (existingGraph && existingGraph.audioCtx && existingGraph.audioCtx.state === 'suspended') {
          existingGraph.audioCtx.resume().catch(() => {});
        }
      }
    };

    const onPause = () => {
      syncPlayIcon();
      clearHideTimer();
      stopWaveVisualizer();
      if (!pipState.isIslandMode) {
        root.classList.add('controls-visible');
      }
    };

    const onVideoSwitch = () => {
      if (pipState.active) {
        resyncActivePiPForVideoChange();
      }
    };

    pipState.syncProgress = syncProgress;
    pipState.syncPlayIcon = syncPlayIcon;
    pipState.syncSpeedBtn = syncSpeedBtn;

    const onTimeUpdate = () => {
      syncProgress();
      syncActiveLyricLine(false);
    };

    const onSeeked = () => {
      syncProgress();
      syncActiveLyricLine(true);
    };

    addSessionListener(video, 'play', onPlay);
    addSessionListener(video, 'pause', onPause);
    addSessionListener(video, 'volumechange', syncVolumeUI);
    addSessionListener(video, 'timeupdate', onTimeUpdate);
    addSessionListener(video, 'progress', syncProgress);
    addSessionListener(video, 'loadedmetadata', onVideoSwitch);
    addSessionListener(video, 'durationchange', syncProgress);
    addSessionListener(video, 'seeking', syncProgress);
    addSessionListener(video, 'seeked', onSeeked);
    addSessionListener(video, 'ratechange', syncSpeedBtn);
    addSessionListener(video, 'emptied', onVideoSwitch);

    // Auto-hide interaction listeners
    const onRootPointerActivity = (e) => {
      const target = e && e.target;
      if (target && typeof target.nodeType === 'number') {
        isHoveringControls = controls.contains(target) || topBar.contains(target);
      }
      if (isHoveringControls) {
        startHoverGuard();
      }
      showControls();
    };
    addSessionListener(root, 'mousemove', onRootPointerActivity);
    addSessionListener(root, 'pointermove', onRootPointerActivity);
    addSessionListener(root, 'pointerdown', onRootPointerActivity);

    const hideControlsOnLeave = () => {
      isHoveringControls = false;
      if (!pipState.isIslandMode) {
        clearHoverGuard();
      }
      if (!scrubber.classList.contains('is-scrubbing')) {
        isScrubbing = false;
      }
      if (!video.paused && !isScrubbing) {
        clearHideTimer();
        root.classList.remove('controls-visible');
      }
    };
    addSessionListener(pipDoc.documentElement, 'mouseleave', hideControlsOnLeave);
    addSessionListener(pipDoc.documentElement, 'pointerleave', hideControlsOnLeave);
    addSessionListener(pipWin, 'pointerout', (e) => {
      if (!e.relatedTarget) {
        clearIslandHover();
        hideControlsOnLeave();
      }
    });
    addSessionListener(pipWin, 'blur', () => {
      isScrubbing = false;
      scrubber.classList.remove('is-scrubbing');
      hideControlsOnLeave();
    });

    const onBarEnter = () => {
      isHoveringControls = true;
      clearHideTimer();
      root.classList.add('controls-visible');
      startHoverGuard();
    };
    const onBarLeave = () => {
      isHoveringControls = false;
      clearHoverGuard();
      scheduleHide();
    };
    addSessionListener(controls, 'pointerenter', onBarEnter);
    addSessionListener(controls, 'pointerleave', onBarLeave);
    addSessionListener(topBar, 'pointerenter', onBarEnter);
    addSessionListener(topBar, 'pointerleave', onBarLeave);

    transportGroup.append(backBtn, prevBtn, playBtn, nextBtn, fwdBtn);
    utilitiesGroup.append(speedBtn, ccBtn, captionSizeBtn);
    controlsGrid.append(transportGroup, volumeWrap, utilitiesGroup);
    controls.append(progressBlock, controlsGrid);

    const syncLayoutClearance = () => {
      if (!pipState.active) return;
      const controlsHeight = controls.offsetHeight || 0;
      const clearance = controlsHeight > 0 ? Math.ceil(controlsHeight) + 16 : 128;
      root.style.setProperty('--pip-controls-clearance', `${clearance}px`);

      const captionsHeight =
        captionsEl.hidden || captionsEl.classList.contains('is-empty')
          ? 0
          : Math.ceil(captionsEl.offsetHeight || 0);
      root.style.setProperty('--pip-captions-height', `${captionsHeight}px`);
      if (isLyricsMode()) {
        pipWin.requestAnimationFrame(() => syncActiveLyricLine(true));
      }
    };

    pipState.syncLayoutClearance = syncLayoutClearance;
    try {
      if (typeof ResizeObserver === 'function') {
        pipState.layoutObserver = new ResizeObserver(syncLayoutClearance);
        pipState.layoutObserver.observe(controls);
        pipState.layoutObserver.observe(captionsEl);
        pipState.layoutObserver.observe(root);
      }
    } catch (_) {
      // Ignore ResizeObserver errors if unsupported.
    }

    syncTrackMeta();
    applyViewMode(savedPrefs.viewMode);
    applyLyricsMode(savedPrefs.viewMode === 'music' && savedPrefs.lyricsOpen);
    syncPlayIcon();
    syncVolumeUI();
    syncProgress();
    syncSpeedBtn();
    syncCaptionSizeBtn();
    showControls();
    syncLayoutClearance();

    return {
      ambientBg,
      musicStage,
      lyricsStage,
      islandStage,
      hudToast,
      topBar,
      controls,
      volumeSlider,
      showControls,
      showHudToast,
      togglePlayPause,
      seekBy,
      toggleMute,
      toggleViewMode,
      toggleLyricsMode,
      toggleIslandMode,
      syncLayoutClearance,
    };
  }

  function resyncActivePiPForVideoChange() {
    if (!pipState.active || !pipState.pipWindow || pipState.pipWindow.closed) return;

    if (pipState.metaSyncTimer) {
      clearTimeout(pipState.metaSyncTimer);
      pipState.metaSyncTimer = null;
    }

    const nextVideoId = getVideoId();
    if (nextVideoId !== pipState.lyricsVideoId) {
      pipState.lyricsCues = [];
      pipState.lyricsActiveIndex = -1;
    }

    if (typeof pipState.syncTrackMeta === 'function') {
      pipState.syncTrackMeta();
      pipState.metaSyncTimer = setTimeout(() => {
        pipState.metaSyncTimer = null;
        if (pipState.active && typeof pipState.syncTrackMeta === 'function') {
          pipState.syncTrackMeta();
        }
      }, 450);
    } else {
      try {
        pipState.pipWindow.document.title = getVideoTitle();
      } catch (_) {
        // Ignore document title errors.
      }
    }

    const player = document.getElementById('movie_player');
    if (player && pipState.placeholder && !pipState.placeholder.isConnected) {
      player.appendChild(pipState.placeholder);
    }

    pipState.lastCaptionText = '';
    startCaptionMirroring();

    if (
      pipState.rootEl &&
      pipState.rootEl.classList.contains('mode-music') &&
      pipState.rootEl.classList.contains('mode-lyrics') &&
      typeof pipState.requestLyricsForCurrentVideo === 'function'
    ) {
      pipState.requestLyricsForCurrentVideo();
    }

    if (typeof pipState.syncProgress === 'function') pipState.syncProgress();
    if (typeof pipState.syncPlayIcon === 'function') pipState.syncPlayIcon();
    if (typeof pipState.syncSpeedBtn === 'function') pipState.syncSpeedBtn();
    if (typeof pipState.syncSubtitlesBtn === 'function') pipState.syncSubtitlesBtn();

    updateButtonState(true);
  }

  function restoreVideo(options = {}) {
    if (!pipState.active) return;
    if (typeof pipState.stopWaveVisualizer === 'function') {
      pipState.stopWaveVisualizer();
    }
    pipState.active = false;
    pipState.isIslandMode = false;
    pipState.preIslandBounds = null;
    pipState.preIslandInnerSize = null;
    pipState.waveRafId = null;
    pipState.stopWaveVisualizer = null;

    const skipDomRestore = Boolean(options.skipDomRestore);

    if (pipState.listenerCleanups.length > 0) {
      const cleanups = pipState.listenerCleanups.splice(0);
      for (const cleanup of cleanups) {
        cleanup();
      }
    }

    if (pipState.resizeTimer) {
      clearTimeout(pipState.resizeTimer);
      pipState.resizeTimer = null;
    }

    if (pipState.hideControlsTimer) {
      clearTimeout(pipState.hideControlsTimer);
      pipState.hideControlsTimer = null;
    }

    if (pipState.hoverGuardTimer) {
      clearInterval(pipState.hoverGuardTimer);
      pipState.hoverGuardTimer = null;
    }

    if (pipState.metaSyncTimer) {
      clearTimeout(pipState.metaSyncTimer);
      pipState.metaSyncTimer = null;
    }

    if (pipState.hudToastTimer) {
      clearTimeout(pipState.hudToastTimer);
      pipState.hudToastTimer = null;
    }

    if (pipState.lyricsRetryTimer) {
      clearTimeout(pipState.lyricsRetryTimer);
      pipState.lyricsRetryTimer = null;
    }

    if (!skipDomRestore && pipState.pipWindow && !pipState.pipWindow.closed) {
      saveDimensions(pipState.pipWindow);
    }

    stopCaptionMirroring();

    if (pipState.subtitlesBtnObserver) {
      pipState.subtitlesBtnObserver.disconnect();
      pipState.subtitlesBtnObserver = null;
    }
    if (pipState.layoutObserver) {
      pipState.layoutObserver.disconnect();
      pipState.layoutObserver = null;
    }
    pipState.observedSubtitlesBtn = null;
    pipState.syncSubtitlesBtn = null;
    pipState.syncProgress = null;
    pipState.syncPlayIcon = null;
    pipState.syncSpeedBtn = null;
    pipState.syncTrackMeta = null;
    pipState.syncMarquee = null;
    pipState.syncLayoutClearance = null;
    pipState.requestLyricsForCurrentVideo = null;
    pipState.syncActiveLyricLine = null;
    pipState.lyricsCues = [];
    pipState.lyricsVideoId = '';
    pipState.lyricsActiveIndex = -1;
    pipState.placeholderBgImg = null;
    pipState.placeholderArtImg = null;
    pipState.placeholderTitleEl = null;
    pipState.placeholderChannelEl = null;

    if (!skipDomRestore) {
      try {
        if (pipState.placeholder) {
          pipState.placeholder.remove();
        }
      } catch (_) {
        // Ignore placeholder cleanup errors if player was already torn down.
      }

      try {
        const { video, originalParent, originalNextSibling, originalVideoCssText } = pipState;
        if (video) {
          if (originalNextSibling && originalNextSibling.parentNode === originalParent) {
            originalParent.insertBefore(video, originalNextSibling);
          } else if (originalParent && originalParent.isConnected) {
            originalParent.appendChild(video);
          } else {
            const fallbackContainer = document.querySelector('#movie_player .html5-video-container');
            if (fallbackContainer) {
              fallbackContainer.prepend(video);
            }
          }

          if (
            originalVideoCssText &&
            (!video.style.width ||
              video.style.width === '0px' ||
              !video.style.height ||
              video.style.height === '0px')
          ) {
            video.style.cssText = originalVideoCssText;
          }

          window.dispatchEvent(new Event('resize'));
          requestAnimationFrame(() => {
            try {
              window.dispatchEvent(new Event('resize'));
            } catch (_) {
              // Ignore resize dispatch errors on teardown.
            }
          });
        }
      } catch (_) {
        // Ignore DOM restoration errors during tab teardown.
      }

      try {
        updateButtonState(false);
      } catch (_) {
        // Ignore button update errors.
      }
    }

    pipState.pipWindow = null;
    pipState.rootEl = null;
    pipState.video = null;
    pipState.originalParent = null;
    pipState.originalNextSibling = null;
    pipState.originalVideoCssText = '';
    pipState.placeholder = null;
    pipState.captionsEl = null;
    pipState.lastCaptionText = '';
  }

  function closePiP(options = {}) {
    const win = pipState.pipWindow;
    restoreVideo(options);
    if (win && !win.closed) {
      try {
        win.close();
      } catch (_) {
        // Ignore errors if window is already closing or host tab is unloading.
      }
    }
  }

  function setupPiPWindow(pipWin, video) {
    pipState.listenerCleanups = [];

    const wasPlaying = !video.paused && !video.ended;

    pipState.active = true;
    pipState.pipWindow = pipWin;
    pipState.video = video;
    pipState.originalParent = video.parentNode;
    pipState.originalNextSibling = video.nextSibling;
    pipState.originalVideoCssText = video.style.cssText || '';
    pipState.lastCaptionText = '';

    const pipDoc = pipWin.document;
    pipDoc.title = getVideoTitle();

    if (pipDoc.documentElement) {
      pipDoc.documentElement.style.background = '#000';
    }
    if (pipDoc.body) {
      pipDoc.body.style.cssText =
        'margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000;';
    }

    const styleHost = pipDoc.head || pipDoc.documentElement;
    if (styleHost) {
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
          const link = pipDoc.createElement('link');
          link.rel = 'stylesheet';
          link.href = chrome.runtime.getURL('pip.css');
          styleHost.appendChild(link);
        }
      } catch (_) {
        // Ignore if extension context was invalidated; fall back to preloaded CSS below.
      }

      if (cachedPipCss) {
        const inlineStyle = pipDoc.createElement('style');
        inlineStyle.id = 'pip-inline-style';
        inlineStyle.textContent = cachedPipCss;
        styleHost.appendChild(inlineStyle);
      }
    }

    const player = document.getElementById('movie_player');
    const placeholder = createPlaceholder();
    pipState.placeholder = placeholder;
    if (player) {
      player.appendChild(placeholder);
    }

    const root = pipDoc.createElement('div');
    root.id = 'pip-root';
    pipState.rootEl = root;

    const videoStage = pipDoc.createElement('div');
    videoStage.id = 'pip-video-stage';
    try {
      pipDoc.adoptNode(video);
    } catch (_) {
      // Ignore if already adopted or browser handles append directly.
    }
    videoStage.appendChild(video);

    const captionsEl = pipDoc.createElement('div');
    captionsEl.id = 'pip-captions';
    captionsEl.className = 'is-empty';
    captionsEl.hidden = true;
    captionsEl.setAttribute('aria-live', 'polite');
    pipState.captionsEl = captionsEl;

    const {
      ambientBg,
      musicStage,
      lyricsStage,
      islandStage,
      hudToast,
      topBar,
      controls,
      volumeSlider,
      showControls,
      showHudToast,
      togglePlayPause,
      seekBy,
      toggleMute,
      toggleViewMode,
      toggleLyricsMode,
      toggleIslandMode,
      syncLayoutClearance,
    } = buildPiPOverlay(pipWin, pipDoc, root, video, captionsEl);

    addSessionListener(videoStage, 'click', () => {
      const willPlay = video.paused;
      togglePlayPause();
      showHudToast(willPlay ? 'Playing' : 'Paused');
      showControls();
    });

    root.append(
      ambientBg,
      videoStage,
      musicStage,
      lyricsStage,
      islandStage,
      captionsEl,
      hudToast,
      topBar,
      controls
    );
    pipDoc.body.appendChild(root);
    syncLayoutClearance();

    if (wasPlaying && video.paused) {
      video.play().catch(() => {});
    }

    addSessionListener(pipWin, 'keydown', (e) => {
      if (e.ctrlKey || e.metaKey) return;

      if (
        e.key === 'Escape' ||
        (e.altKey && !e.shiftKey && (e.code === 'KeyP' || (e.key && e.key.toLowerCase() === 'p')))
      ) {
        e.preventDefault();
        closePiP();
        return;
      }

      if (e.altKey) return;

      const keyLower = e.key ? e.key.toLowerCase() : '';

      if (e.code === 'Space' || e.key === ' ' || keyLower === 'k') {
        e.preventDefault();
        const willPlay = video.paused;
        togglePlayPause();
        showHudToast(willPlay ? 'Playing' : 'Paused');
        showControls();
      } else if (e.code === 'ArrowLeft' && e.target !== volumeSlider) {
        e.preventDefault();
        seekBy(-5);
        showHudToast('-5s');
        showControls();
      } else if (e.code === 'ArrowRight' && e.target !== volumeSlider) {
        e.preventDefault();
        seekBy(5);
        showHudToast('+5s');
        showControls();
      } else if (keyLower === 'j') {
        e.preventDefault();
        seekBy(-10);
        showHudToast('-10s');
        showControls();
      } else if (keyLower === 'l') {
        e.preventDefault();
        seekBy(10);
        showHudToast('+10s');
        showControls();
      } else if (keyLower === 'm') {
        e.preventDefault();
        toggleMute();
        showHudToast(video.muted ? 'Muted' : `Volume ${Math.round(video.volume * 100)}%`);
        showControls();
      } else if (keyLower === 'c') {
        e.preventDefault();
        toggleYouTubeCaptions();
        showControls();
      } else if (keyLower === 'v') {
        e.preventDefault();
        toggleViewMode();
      } else if (keyLower === 'y') {
        e.preventDefault();
        toggleLyricsMode();
      } else if (keyLower === 'i') {
        e.preventDefault();
        toggleIslandMode();
      }
    });

    addSessionListener(pipWin, 'resize', () => {
      if (typeof pipState.syncMarquee === 'function') {
        pipState.syncMarquee();
      }
      if (typeof pipState.syncLayoutClearance === 'function') {
        pipState.syncLayoutClearance();
      }
      pipWin.requestAnimationFrame(() => {
        if (typeof pipState.syncActiveLyricLine === 'function') {
          pipState.syncActiveLyricLine(true);
        }
      });
      if (pipState.resizeTimer) clearTimeout(pipState.resizeTimer);
      pipState.resizeTimer = setTimeout(() => {
        saveDimensions(pipWin);
      }, 250);
    });

    addSessionListener(pipWin, 'pagehide', () => {
      restoreVideo();
    });

    addSessionListener(window, 'pagehide', () => {
      closePiP({ skipDomRestore: true });
    });

    startCaptionMirroring();
    updateButtonState(true);
  }

  function openPiP() {
    if (isShortsPage() || !isWatchPage() || pipState.isOpening) return;

    if (!('documentPictureInPicture' in window)) {
      console.warn('[YouTube Document PiP] Document Picture-in-Picture API is not supported in this browser.');
      return;
    }

    const video = document.querySelector('#movie_player video.html5-main-video');
    if (!video) return;

    pipState.isOpening = true;

    // CRITICAL: Call requestWindow() synchronously inside the user gesture handler with no prior await.
    window.documentPictureInPicture
      .requestWindow({
        width: savedPrefs.width,
        height: savedPrefs.height,
      })
      .then((pipWin) => {
        if (!video.isConnected || isShortsPage() || !isWatchPage()) {
          try {
            pipWin.close();
          } catch (_) {
            // Ignore close errors.
          }
          return;
        }
        try {
          setupPiPWindow(pipWin, video);
        } catch (err) {
          console.error('[YouTube Document PiP] Setup failed:', err);
          closePiP();
          try {
            pipWin.close();
          } catch (_) {
            // Ignore close errors.
          }
        }
      })
      .catch((err) => {
        console.error('[YouTube Document PiP] Failed to open PiP window:', err);
      })
      .finally(() => {
        pipState.isOpening = false;
      });
  }

  function togglePiP() {
    if (pipState.active || (pipState.pipWindow && !pipState.pipWindow.closed)) {
      closePiP();
      return;
    }
    openPiP();
  }

  function initObserversAndListeners() {
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.repeat || isShortsPage() || !isWatchPage() || isTypingTarget(e)) return;

        if (
          e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey &&
          (e.code === 'KeyP' || (e.key && e.key.toLowerCase() === 'p'))
        ) {
          e.preventDefault();
          e.stopPropagation();
          togglePiP();
        }
      },
      true
    );

    const handleNavigation = () => {
      if (isShortsPage() || !isWatchPage()) {
        removePiPButton();
        if (pipState.active) closePiP();
        return;
      }

      scheduleEnsureButton();

      if (pipState.active && pipState.pipWindow && !pipState.pipWindow.closed) {
        resyncActivePiPForVideoChange();
      }
    };

    window.addEventListener('yt-navigate-finish', handleNavigation);
    window.addEventListener('yt-page-data-updated', handleNavigation);
    window.addEventListener('popstate', handleNavigation);

    const rootNode = document.documentElement || document.body;
    if (rootNode) {
      const domObserver = new MutationObserver(() => {
        const existingBtn = document.getElementById(BUTTON_ID);
        if (isShortsPage() || !isWatchPage()) {
          if (!existingBtn) return;
          scheduleEnsureButton();
          return;
        }

        if (
          existingBtn &&
          existingBtn.isConnected &&
          existingBtn.closest('#movie_player .ytp-right-controls')
        ) {
          return;
        }
        scheduleEnsureButton();
      });

      domObserver.observe(rootNode, {
        childList: true,
        subtree: true,
      });
    }
  }

  loadSavedPrefs();
  preloadPipCss();
  ensureButton();
  initObserversAndListeners();
})();
