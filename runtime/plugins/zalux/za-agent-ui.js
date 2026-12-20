(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (!location.pathname.endsWith('/pc-dist/index.html')) return;
  if (window.__zaluxAgentUiMounted) return;
  window.__zaluxAgentUiMounted = true;

  const agent = window.zaAgent;
  if (!agent) return;

  const savedIds = new Set();
  const rowButtons = new Map();
  let layer = null;
  let toastEl = null;
  let toastTimer = 0;
  let lastLoadAt = 0;
  let loadInFlight = false;
  let rafId = 0;

  const BOOKMARK_ICON = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
  const BOOKMARK_FILLED = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';

  function ensureStyle() {
    if (document.getElementById('za-agent-ui-style')) return;
    const style = document.createElement('style');
    style.id = 'za-agent-ui-style';
    style.textContent = `
      #za-agent-row-layer {
        position: fixed;
        inset: 0;
        z-index: 2147483200;
        pointer-events: none;
      }
      .za-agent-row-btn {
        position: fixed;
        left: 0;
        top: 0;
        width: 20px;
        height: 20px;
        padding: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 50%;
        border: 1px solid rgba(255, 255, 255, .22);
        background: rgba(17, 26, 38, .86);
        color: #b7c9de;
        cursor: pointer;
        pointer-events: auto;
        opacity: .58;
        box-shadow: 0 2px 7px rgba(0, 0, 0, .45);
        transition: opacity 130ms ease, background 130ms ease, color 130ms ease, transform 100ms ease, box-shadow 130ms ease;
      }
      .za-agent-row-btn:hover {
        opacity: 1;
        color: #ffffff;
        background: rgba(11, 124, 255, .88);
        border-color: rgba(255, 255, 255, .4);
        transform: scale(1.08);
      }
      .za-agent-row-btn:active { transform: scale(.94); }
      .za-agent-row-btn.is-saved {
        opacity: 1;
        background: #0b7cff;
        border-color: rgba(255, 255, 255, .45);
        color: #ffffff;
        box-shadow: 0 2px 10px rgba(11, 124, 255, .6);
      }
      .za-agent-toast {
        position: fixed;
        left: 50%;
        bottom: 28px;
        z-index: 2147483602;
        transform: translate(-50%, 8px);
        padding: 8px 14px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, .16);
        background: #172231;
        color: #eef4fc;
        font: 500 12.5px/1.4 "Segoe UI", Inter, system-ui, -apple-system, sans-serif;
        box-shadow: 0 12px 32px rgba(0, 0, 0, .5);
        pointer-events: none;
        opacity: 0;
        transition: opacity 160ms ease, transform 160ms ease;
      }
      .za-agent-toast.show {
        opacity: 1;
        transform: translate(-50%, 0);
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function showToast(text) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'za-agent-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    requestAnimationFrame(() => {
      if (toastEl) toastEl.classList.add('show');
    });
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = 0;
      if (toastEl) {
        toastEl.classList.remove('show');
        setTimeout(() => {
          if (toastEl && !toastEl.classList.contains('show')) {
            toastEl.remove();
            toastEl = null;
          }
        }, 200);
      }
    }, 1900);
  }

  function syncSavedFromSnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.conversations)) return;
    savedIds.clear();
    for (const item of snapshot.conversations) {
      if (item && item.id !== undefined && item.id !== null) {
        savedIds.add(String(item.id));
      }
    }
  }

  function loadState(force) {
    if (!agent || typeof agent.get !== 'function') return;
    const now = Date.now();
    if (!force && (loadInFlight || now - lastLoadAt < 2000)) return;
    lastLoadAt = now;
    loadInFlight = true;
    Promise.resolve(agent.get()).then((snapshot) => {
      syncSavedFromSnapshot(snapshot);
      updateButtonsState();
    }).catch(() => {}).finally(() => {
      loadInFlight = false;
    });
  }

  function updateButtonsState() {
    for (const btn of rowButtons.values()) {
      if (!btn || !btn.isConnected) continue;
      const id = btn.dataset.agentId || '';
      const saved = savedIds.has(id);
      const stateKey = saved ? '1' : '0';
      if (btn.dataset.savedState === stateKey) continue;
      btn.dataset.savedState = stateKey;
      btn.classList.toggle('is-saved', saved);
      btn.setAttribute('aria-pressed', saved ? 'true' : 'false');
      btn.title = saved ? 'Đang theo dõi & lưu — bấm để ngừng' : 'Theo dõi & lưu hội thoại này';
      btn.setAttribute('aria-label', btn.title);
      btn.innerHTML = saved ? BOOKMARK_FILLED : BOOKMARK_ICON;
    }
  }

  function handleToggle(btn) {
    const id = btn.dataset.agentId || '';
    if (!id) return;
    const name = btn.dataset.agentName || id;
    const nextSaved = !savedIds.has(id);
    if (typeof agent.setConversation !== 'function') return;
    Promise.resolve(agent.setConversation({ id, name, save: nextSaved })).then((snapshot) => {
      syncSavedFromSnapshot(snapshot);
      if (!snapshot || !Array.isArray(snapshot.conversations)) {
        if (nextSaved) savedIds.add(id);
        else savedIds.delete(id);
      }
      updateButtonsState();
      const observer = window.__zaluxAgentObserver;
      if (observer && typeof observer.refreshSelection === 'function') observer.refreshSelection();
      try { window.dispatchEvent(new CustomEvent('zalux:agent-state-changed')); } catch (_) {}
      showToast(nextSaved ? `Đang theo dõi & lưu “${name}”` : `Đã ngừng theo dõi “${name}”`);
    }).catch((err) => {
      const detail = err && err.message ? String(err.message) : 'Lỗi không xác định';
      showToast('Lỗi: ' + detail);
      loadState(true);
    });
  }

  function createButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'za-agent-row-btn';
    btn.innerHTML = BOOKMARK_ICON;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleToggle(btn);
    });
    return btn;
  }

  function updateOverlay() {
    if (!layer || !window.__zaluxAgentObserver) return;
    const observer = window.__zaluxAgentObserver;
    if (typeof observer.getConversationFromElement !== 'function') return;

    let rows = [];
    try { rows = document.querySelectorAll('.conv-item'); } catch (_) {}
    const activeRows = new Set();
    const placements = [];
    const viewportW = window.innerWidth || 1280;
    const viewportH = window.innerHeight || 800;
    let processed = 0;

    // Đọc toàn bộ rect trước rồi mới ghi style: tránh layout thrashing khi có
    // nhiều hội thoại (đọc/ghi xen kẽ buộc trình duyệt tính lại layout mỗi dòng).
    for (const row of rows) {
      if (processed++ > 160) break;
      if (!row || !row.isConnected) continue;
      if (typeof row.closest === 'function' && row.closest('#za-setup-overlay, #za-setup-tab')) continue;
      let rect;
      try { rect = row.getBoundingClientRect(); } catch (_) { continue; }
      if (!rect || rect.width < 80 || rect.height < 20) continue;
      if (rect.bottom < 0 || rect.top > viewportH || rect.right < 0 || rect.left > viewportW) continue;

      let info = null;
      try { info = observer.getConversationFromElement(row); } catch (_) {}
      if (!info || !info.id) continue;

      activeRows.add(row);
      let btn = rowButtons.get(row);
      if (!btn) {
        btn = createButton();
        rowButtons.set(row, btn);
        layer.appendChild(btn);
      }
      if (btn.dataset.agentId !== info.id) btn.dataset.agentId = info.id;
      if (btn.dataset.agentName !== info.name) btn.dataset.agentName = info.name || info.id;
      const x = Math.round(rect.left + 5);
      const y = Math.round(rect.top + 5);
      placements.push([btn, x, y]);
    }

    for (const [btn, x, y] of placements) {
      const transform = `translate3d(${x}px, ${y}px, 0)`;
      if (btn.style.transform !== transform) btn.style.transform = transform;
    }

    for (const [row, btn] of Array.from(rowButtons.entries())) {
      if (!activeRows.has(row) || !row.isConnected) {
        try { btn.remove(); } catch (_) {}
        rowButtons.delete(row);
      }
    }
    updateButtonsState();
  }

  let updateTimer = 0;

  function scheduleUpdate() {
    if (updateTimer) return;
    updateTimer = setTimeout(() => {
      updateTimer = 0;
      if (document.hidden || rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        try { updateOverlay(); } catch (_) {}
      });
    }, 140);
  }

  function isOwnMutation(record) {
    const target = record && record.target;
    const node = target && target.nodeType === 1 ? target : (target && target.parentElement);
    try {
      return !!(node && typeof node.closest === 'function' && node.closest('#za-agent-row-layer, .za-agent-toast'));
    } catch (_) {
      return false;
    }
  }

  function init() {
    ensureStyle();
    layer = document.getElementById('za-agent-row-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'za-agent-row-layer';
      document.body.appendChild(layer);
    }
    loadState(true);
    scheduleUpdate();

    try {
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          if (!isOwnMutation(record)) {
            scheduleUpdate();
            return;
          }
        }
      });
      observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
      });
    } catch (_) {}
    window.addEventListener('scroll', scheduleUpdate, true);
    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('zalux:agent-state-changed', () => {
      loadState(true);
      scheduleUpdate();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      loadState(true);
      scheduleUpdate();
    });
    setInterval(() => {
      if (document.hidden) return;
      try {
        loadState(false);
        scheduleUpdate();
      } catch (_) {}
    }, 3000);
  }

  window.__zaluxAgentUi = {
    refresh: () => {
      loadState(true);
      scheduleUpdate();
    },
  };

  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init, { once: true });
})();
