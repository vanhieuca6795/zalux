/*
 * plugins/zalux/za-agent-hook.js — Passive observation hook (main world).
 *   - Pass-through wrappers around fetch/XHR (never alters request/response)
 *   - DOM fallback with a versioned selector registry + diagnostics
 *   - Sends normalized message events to preload via window.postMessage
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;
  if (window.__zaluxAgentHookMounted) return;
  window.__zaluxAgentHookMounted = true;

  const MAX_PENDING = 100;
  const MAX_SEEN = 800;
  const MAX_BODY_CHARS = 400000;
  const seen = new Set();
  const seenOrder = [];
  let pending = [];
  let flushTimer = 0;
  let diagnosticsTimer = 0;
  let domScanTimer = 0;
  let scanScheduled = false;

  const diagnostics = {
    mounted: true,
    fetchHooked: false,
    xhrHooked: false,
    domObserver: false,
    domSelectors: {},
    inspectedResponses: 0,
    extracted: 0,
    lastExtractAt: null,
    errors: 0,
  };

  // Versioned selector registry: multiple fallbacks per role, stable attributes first.
  const SELECTOR_PROFILES = {
    v1: {
      conversationList: [
        '[data-id="div_ConversationList"]',
        '[data-id*="ConversationList"]',
        '[class*="conversation-list"]',
        '[class*="conv-list"]',
      ],
      messageNodes: [
        '[data-message-id]',
        '[data-msg-id]',
        '[data-id^="msg-"]',
        '[data-id^="msgItem"]',
        '[id^="msg-item-"]',
        '[class*="message-item"][data-id]',
      ],
      activeConversation: [
        '[data-conv-id][aria-selected="true"]',
        '[data-conversation-id][aria-selected="true"]',
        '[data-id^="conv-"][class*="active"]',
        '[data-id^="conversation-"][class*="active"]',
        '[class*="conversation"][class*="active"]',
      ],
      conversationAttr: ['data-conv-id', 'data-conversation-id', 'data-thread-id'],
    },
  };

  function post(type, payload) {
    try {
      window.postMessage({
        __zaluxAgent: 1,
        nonce: window.__zaluxAgentNonce || '',
        type,
        payload,
      }, '*');
    } catch (_) {
      diagnostics.errors += 1;
    }
  }

  function simpleHash(text) {
    let h = 0;
    for (let i = 0; i < text.length; i += 1) {
      h = ((h << 5) - h + text.charCodeAt(i)) | 0;
    }
    return String(h >>> 0);
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = 0;
      if (!pending.length) return;
      const batch = pending.slice(0, MAX_PENDING);
      pending = pending.slice(MAX_PENDING);
      post('events', batch);
      if (pending.length) scheduleFlush();
    }, 150);
  }

  function scheduleDiagnostics() {
    if (diagnosticsTimer) return;
    diagnosticsTimer = setTimeout(() => {
      diagnosticsTimer = 0;
      post('diagnostics', diagnostics);
    }, 900);
  }

  function queueEvent(ev) {
    if (!ev || !ev.convId || !ev.text) return;
    const key = ev.msgId ? `${ev.convId}:${ev.msgId}` : `${ev.convId}:${ev.ts}:${simpleHash(ev.text)}`;
    if (seen.has(key)) return;
    seen.add(key);
    seenOrder.push(key);
    if (seenOrder.length > MAX_SEEN) {
      const old = seenOrder.shift();
      seen.delete(old);
    }
    pending.push(ev);
    if (pending.length > MAX_PENDING * 3) pending = pending.slice(pending.length - MAX_PENDING * 2);
    diagnostics.extracted += 1;
    diagnostics.lastExtractAt = Date.now();
    scheduleFlush();
    scheduleDiagnostics();
  }

  function str(obj, keys, max) {
    if (!obj || typeof obj !== 'object') return '';
    for (const key of keys) {
      const v = obj[key];
      if (typeof v === 'string' && v.trim()) {
        const s = v.trim();
        return max && s.length > max ? s.slice(0, max) : s;
      }
    }
    return '';
  }

  function idLike(obj, keys) {
    if (!obj || typeof obj !== 'object') return '';
    for (const key of keys) {
      const v = obj[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    return '';
  }

  function eventFromObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const text = str(obj, ['text', 'content', 'msg', 'body', 'message'], 20000);
    if (!text) return null;
    if (/^\/?api(\/|$)/.test(text)) return null;

    const senderId = idLike(obj, ['senderId', 'sender_id', 'uidFrom', 'uid_from', 'fromId', 'from_id', 'userId', 'user_id']);
    const peerId = idLike(obj, ['peerId', 'toId', 'to_id', 'idTo', 'id_to', 'uidTo', 'uid_to', 'destId', 'receiverId']);
    const explicitConv = idLike(obj, ['convId', 'conversationId', 'threadId', 'chatId', 'groupId', 'group_id', 'cid', 'zcid']);
    const msgId = idLike(obj, ['msgId', 'msg_id', 'messageId', 'message_id', 'globalId', 'global_id', 'clientId', 'client_id', 'idInCli', 'cliMsgId', 'id']);
    const tsRaw = obj.ts || obj.timestamp || obj.createTime || obj.createdAt || obj.sendTime || obj.sentAt || obj.msgTime || obj.ctime;
    const ts = typeof tsRaw === 'number' && Number.isFinite(tsRaw)
      ? (tsRaw < 1e12 ? Math.round(tsRaw * 1000) : Math.round(tsRaw))
      : (typeof tsRaw === 'string' && /^\d+$/.test(tsRaw) ? (Number(tsRaw) < 1e12 ? Number(tsRaw) * 1000 : Number(tsRaw)) : null);

    if (!explicitConv && !(senderId && peerId)) return null;
    if (!msgId && !ts) return null;

    const convId = explicitConv || ('dm:' + [senderId, peerId].sort().join(':'));
    const ev = {
      convId,
      senderId,
      text,
      ts: ts || Date.now(),
      source: 'hook',
    };
    if (msgId) ev.msgId = msgId;
    const senderName = str(obj, ['senderName', 'sender_name', 'fromName', 'from_name', 'displayName', 'dname'], 200);
    if (senderName) ev.senderName = senderName;
    const convTitle = str(obj, ['convTitle', 'conversationTitle', 'convName', 'groupName', 'chatTitle'], 200);
    if (convTitle) ev.convTitle = convTitle;
    if (obj.isMe === true || obj.fromMe === true || obj.isSelf === true) ev.direction = 'out';
    else if (obj.isMe === false || obj.fromMe === false || obj.isSelf === false) ev.direction = 'in';
    else if (obj.direction) ev.direction = String(obj.direction).slice(0, 16);
    return ev;
  }

  function collectEvents(node, depth, budget) {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (Date.now() > budget.deadline) return;
    if (Array.isArray(node)) {
      const len = Math.min(node.length, 200);
      for (let i = 0; i < len; i += 1) collectEvents(node[i], depth + 1, budget);
      return;
    }
    if (budget.visited++ > 1200) return;
    const ev = eventFromObject(node);
    if (ev) {
      queueEvent(ev);
      return;
    }
    const keys = Object.keys(node);
    const maxKeys = Math.min(keys.length, 60);
    for (let i = 0; i < maxKeys; i += 1) {
      const val = node[keys[i]];
      if (val && typeof val === 'object') collectEvents(val, depth + 1, budget);
    }
  }

  function inspectPayloadText(text, url) {
    try {
      if (!text || text.length > MAX_BODY_CHARS) return;
      if (!/\/api\//i.test(String(url || ''))) return;
      diagnostics.inspectedResponses += 1;
      const data = JSON.parse(text);
      collectEvents(data, 0, { visited: 0, deadline: Date.now() + 20 });
    } catch (_) {
      diagnostics.errors += 1;
    }
  }

  function installFetchHook() {
    if (typeof window.fetch !== 'function' || window.__zaluxOrigFetch) return;
    const origFetch = window.fetch;
    window.__zaluxOrigFetch = origFetch;
    window.fetch = function zaluxObservedFetch(input, init) {
      const promise = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
        if (url && /\/api\//i.test(url)) {
          promise.then((res) => {
            try {
              if (!res || res.ok === false) return;
              const ct = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '';
              if (ct && !/json/i.test(ct)) return;
              res.clone().text().then((txt) => inspectPayloadText(txt, url)).catch(() => {});
            } catch (_) {
              diagnostics.errors += 1;
            }
          }).catch(() => {});
        }
      } catch (_) {
        diagnostics.errors += 1;
      }
      return promise;
    };
    diagnostics.fetchHooked = true;
  }

  function installXhrHook() {
    if (typeof window.XMLHttpRequest !== 'function') return;
    const proto = window.XMLHttpRequest.prototype;
    if (!proto || proto.__zaluxHooked) return;
    proto.__zaluxHooked = true;
    const origOpen = proto.open;
    const origSend = proto.send;
    proto.open = function zaluxObservedOpen(method, url) {
      try { this.__zaluxUrl = String(url || ''); } catch (_) {}
      return origOpen.apply(this, arguments);
    };
    proto.send = function zaluxObservedSend() {
      try {
        const xhr = this;
        const url = xhr.__zaluxUrl || '';
        if (url && /\/api\//i.test(url) && typeof xhr.addEventListener === 'function') {
          xhr.addEventListener('load', function onLoad() {
            try {
              const ct = xhr.getResponseHeader ? xhr.getResponseHeader('content-type') : '';
              if (ct && !/json/i.test(ct)) return;
              if (xhr.responseType && xhr.responseType !== 'text' && xhr.responseType !== 'json') return;
              if (xhr.status < 200 || xhr.status >= 300) return;
              if (xhr.responseType === 'json') {
                if (xhr.response) collectEvents(xhr.response, 0, { visited: 0, deadline: Date.now() + 20 });
              } else {
                inspectPayloadText(xhr.responseText, url);
              }
            } catch (_) {
              diagnostics.errors += 1;
            }
          });
        }
      } catch (_) {
        diagnostics.errors += 1;
      }
      return origSend.apply(this, arguments);
    };
    diagnostics.xhrHooked = true;
  }

  function firstMatch(selectors) {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return { selector: '', node: null };
    for (const sel of selectors) {
      try {
        const node = document.querySelector(sel);
        if (node) return { selector: sel, node };
      } catch (_) {}
    }
    return { selector: '', node: null };
  }

  function scanDom() {
    scanScheduled = false;
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const profile = SELECTOR_PROFILES.v1;
    const active = firstMatch(profile.activeConversation);
    let activeConvId = '';
    if (active.node) {
      for (const attr of profile.conversationAttr) {
        const v = active.node.getAttribute && active.node.getAttribute(attr);
        if (v) { activeConvId = String(v); break; }
      }
    }
    const selectorCounts = {};
    const nodes = [];
    for (const sel of profile.messageNodes) {
      try {
        const list = document.querySelectorAll(sel);
        selectorCounts[sel] = list.length;
        for (let i = 0; i < list.length && nodes.length < 40; i += 1) {
          const node = list[i];
          if (node && node.__zaluxAgentScanned === sel) continue;
          node.__zaluxAgentScanned = sel;
          nodes.push(node);
        }
      } catch (_) {
        selectorCounts[sel] = -1;
      }
    }
    diagnostics.domSelectors = {
      messageNodes: selectorCounts,
      activeConversation: active.selector || '',
    };

    for (const node of nodes) {
      try {
        const attr = (name) => (node.getAttribute ? node.getAttribute(name) : '') || '';
        let convId = activeConvId || attr('data-conv-id') || attr('data-conversation-id') || attr('data-thread-id');
        if (!convId && node.closest) {
          const holder = node.closest('[data-conv-id], [data-conversation-id], [data-thread-id]');
          if (holder) {
            convId = holder.getAttribute('data-conv-id') || holder.getAttribute('data-conversation-id') || holder.getAttribute('data-thread-id') || '';
          }
        }
        if (!convId) continue;
        const mid = attr('data-message-id') || attr('data-msg-id') || String(attr('data-id') || '').replace(/^msg(Item)?[-_:]/i, '') || node.id || '';
        const text = String(node.innerText || node.textContent || '').trim().slice(0, 4000);
        if (!mid || !text) continue;
        let ts = Date.now();
        try {
          const t = node.querySelector && node.querySelector('time[datetime]');
          if (t) {
            const parsed = Date.parse(t.getAttribute('datetime'));
            if (Number.isFinite(parsed)) ts = parsed;
          }
        } catch (_) {}
        const cls = String(node.className || '');
        const ev = {
          convId,
          msgId: 'dom:' + mid,
          text,
          ts,
          source: 'dom',
        };
        if (/(^|\s|[-_])(me|self|out|sent)(\s|[-_]|$)/i.test(cls)) ev.direction = 'out';
        queueEvent(ev);
      } catch (_) {
        diagnostics.errors += 1;
      }
    }
    scheduleDiagnostics();
  }

  function scheduleDomScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    domScanTimer = setTimeout(() => {
      domScanTimer = 0;
      scanDom();
    }, 450);
  }

  function installDomFallback() {
    if (typeof document === 'undefined' || !document.body) return;
    if (typeof window.MutationObserver === 'function') {
      try {
        const observer = new window.MutationObserver(scheduleDomScan);
        observer.observe(document.body, { childList: true, subtree: true });
        diagnostics.domObserver = true;
      } catch (_) {
        diagnostics.errors += 1;
      }
    }
    scheduleDomScan();
  }

  installFetchHook();
  installXhrHook();
  scheduleDiagnostics();

  if (typeof document !== 'undefined') {
    if (document.body) {
      installDomFallback();
    } else if (typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', installDomFallback);
    }
  }

  // Minimal introspection surface for diagnostics/tests (read-only).
  window.__zaluxAgentHook = {
    diagnostics,
    selectorProfiles: SELECTOR_PROFILES,
    inspectPayloadText,
    eventFromObject,
  };
})();
