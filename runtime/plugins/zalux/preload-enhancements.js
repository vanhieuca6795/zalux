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

  const crmApi = {
    listContacts: (options) => ipcRenderer.invoke('za-crm:list-contacts', options || {}),
    getContact: (convId) => ipcRenderer.invoke('za-crm:get-contact', convId),
    upsertContact: (patch) => ipcRenderer.invoke('za-crm:upsert-contact', patch || {}),
    listNotes: (options) => ipcRenderer.invoke('za-crm:list-notes', options || {}),
    addNote: (patch) => ipcRenderer.invoke('za-crm:add-note', patch || {}),
    updateNote: (id, patch) => ipcRenderer.invoke('za-crm:update-note', id, patch || {}),
    deleteNote: (id) => ipcRenderer.invoke('za-crm:delete-note', id),
    restoreNote: (id) => ipcRenderer.invoke('za-crm:restore-note', id),
  };

  const agentApi = {
    getStatus: () => ipcRenderer.invoke('za-agent:get-status'),
    getStats: () => ipcRenderer.invoke('za-agent:get-stats'),
    listMessages: (options) => ipcRenderer.invoke('za-agent:list-messages', options || {}),
    searchMessages: (query, options) => ipcRenderer.invoke('za-agent:search-messages', Object.assign({}, options || {}, { query })),
    generateReport: (options) => ipcRenderer.invoke('za-agent:generate-report', options || {}),
    listReports: (options) => ipcRenderer.invoke('za-agent:list-reports', options || {}),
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
    contextBridge.exposeInMainWorld('zaCrm', crmApi);
  } catch (_) {
    window.zaCrm = crmApi;
  }

  try {
    contextBridge.exposeInMainWorld('zaAgent', agentApi);
  } catch (_) {
    window.zaAgent = agentApi;
  }

  let agentHookNonce = '';

  window.addEventListener('message', (event) => {
    try {
      const data = event.data;
      if (!data || data.__zaluxAgent !== 1) return;
      if (!agentHookNonce || data.nonce !== agentHookNonce) return;
      if (data.type === 'events' && Array.isArray(data.payload)) {
        ipcRenderer.send('za-agent:events', data.payload.slice(0, 200));
      } else if (data.type === 'diagnostics' && data.payload && typeof data.payload === 'object') {
        ipcRenderer.send('za-agent:diagnostics', data.payload);
      }
    } catch (_) {}
  });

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

  function injectRendererScript(fileName, prefix) {
    try {
      if (!location.pathname.endsWith('/pc-dist/index.html')) return;
      const scriptPath = path.join(__dirname, fileName);
      if (!fs.existsSync(scriptPath)) return;
      const code = (prefix || '') + fs.readFileSync(scriptPath, 'utf8');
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

  function mountAgentHook() {
    if (!location.pathname.endsWith('/pc-dist/index.html')) return;
    try {
      if (!agentHookNonce) {
        agentHookNonce = require('crypto').randomBytes(16).toString('hex');
      }
      injectRendererScript('za-agent-hook.js', `window.__zaluxAgentNonce=${JSON.stringify(agentHookNonce)};\n`);
    } catch (_) {}
  }

  function mountSetupUi() {
    injectRendererScript('za-setup-ui.js');
  }

  function mountCrmUi() {
    injectRendererScript('za-crm-ui.js');
  }

  try {
    if (location.pathname.endsWith('/pc-dist/index.html')) mountAgentHook();
  } catch (_) {}

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      mountAgentHook();
      mountSetupUi();
      mountCrmUi();
    });
  } else {
    mountAgentHook();
    mountSetupUi();
    mountCrmUi();
  }
})();
