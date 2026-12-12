(() => {
  'use strict';

  if (window.__ytDocPipBridgeInitialized) return;
  window.__ytDocPipBridgeInitialized = true;

  const MAX_CACHE_ENTRIES = 20;
  const cueCache = new Map();
  const XHR_URL_KEY = Symbol('ytDocPipTimedTextUrl');

  function setCachedCues(videoId, cues) {
    if (!videoId || !Array.isArray(cues) || cues.length === 0) return;
    if (cueCache.has(videoId)) {
      cueCache.delete(videoId);
    }
    cueCache.set(videoId, cues);
    if (cueCache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = cueCache.keys().next().value;
      if (oldestKey !== undefined) {
        cueCache.delete(oldestKey);
      }
    }
  }

  function cleanCueText(raw) {
    const cleaned = (raw || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\r/g, '');
    const lines = cleaned
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean);
    return lines.join('\n');
  }

  function finalizeCues(rawCues) {
    if (!Array.isArray(rawCues) || rawCues.length === 0) return [];
    const sorted = rawCues
      .filter((c) => c && Number.isFinite(c.start) && c.text)
      .sort((a, b) => a.start - b.start);

    const deduped = [];
    for (const cue of sorted) {
      const prev = deduped[deduped.length - 1];
      if (prev && prev.text === cue.text && Math.abs(cue.start - prev.start) < 1.2) {
        if (cue.end > prev.end) prev.end = cue.end;
        continue;
      }
      deduped.push({
        start: cue.start,
        end: Number.isFinite(cue.end) && cue.end > cue.start ? cue.end : cue.start + 4,
        text: cue.text,
      });
    }
    return deduped;
  }

  function parseJson3(data) {
    if (!data || !Array.isArray(data.events)) return [];
    const rawCues = [];

    for (const ev of data.events) {
      if (!ev || !Array.isArray(ev.segs) || !Number.isFinite(ev.tStartMs)) continue;
      let joined = '';
      for (const seg of ev.segs) {
        if (seg && typeof seg.utf8 === 'string') {
          joined += seg.utf8;
        }
      }
      const text = cleanCueText(joined);
      if (!text) continue;

      const start = Math.max(0, ev.tStartMs / 1000);
      const dur = Number.isFinite(ev.dDurationMs) && ev.dDurationMs > 0 ? ev.dDurationMs / 1000 : 4;
      rawCues.push({
        start,
        end: start + dur,
        text,
      });
    }

    return finalizeCues(rawCues);
  }

  function parseXml(xmlText) {
    if (!xmlText || typeof DOMParser === 'undefined') return [];
    let doc;
    try {
      doc = new DOMParser().parseFromString(xmlText, 'text/xml');
    } catch (_) {
      return [];
    }
    if (!doc || doc.querySelector('parsererror')) return [];

    const rawCues = [];
    const pNodes = doc.querySelectorAll('p[t]');
    if (pNodes.length > 0) {
      for (const node of pNodes) {
        const tMs = Number(node.getAttribute('t'));
        if (!Number.isFinite(tMs)) continue;
        const dMs = Number(node.getAttribute('d'));
        const text = cleanCueText(node.textContent);
        if (!text) continue;
        const start = Math.max(0, tMs / 1000);
        const dur = Number.isFinite(dMs) && dMs > 0 ? dMs / 1000 : 4;
        rawCues.push({ start, end: start + dur, text });
      }
      return finalizeCues(rawCues);
    }

    const textNodes = doc.querySelectorAll('text[start]');
    for (const node of textNodes) {
      const startSec = Number(node.getAttribute('start'));
      if (!Number.isFinite(startSec)) continue;
      const durSec = Number(node.getAttribute('dur'));
      const text = cleanCueText(node.textContent);
      if (!text) continue;
      const start = Math.max(0, startSec);
      const dur = Number.isFinite(durSec) && durSec > 0 ? durSec : 4;
      rawCues.push({ start, end: start + dur, text });
    }

    return finalizeCues(rawCues);
  }

  function parseTimedTextPayload(text) {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('{')) {
      try {
        const json = JSON.parse(trimmed);
        const cues = parseJson3(json);
        return cues.length > 0 ? cues : null;
      } catch (_) {
        return null;
      }
    }

    const cues = parseXml(trimmed);
    return cues.length > 0 ? cues : null;
  }

  function extractVideoIdFromUrl(urlStr) {
    try {
      const url = new URL(urlStr, window.location.origin);
      return url.searchParams.get('v') || '';
    } catch (_) {
      return '';
    }
  }

  function dispatchLyricsData(detail) {
    try {
      window.dispatchEvent(new CustomEvent('yt-doc-pip-lyrics-data', { detail }));
    } catch (_) {
      // Ignore event dispatch errors.
    }
  }

  function publishCues(videoId, cues) {
    if (!videoId || !Array.isArray(cues) || cues.length === 0) return;
    setCachedCues(videoId, cues);
    dispatchLyricsData({ videoId, cues });
  }

  // Passive tap on window.fetch for /api/timedtext
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const req = args[0];
      const urlStr = typeof req === 'string' ? req : (req && req.url) || '';
      const isTimedText = typeof urlStr === 'string' && urlStr.includes('/api/timedtext');
      const promise = origFetch.apply(this, args);

      if (isTimedText && promise && typeof promise.then === 'function') {
        promise.then(
          (res) => {
            try {
              if (!res || !res.ok) return;
              const videoId = extractVideoIdFromUrl(urlStr);
              if (!videoId) return;
              res
                .clone()
                .text()
                .then((bodyText) => {
                  const cues = parseTimedTextPayload(bodyText);
                  if (cues && cues.length > 0) {
                    publishCues(videoId, cues);
                  }
                })
                .catch(() => {});
            } catch (_) {
              // Never interfere with YouTube's response.
            }
          },
          () => {}
        );
      }

      return promise;
    };
  }

  // Passive tap on XMLHttpRequest for /api/timedtext
  if (typeof window.XMLHttpRequest === 'function') {
    const origOpen = window.XMLHttpRequest.prototype.open;
    const origSend = window.XMLHttpRequest.prototype.send;

    window.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        const urlStr = typeof url === 'string' ? url : String(url || '');
        this[XHR_URL_KEY] = urlStr.includes('/api/timedtext') ? urlStr : '';
      } catch (_) {
        this[XHR_URL_KEY] = '';
      }
      return origOpen.call(this, method, url, ...rest);
    };

    window.XMLHttpRequest.prototype.send = function (...args) {
      const timedTextUrl = this[XHR_URL_KEY];
      if (timedTextUrl) {
        this.addEventListener(
          'load',
          function () {
            try {
              if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
                const videoId = extractVideoIdFromUrl(timedTextUrl);
                if (!videoId) return;
                const cues = parseTimedTextPayload(this.responseText);
                if (cues && cues.length > 0) {
                  publishCues(videoId, cues);
                }
              }
            } catch (_) {
              // Ignore passive XHR parse errors.
            }
          },
          { once: true }
        );
      }
      return origSend.apply(this, args);
    };
  }

  function pickBestCaptionTrack(tracks, activeLangCode) {
    if (!Array.isArray(tracks) || tracks.length === 0) return null;
    if (activeLangCode) {
      const exactManual = tracks.find(
        (t) => t && t.languageCode === activeLangCode && t.kind !== 'asr'
      );
      if (exactManual) return exactManual;
      const exactAny = tracks.find((t) => t && t.languageCode === activeLangCode);
      if (exactAny) return exactAny;
    }
    const manualTrack = tracks.find((t) => t && t.kind !== 'asr');
    return manualTrack || tracks[0];
  }

  function getCaptionTracksForVideo(videoId) {
    const player = document.getElementById('movie_player');
    let activeLangCode = '';
    try {
      if (player && typeof player.getOption === 'function') {
        const trackOpt = player.getOption('captions', 'track');
        if (trackOpt && trackOpt.languageCode) {
          activeLangCode = trackOpt.languageCode;
        }
      }
    } catch (_) {
      // Ignore player option read errors.
    }

    const candidates = [];
    try {
      if (player && typeof player.getPlayerResponse === 'function') {
        candidates.push(player.getPlayerResponse());
      }
    } catch (_) {
      // Ignore getPlayerResponse errors.
    }
    if (window.ytInitialPlayerResponse) {
      candidates.push(window.ytInitialPlayerResponse);
    }

    for (const resp of candidates) {
      if (!resp || typeof resp !== 'object') continue;
      const respVideoId = resp.videoDetails && resp.videoDetails.videoId;
      if (videoId && respVideoId && respVideoId !== videoId) continue;

      const tracks =
        resp.captions &&
        resp.captions.playerCaptionsTracklistRenderer &&
        resp.captions.playerCaptionsTracklistRenderer.captionTracks;
      if (Array.isArray(tracks)) {
        return { tracks, activeLangCode };
      }
    }

    return { tracks: null, activeLangCode };
  }

  async function handleLyricsRequest(videoId) {
    if (!videoId) {
      dispatchLyricsData({ videoId: '', cues: [], unavailable: true });
      return;
    }

    const cached = cueCache.get(videoId);
    if (cached && cached.length > 0) {
      dispatchLyricsData({ videoId, cues: cached });
      return;
    }

    const { tracks, activeLangCode } = getCaptionTracksForVideo(videoId);
    if (!tracks || tracks.length === 0) {
      dispatchLyricsData({ videoId, cues: [], unavailable: true });
      return;
    }

    const chosen = pickBestCaptionTrack(tracks, activeLangCode);
    if (!chosen || !chosen.baseUrl) {
      dispatchLyricsData({ videoId, cues: [], unavailable: true });
      return;
    }

    try {
      const fetchUrl = chosen.baseUrl.includes('fmt=')
        ? chosen.baseUrl
        : `${chosen.baseUrl}&fmt=json3`;
      const res = await window.fetch(fetchUrl, { credentials: 'include' });
      if (res && res.ok) {
        const text = await res.text();
        const cues = parseTimedTextPayload(text);
        if (cues && cues.length > 0) {
          publishCues(videoId, cues);
          return;
        }
      }
    } catch (_) {
      // Fall through to player-triggered capture fallback.
    }

    dispatchLyricsData({ videoId, cues: [], needsPlayerTrigger: true });
  }

  window.addEventListener('yt-doc-pip-request-lyrics', (e) => {
    const videoId = e && e.detail && typeof e.detail.videoId === 'string' ? e.detail.videoId : '';
    handleLyricsRequest(videoId);
  });
})();
