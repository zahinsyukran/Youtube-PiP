(() => {
  'use strict';

  function isFiniteBounds(bounds) {
    return (
      bounds &&
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      Number.isFinite(bounds.left) &&
      Number.isFinite(bounds.top)
    );
  }

  function boundsDistance(win, ref) {
    if (!win || !ref) return Infinity;
    const dx = Math.abs((win.left || 0) - (ref.left || 0));
    const dy = Math.abs((win.top || 0) - (ref.top || 0));
    const dw = Math.abs((win.width || 0) - (ref.width || 0));
    const dh = Math.abs((win.height || 0) - (ref.height || 0));
    return dx + dy + dw + dh;
  }

  function matchesWithinTolerance(win, ref) {
    if (!win || !isFiniteBounds(ref)) return false;
    const dx = Math.abs((win.left || 0) - ref.left);
    const dy = Math.abs((win.top || 0) - ref.top);
    if (dx > 32 || dy > 32) return false;
    return boundsDistance(win, ref) <= 64;
  }

  function findPiPWindow(windows, senderWindowId, currentBounds, fallbackBounds) {
    const candidates = windows.filter((w) => w && w.id !== senderWindowId);
    if (candidates.length === 0) return null;

    const refBounds = isFiniteBounds(currentBounds)
      ? currentBounds
      : isFiniteBounds(fallbackBounds)
        ? fallbackBounds
        : null;

    const alwaysOnTopWins = candidates.filter((w) => w.alwaysOnTop === true);
    if (alwaysOnTopWins.length === 1) {
      return alwaysOnTopWins[0];
    }
    if (alwaysOnTopWins.length > 1) {
      if (!refBounds) return alwaysOnTopWins[0];
      let best = alwaysOnTopWins[0];
      let bestDist = boundsDistance(best, refBounds);
      for (let i = 1; i < alwaysOnTopWins.length; i++) {
        const dist = boundsDistance(alwaysOnTopWins[i], refBounds);
        if (dist < bestDist) {
          best = alwaysOnTopWins[i];
          bestDist = dist;
        }
      }
      return best;
    }

    let bestMatch = null;
    let bestDist = Infinity;
    for (const win of candidates) {
      if (isFiniteBounds(currentBounds) && matchesWithinTolerance(win, currentBounds)) {
        const dist = boundsDistance(win, currentBounds);
        if (dist < bestDist) {
          bestMatch = win;
          bestDist = dist;
        }
      }
      if (isFiniteBounds(fallbackBounds) && matchesWithinTolerance(win, fallbackBounds)) {
        const dist = boundsDistance(win, fallbackBounds);
        if (dist < bestDist) {
          bestMatch = win;
          bestDist = dist;
        }
      }
    }

    return bestMatch;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'SNAP_PIP_WINDOW') return false;

    const { currentBounds, fallbackBounds, targetBounds } = msg;
    if (
      !targetBounds ||
      !Number.isFinite(targetBounds.width) ||
      !Number.isFinite(targetBounds.height)
    ) {
      sendResponse({ ok: false, reason: 'invalid-target-bounds' });
      return false;
    }

    const senderWindowId =
      sender && sender.tab && typeof sender.tab.windowId === 'number'
        ? sender.tab.windowId
        : null;

    chrome.windows.getAll({ populate: false }, (windows) => {
      if (chrome.runtime.lastError || !Array.isArray(windows)) {
        sendResponse({
          ok: false,
          reason: chrome.runtime.lastError ? chrome.runtime.lastError.message : 'get-all-failed',
        });
        return;
      }

      const targetWin = findPiPWindow(windows, senderWindowId, currentBounds, fallbackBounds);
      if (!targetWin) {
        sendResponse({ ok: false, reason: 'pip-window-not-found' });
        return;
      }

      const previousBounds = {
        left: targetWin.left,
        top: targetWin.top,
        width: targetWin.width,
        height: targetWin.height,
      };

      const fullUpdate = {
        width: Math.round(targetBounds.width),
        height: Math.round(targetBounds.height),
      };
      const hasPosition =
        Number.isFinite(targetBounds.left) && Number.isFinite(targetBounds.top);
      if (hasPosition) {
        fullUpdate.left = Math.round(targetBounds.left);
        fullUpdate.top = Math.round(targetBounds.top);
      }

      chrome.windows.update(targetWin.id, fullUpdate, (updated) => {
        if (!chrome.runtime.lastError) {
          sendResponse({
            ok: true,
            previousBounds,
            bounds: updated
              ? {
                  left: updated.left,
                  top: updated.top,
                  width: updated.width,
                  height: updated.height,
                }
              : fullUpdate,
          });
          return;
        }

        const firstErr = chrome.runtime.lastError.message || 'windows-update-failed';
        if (!hasPosition) {
          sendResponse({ ok: false, reason: firstErr, previousBounds });
          return;
        }

        // Retry with position-only in case resizeTo already set dimensions or combined bounds were rejected.
        const posUpdate = { left: fullUpdate.left, top: fullUpdate.top };
        chrome.windows.update(targetWin.id, posUpdate, (posUpdated) => {
          if (!chrome.runtime.lastError) {
            sendResponse({
              ok: true,
              previousBounds,
              bounds: posUpdated
                ? {
                    left: posUpdated.left,
                    top: posUpdated.top,
                    width: posUpdated.width,
                    height: posUpdated.height,
                  }
                : posUpdate,
            });
            return;
          }
          sendResponse({
            ok: false,
            reason: chrome.runtime.lastError.message || firstErr,
            previousBounds,
          });
        });
      });
    });

    return true;
  });
})();
