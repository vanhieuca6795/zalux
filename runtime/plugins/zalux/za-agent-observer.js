(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (!location.pathname.endsWith('/pc-dist/index.html')) return;
  if (window.__zaluxAgentObserverMounted) return;
  window.__zaluxAgentObserverMounted = true;

  const agent = window.zaAgent;
  if (!agent) return;

  const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
  const EXCLUDED_IDS = new Set([
    'main-tab',
    'za-setup-tab',
    'za-setup-overlay',
    'za-setup-modal',
    'div_main_tabmsg',
  ]);
  const CONV_ATTRS = [
    'data-convid',
    'data-conv-id',
    'data-conversation-id',
    'data-conversationid',
    'data-thread-id',
    'data-threadid',
    'data-chat-id',
    'data-chatid',
    'data-group-id',
    'data-groupid',
    'data-cid',
  ];
  const CONV_SELECTOR = CONV_ATTRS.map((attr) => `[${attr}]`).join(',');
  const MESSAGE_SELECTORS = [
    '[data-msgid]',
    '[data-msg-id]',
    '[data-message-id]',
    '[class*="msg-item"]',
    '[class*="message-item"]',
    '[class*="chat-message"]',
    '[class*="message-bubble"]',
    '[class*="msg-bubble"]',
    '[class*="bubble-msg"]',
    '[id^="msg_"]',
    '[id^="message_"]',
  ];

  const selectedIds = new Set();
  const reportedKnown = new Map();
  const domNodeLastText = new WeakMap();
  const sentKeys = new Set();
  const networkSentKeys = new Set();
  let lastSelectionFetch = 0;
  let selectionInFlight = false;
  let lastCurrent = null;
  let lastCurrentReportAt = 0;

  function cleanLabel(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function cleanText(value) {
    return String(value || '').replace(/\u0000/g, '').trim().slice(0, 20000);
  }

  function normalizeId(raw) {
    if (raw === null || raw === undefined) return '';
    let id = String(raw).trim();
    if (!id) return '';
    try { id = decodeURIComponent(id); } catch (_) {}
    if (!ID_RE.test(id)) return '';
    const lower = id.toLowerCase();
    if (EXCLUDED_IDS.has(lower) || /^div_/.test(lower) || /^za-/.test(lower)) return '';
    return id;
  }

  function classAndId(el) {
    if (!el) return '';
    const cls = typeof el.className === 'string' ? el.className : '';
    return `${cls} ${el.id || ''}`;
  }

  function isExcludedNode(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(node.closest('#za-setup-overlay, #za-setup-tab, .za-toast'));
  }

  function hasConvHint(el) {
    return /(conversation|conv|chat|thread|contact|friend|dialog|header|panel)/i.test(classAndId(el));
  }

  function hasListHint(el) {
    const hint = classAndId(el);
    if (/(message|msg-bubble|bubble)/i.test(hint)) return false;
    return /(conversation|conv|chat|thread|contact|friend|sidebar|leftbar|list)/i.test(hint);
  }

  function isActiveElement(el) {
    if (!el) return false;
    const hint = classAndId(el);
    if (/(^|[\s_-])(active|selected|current|open|is-active|is-selected)([\s_-]|$)/i.test(hint)) return true;
    if (typeof el.getAttribute === 'function') {
      if (el.getAttribute('aria-selected') === 'true') return true;
      if (el.getAttribute('aria-current') === 'true') return true;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    } catch (_) {
      return false;
    }
  }

  function isInSidebar(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(node.closest('[class*="conversation-list"],[class*="conv-list"],[class*="chat-list"],[class*="sidebar"],[class*="leftbar"],#main-tab'));
  }

  function readIdFromAttrs(el) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    for (const attr of CONV_ATTRS) {
      const value = el.getAttribute(attr);
      if (value) {
        const id = normalizeId(value);
        if (id) return id;
      }
    }
    return '';
  }

  function readDataId(el) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    const value = el.getAttribute('data-id');
    if (!value) return '';
    if (!hasConvHint(el) && !hasConvHint(el.parentElement)) return '';
    return normalizeId(value);
  }

  function findNameForElement(el) {
    if (!el) return '';
    const attrLabel = el.getAttribute && (el.getAttribute('data-conversation-name') || el.getAttribute('data-conv-name') || el.getAttribute('title') || el.getAttribute('aria-label'));
    if (attrLabel) {
      const clean = cleanLabel(attrLabel);
      if (clean) return clean;
    }
    const selectors = [
      '[data-conversation-name]',
      '[data-conv-name]',
      '[class*="conversation-name"]',
      '[class*="conv-name"]',
      '[class*="chat-name"]',
      '[class*="conversation-title"]',
      '[class*="chat-title"]',
      '[class*="name"]',
      '[class*="title"]',
      '.truncate',
    ];
    for (const selector of selectors) {
      let child = null;
      try { child = el.querySelector(selector); } catch (_) {}
      if (!child || isExcludedNode(child)) continue;
      const label = cleanLabel(child.getAttribute && (child.getAttribute('title') || child.getAttribute('aria-label')) || child.textContent);
      if (label) return label;
    }
    return cleanLabel(el.textContent);
  }

  function findHeaderName() {
    const selectors = [
      '[class*="chat-header"]',
      '[class*="conversation-header"]',
      '[class*="conv-header"]',
      '[class*="header-chat"]',
      'header',
    ];
    for (const selector of selectors) {
      let nodes = [];
      try { nodes = document.querySelectorAll(selector); } catch (_) { continue; }
      for (const node of nodes) {
        if (isExcludedNode(node) || !isVisible(node)) continue;
        let target = node;
        try {
          const inner = node.querySelector('[class*="name"],[class*="title"],[class*="header-title"]');
          if (inner) target = inner;
        } catch (_) {}
        const label = cleanLabel(target.getAttribute && (target.getAttribute('title') || target.getAttribute('aria-label')) || target.textContent);
        if (label && label.length <= 100 && !/^\d+$/.test(label)) return label;
      }
    }
    return '';
  }

  function idFromUrl() {
    const href = String(location.href || '');
    const patterns = [
      /[?&#](?:conv[_-]?id|conversation[_-]?id|thread[_-]?id|chat[_-]?id|cid)=([^&#\s]+)/i,
      /\/(?:conversation|conversations|chat|chats|thread|threads|messages?)\/([A-Za-z0-9_.:@-]{1,128})(?:[/?#]|$)/i,
    ];
    for (const pattern of patterns) {
      const match = href.match(pattern);
      if (!match) continue;
      const id = normalizeId(match[1]);
      if (id) return id;
    }
    return '';
  }

  function findCurrentConversation() {
    const candidates = [];
    const urlId = idFromUrl();
    if (urlId) candidates.push({ id: urlId, name: findHeaderName(), score: 100 });

    let attrNodes = [];
    try { attrNodes = document.querySelectorAll(CONV_SELECTOR); } catch (_) {}
    let processed = 0;
    for (const el of attrNodes) {
      if (processed++ > 600 || isExcludedNode(el)) continue;
      const id = readIdFromAttrs(el);
      if (!id) continue;
      let score = 20;
      if (hasConvHint(el)) score += 20;
      if (isActiveElement(el) || isActiveElement(el.parentElement)) score += 40;
      if (isVisible(el)) score += 15;
      if (/header|title|top|info/i.test(classAndId(el))) score += 10;
      candidates.push({ id, name: findNameForElement(el), score });
    }

    let dataIdNodes = [];
    try { dataIdNodes = document.querySelectorAll('[data-id]'); } catch (_) {}
    processed = 0;
    for (const el of dataIdNodes) {
      if (processed++ > 400 || isExcludedNode(el)) continue;
      if (!hasConvHint(el)) continue;
      const activeParent = typeof el.closest === 'function'
        ? el.closest('[class*="conv"],[class*="chat"],[class*="thread"],[class*="item"]')
        : null;
      if (!isActiveElement(el) && !isActiveElement(activeParent)) continue;
      const id = readDataId(el);
      if (!id) continue;
      candidates.push({ id, name: findNameForElement(el), score: 45 + (isVisible(el) ? 10 : 0) });
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.name ? 1 : 0) - (a.name ? 1 : 0);
    });
    const best = candidates[0];
    const name = best.name || findHeaderName() || best.id;
    return { id: best.id, name };
  }

  function reportDetected(id, name) {
    const cleanId = normalizeId(id);
    if (!cleanId) return;
    const cleanName = cleanLabel(name) || cleanId;
    const previous = reportedKnown.get(cleanId);
    if (previous === cleanName) return;
    reportedKnown.set(cleanId, cleanName);
    try { agent.detect({ id: cleanId, name: cleanName }); } catch (_) {}
  }

  function scanKnownConversations() {
    const found = new Map();
    let nodes = [];
    try { nodes = document.querySelectorAll(CONV_SELECTOR); } catch (_) {}
    let count = 0;
    for (const el of nodes) {
      if (count++ > 600 || isExcludedNode(el) || !isVisible(el)) continue;
      const id = readIdFromAttrs(el);
      if (!id) continue;
      if (!found.has(id)) found.set(id, findNameForElement(el) || id);
    }
    let dataNodes = [];
    try {
      dataNodes = document.querySelectorAll('[data-id][class*="conv"],[data-id][class*="chat"],[data-id][class*="thread"],[data-id][class*="contact"],[data-id][class*="friend"]');
    } catch (_) {}
    count = 0;
    for (const el of dataNodes) {
      if (count++ > 400 || isExcludedNode(el) || !isVisible(el) || !hasListHint(el)) continue;
      const id = readDataId(el);
      if (!id) continue;
      if (!found.has(id)) found.set(id, findNameForElement(el) || id);
    }
    for (const [id, name] of found) reportDetected(id, name);
  }

  function refreshSelection(force) {
    const now = Date.now();
    if (!force && (selectionInFlight || now - lastSelectionFetch < 2500)) return;
    if (typeof agent.get !== 'function') return;
    lastSelectionFetch = now;
    selectionInFlight = true;
    Promise.resolve(agent.get()).then((snapshot) => {
      selectedIds.clear();
      const conversations = snapshot && Array.isArray(snapshot.conversations) ? snapshot.conversations : [];
      for (const item of conversations) {
        const id = normalizeId(item && item.id);
        if (id) selectedIds.add(id);
      }
    }).catch(() => {}).finally(() => {
      selectionInFlight = false;
    });
  }

  function reportCurrent() {
    const current = findCurrentConversation();
    if (!current) return null;
    const now = Date.now();
    const changed = !lastCurrent || lastCurrent.id !== current.id || (current.name && lastCurrent.name !== current.name);
    if (changed || now - lastCurrentReportAt > 30000) {
      lastCurrent = current;
      lastCurrentReportAt = now;
      reportDetected(current.id, current.name);
    }
    return current;
  }

  function hashString(input) {
    let hash = 0x811c9dc5;
    const str = String(input);
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  function normalizeTs(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return Date.now();
    if (num < 1e12) return Math.floor(num * 1000);
    return Math.floor(num);
  }

  function cleanIdValue(value) {
    return String(value || '').trim().slice(0, 128);
  }

  function directionFromElement(node) {
    let el = node;
    for (let depth = 0; el && depth < 4; depth++, el = el.parentElement) {
      if (el.getAttribute && el.getAttribute('data-is-self') === 'true') return 'out';
      if (el.getAttribute && el.getAttribute('data-is-self') === 'false') return 'in';
      const hint = classAndId(el);
      if (/(^|[\s_-])(me|self|out|outgoing|sent|right)([\s_-]|$)/i.test(hint)) return 'out';
      if (/(^|[\s_-])(in|incoming|received|recv|other|left)([\s_-]|$)/i.test(hint)) return 'in';
    }
    return 'unknown';
  }

  function rememberKey(set, key) {
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > 4000) {
      const first = set.values().next().value;
      set.delete(first);
    }
    return true;
  }

  function sendIngest(payload) {
    if (!payload || !payload.conversationId) return;
    try {
      if (typeof agent.ingest === 'function') agent.ingest(payload);
    } catch (_) {}
  }

  function scanDomMessages(conversation) {
    if (!conversation || !conversation.id || !selectedIds.has(conversation.id)) return;
    const nodes = [];
    const seenNodes = new Set();
    for (const selector of MESSAGE_SELECTORS) {
      let list = [];
      try { list = document.querySelectorAll(selector); } catch (_) { continue; }
      let count = 0;
      for (const node of list) {
        if (count++ > 100 || seenNodes.has(node) || isExcludedNode(node) || isInSidebar(node)) continue;
        if (!isVisible(node)) continue;
        seenNodes.add(node);
        nodes.push(node);
      }
    }

    for (const node of nodes) {
      const hasMsgAttr = node.hasAttribute('data-msgid') || node.hasAttribute('data-msg-id') || node.hasAttribute('data-message-id');
      if (!hasMsgAttr) {
        let nested = null;
        try { nested = node.querySelector('[data-msgid],[data-msg-id],[data-message-id]'); } catch (_) {}
        if (nested) continue;
      }
      const text = cleanText(node.innerText || node.textContent || '');
      if (!text) continue;
      if (domNodeLastText.get(node) === text) continue;

      let msgId = cleanIdValue(
        node.getAttribute('data-msgid') ||
        node.getAttribute('data-msg-id') ||
        node.getAttribute('data-message-id') ||
        ''
      );
      if (!msgId && /msg|message/i.test(classAndId(node))) {
        msgId = cleanIdValue(node.getAttribute('data-id') || '');
      }
      if (!msgId) {
        const htmlId = String(node.id || '');
        if (/^(?:msg|message)[_-]?[A-Za-z0-9]+/i.test(htmlId)) msgId = htmlId.slice(0, 128);
      }

      const senderId = cleanIdValue(
        node.getAttribute('data-uid') ||
        node.getAttribute('data-sender-id') ||
        node.getAttribute('data-from') ||
        ''
      );
      const senderName = cleanLabel(
        node.getAttribute('data-sender-name') ||
        node.getAttribute('data-name') ||
        ''
      );
      const direction = directionFromElement(node);
      const tsAttr = node.getAttribute('data-ts') || node.getAttribute('data-timestamp') || node.getAttribute('data-time');
      const ts = tsAttr ? normalizeTs(tsAttr) : Date.now();
      const dedupeKey = msgId
        ? `id:${conversation.id}:${msgId}`
        : `dom:${conversation.id}:${hashString(`${direction}|${senderId}|${text}`)}`;
      domNodeLastText.set(node, text);
      if (!rememberKey(sentKeys, dedupeKey)) continue;

      sendIngest({
        conversationId: conversation.id,
        conversationName: conversation.name || conversation.id,
        msgId: msgId || undefined,
        ts,
        direction,
        senderId: senderId || undefined,
        senderName: senderName || undefined,
        type: 'text',
        text,
      });
    }
  }

  function field(obj, keys) {
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
    }
    return '';
  }

  function extractNetworkMessage(obj) {
    const convRaw = field(obj, [
      'conversationId', 'conversation_id', 'convId', 'conv_id',
      'threadId', 'thread_id', 'groupId', 'group_id',
      'chatId', 'chat_id', 'cid', 'toid', 'toId', 'to_id', 'uidTo', 'uid_to', 'idTo', 'id_to',
    ]);
    const conversationId = normalizeId(convRaw);
    if (!conversationId) return null;

    const textRaw = field(obj, ['content', 'message', 'text', 'msg', 'caption']);
    if (typeof textRaw !== 'string') return null;
    const text = cleanText(textRaw);
    if (!text) return null;

    const msgIdRaw = field(obj, ['msgId', 'msg_id', 'msgid', 'messageId', 'message_id', 'clientMsgId', 'client_msg_id', 'cliMsgId', 'cli_msg_id']);
    const tsRaw = field(obj, ['ts', 'timestamp', 'time', 'sendTime', 'send_time', 'clientTs', 'client_ts', 'createdAt', 'created_at']);
    const senderRaw = field(obj, ['uidFrom', 'uid_from', 'fromId', 'from_id', 'senderId', 'sender_id', 'fromUid', 'from_uid']);
    if (!msgIdRaw && !(tsRaw && senderRaw)) return null;

    const senderNameRaw = field(obj, ['senderName', 'sender_name', 'fromName', 'from_name', 'dName', 'd_name']);
    const explicitDir = field(obj, ['direction', 'dir']);
    let direction = 'unknown';
    if (/^(out|sent|self|me)$/i.test(String(explicitDir))) direction = 'out';
    else if (/^(in|received|recv)$/i.test(String(explicitDir))) direction = 'in';
    else if (typeof obj.isSelf === 'boolean') direction = obj.isSelf ? 'out' : 'in';
    else if (typeof obj.fromSelf === 'boolean') direction = obj.fromSelf ? 'out' : 'in';
    const typeRaw = field(obj, ['type', 'msgType', 'msg_type']);

    return {
      conversationId,
      msgId: msgIdRaw ? cleanIdValue(msgIdRaw) : undefined,
      ts: normalizeTs(tsRaw),
      direction,
      senderId: senderRaw ? cleanIdValue(senderRaw) : undefined,
      senderName: senderNameRaw ? cleanLabel(senderNameRaw) : undefined,
      type: typeRaw !== '' ? cleanLabel(typeRaw).slice(0, 64) || 'text' : 'text',
      text,
    };
  }

  function handleNetworkMessage(message) {
    if (!message || !message.conversationId) return;
    if (!selectedIds.has(message.conversationId)) return;
    const key = `${message.conversationId}:${message.msgId || hashString(`${message.ts}|${message.senderId}|${message.text}`)}`;
    if (!rememberKey(networkSentKeys, key)) return;
    sendIngest(message);
  }

  function processJsonPayload(data) {
    if (!data || typeof data !== 'object') return;
    const stack = [{ value: data, depth: 0 }];
    let visited = 0;
    while (stack.length && visited < 4000) {
      const item = stack.pop();
      const value = item.value;
      if (!value || typeof value !== 'object') continue;
      visited++;
      if (Array.isArray(value)) {
        if (item.depth < 8) {
          for (const child of value) {
            if (child && typeof child === 'object') stack.push({ value: child, depth: item.depth + 1 });
          }
        }
        continue;
      }
      if (item.depth < 8) {
        const message = extractNetworkMessage(value);
        if (message) handleNetworkMessage(message);
        for (const key of Object.keys(value)) {
          const child = value[key];
          if (child && typeof child === 'object' && item.depth < 8) {
            stack.push({ value: child, depth: item.depth + 1 });
          }
        }
      }
    }
  }

  function isZaloApiUrl(raw) {
    if (!raw) return false;
    let url;
    try { url = new URL(String(raw), location.href); } catch (_) { return false; }
    const protocol = url.protocol.toLowerCase();
    if (protocol === 'file:') {
      return /^\/(?:api|ws|socket|sync|message|conversation|chat|group|e2ee)(\/|$)/i.test(url.pathname);
    }
    if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'wss:' && protocol !== 'ws:') return false;
    const host = url.hostname.toLowerCase();
    const localHost = String(location.hostname || '').toLowerCase();
    const trustedHost = /(^|\.)(zalo\.me|zaloapp\.com|zadn\.vn|zdn\.vn|zing\.vn)$/i.test(host) || (localHost && host === localHost);
    if (!trustedHost) return false;
    return /\/(api|ws|socket|sync|message|conversation|chat|group|e2ee)(\/|$)/i.test(url.pathname);
  }

  function parsePayloadText(text) {
    if (typeof text !== 'string' || !text || text.length > 2000000) return null;
    try { return JSON.parse(text); } catch (_) { return null; }
  }

  function installNetworkHooks() {
    try {
      const origFetch = window.fetch;
      if (typeof origFetch === 'function' && !origFetch.__zaluxAgentWrapped) {
        function wrappedFetch() {
          const args = arguments;
          const promise = origFetch.apply(this, args);
          try {
            let rawUrl = '';
            if (typeof args[0] === 'string') rawUrl = args[0];
            else if (args[0] && typeof args[0].url === 'string') rawUrl = args[0].url;
            if (isZaloApiUrl(rawUrl)) {
              Promise.resolve(promise).then((response) => {
                try {
                  if (!response || typeof response.clone !== 'function') return;
                  const contentType = response.headers && response.headers.get
                    ? String(response.headers.get('content-type') || '')
                    : '';
                  if (contentType && !/json/i.test(contentType)) return;
                  response.clone().text().then((body) => {
                    const json = parsePayloadText(body);
                    if (json) processJsonPayload(json);
                  }).catch(() => {});
                } catch (_) {}
              }).catch(() => {});
            }
          } catch (_) {}
          return promise;
        }
        wrappedFetch.__zaluxAgentWrapped = true;
        window.fetch = wrappedFetch;
      }
    } catch (_) {}

    try {
      const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
      if (proto && !proto.__zaluxAgentWrapped) {
        const origOpen = proto.open;
        const origSend = proto.send;
        proto.open = function (method, url) {
          try { this.__zaluxAgentUrl = String(url || ''); } catch (_) {}
          return origOpen.apply(this, arguments);
        };
        proto.send = function () {
          try {
            const xhr = this;
            if (!xhr.__zaluxAgentHooked && isZaloApiUrl(xhr.__zaluxAgentUrl)) {
              xhr.__zaluxAgentHooked = true;
              xhr.addEventListener('load', () => {
                try {
                  const responseType = xhr.responseType;
                  if (responseType && responseType !== 'text' && responseType !== 'json') return;
                  let json = null;
                  if (responseType === 'json') {
                    json = xhr.response;
                  } else {
                    const contentType = xhr.getResponseHeader && xhr.getResponseHeader('content-type');
                    if (contentType && !/json/i.test(contentType)) return;
                    json = parsePayloadText(xhr.responseText || '');
                  }
                  if (json) processJsonPayload(json);
                } catch (_) {}
              });
            }
          } catch (_) {}
          return origSend.apply(this, arguments);
        };
        proto.__zaluxAgentWrapped = true;
      }
    } catch (_) {}

    try {
      const OrigWebSocket = window.WebSocket;
      if (typeof OrigWebSocket === 'function' && !OrigWebSocket.__zaluxAgentWrapped) {
        function ZaluxWebSocket(url, protocols) {
          const socket = arguments.length > 1 ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
          try {
            if (isZaloApiUrl(String(url || '')) && socket && typeof socket.addEventListener === 'function') {
              socket.addEventListener('message', (event) => {
                try {
                  const data = event && event.data;
                  if (typeof data !== 'string') return;
                  const json = parsePayloadText(data);
                  if (json) processJsonPayload(json);
                } catch (_) {}
              });
            }
          } catch (_) {}
          return socket;
        }
        try {
          for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
            Object.defineProperty(ZaluxWebSocket, key, { value: OrigWebSocket[key] });
          }
        } catch (_) {}
        try { ZaluxWebSocket.prototype = OrigWebSocket.prototype; } catch (_) {}
        try {
          Object.defineProperty(ZaluxWebSocket, '__zaluxAgentWrapped', { value: true });
        } catch (_) {
          ZaluxWebSocket.__zaluxAgentWrapped = true;
        }
        window.WebSocket = ZaluxWebSocket;
      }
    } catch (_) {}
  }

  function onDomMutation() {
    if (window.__zaluxAgentScanRaf) return;
    window.__zaluxAgentScanRaf = requestAnimationFrame(() => {
      window.__zaluxAgentScanRaf = 0;
      try {
        refreshSelection(false);
        scanKnownConversations();
        const current = reportCurrent();
        if (current) scanDomMessages(current);
      } catch (_) {}
    });
  }

  installNetworkHooks();
  refreshSelection(true);

  try {
    const observer = new MutationObserver(onDomMutation);
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  } catch (_) {}

  setInterval(() => {
    try {
      refreshSelection(false);
      scanKnownConversations();
      const current = reportCurrent();
      if (current) scanDomMessages(current);
    } catch (_) {}
  }, 1500);

  window.__zaluxAgentObserver = {
    getCurrentConversation: () => {
      const current = reportCurrent();
      return current ? { id: current.id, name: current.name } : null;
    },
    refreshSelection: () => refreshSelection(true),
    scan: () => {
      scanKnownConversations();
      const current = reportCurrent();
      if (current) scanDomMessages(current);
    },
  };
})();
