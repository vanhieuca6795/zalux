/*
 * plugins/zalux/preload-enhancements.js — Clean-room Zalux preload integration:
 *   1. Hide leftover macOS traffic-light titlebar padding on Linux
 *   2. Expose `window.zaPrivacy` and `window.zaSetup` safely
 *   3. Inject `za-setup-ui.js` into main world on `/pc-dist/index.html`
 *   4. Relay tray `za-setup:open` and renderer unread badge count (`za-badge:update`)
 */
'use strict';

(function () {
  if (typeof process === 'undefined' || process.platform !== 'linux') return;

  const fs = require('fs');
  const path = require('path');
  const { contextBridge, ipcRenderer, webFrame } = require('electron');

  const CSS = [
    '#titleBar{display:none!important;}',
    '.header-action-zone-mac{display:none!important;}',
    '.traffic-light,[class*="traffic-light"],[class*="trafficLight"]{display:none!important;}',
  ].join('');

  function injectMacTitlebarHide() {
    const root = document.head || document.documentElement;
    if (!root || document.getElementById('zalux-hide-mac-titlebar')) return;
    const style = document.createElement('style');
    style.id = 'zalux-hide-mac-titlebar';
    style.textContent = CSS;
    root.appendChild(style);
  }

  injectMacTitlebarHide();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectMacTitlebarHide);
  }

  const setupApi = {
    get: () => ipcRenderer.invoke('za-setup:get'),
    setRingtone: (file) => ipcRenderer.invoke('za-setup:set-ringtone', file),
    setNoti: (file) => ipcRenderer.invoke('za-setup:set-noti', file),
    setQuickReply: (patch) => ipcRenderer.invoke('za-setup:set-quick-reply', patch),
    updateBadge: (count) => ipcRenderer.send('za-badge:update', count),
  };

  const privacyApi = {
    get: () => ipcRenderer.invoke('za-privacy:get'),
    set: (patch) => ipcRenderer.invoke('za-privacy:set', patch),
  };

  const agentApi = {
    get: () => ipcRenderer.invoke('za-agent:get'),
    setEnabled: (enabled) => ipcRenderer.invoke('za-agent:set-enabled', enabled),
    setConversation: (conversation) => ipcRenderer.invoke('za-agent:set-conversation', conversation),
    detect: (conversation) => ipcRenderer.send('za-agent:detect', conversation),
    ingest: (message) => ipcRenderer.send('za-agent:ingest', message),
    openData: (target, conversationId) => ipcRenderer.invoke('za-agent:open-data', { target, conversationId }),
  };

  try {
    contextBridge.exposeInMainWorld('zaSetup', setupApi);
  } catch (_) {
    window.zaSetup = setupApi;
  }

  try {
    contextBridge.exposeInMainWorld('zaPrivacy', privacyApi);
  } catch (_) {
    window.zaPrivacy = privacyApi;
  }

  try {
    contextBridge.exposeInMainWorld('zaAgent', agentApi);
  } catch (_) {
    window.zaAgent = agentApi;
  }

  if (process.env.ZALUX_DEV === '1') {
    const devEmit = (evt) => {
      try { ipcRenderer.send('zalux-dev:event', evt); } catch (_) {}
    };
    try {
      contextBridge.exposeInMainWorld('__zaluxDevEmit', devEmit);
    } catch (_) {
      window.__zaluxDevEmit = devEmit;
    }
  }

  ipcRenderer.on('za-setup:open', () => {
    try {
      if (webFrame && typeof webFrame.executeJavaScript === 'function') {
        webFrame.executeJavaScript('window.dispatchEvent(new CustomEvent("zalux:open-setup"));').catch(() => {});
      } else {
        window.dispatchEvent(new CustomEvent('zalux:open-setup'));
      }
    } catch (_) {}
  });

  function injectMainWorldScript(fileName) {
    try {
      const scriptPath = path.join(__dirname, fileName);
      if (!fs.existsSync(scriptPath)) return;
      const code = fs.readFileSync(scriptPath, 'utf8');
      if (webFrame && typeof webFrame.executeJavaScript === 'function') {
        webFrame.executeJavaScript(code).catch(() => {});
      } else {
        const s = document.createElement('script');
        s.textContent = code;
        (document.head || document.documentElement).appendChild(s);
        s.remove();
      }
    } catch (_) {}
  }

  function mountSetupUi() {
    try {
      if (!location.pathname.endsWith('/pc-dist/index.html')) return;
      // Observer giữ lại từ đầu để bắt kịp luồng dữ liệu; phần UI (nặng hơn)
      // được chèn lúc trang rảnh để không cạnh tranh với lúc Zalo dựng giao diện.
      injectMainWorldScript('za-agent-observer.js');
      const mountUi = () => {
        injectMainWorldScript('za-agent-ui.js');
        injectMainWorldScript('za-setup-ui.js');
      };
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(mountUi, { timeout: 1200 });
      } else {
        setTimeout(mountUi, 150);
      }
    } catch (_) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountSetupUi);
  } else {
    mountSetupUi();
  }
})();
