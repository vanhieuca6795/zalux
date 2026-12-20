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
  const CONV_SELECTOR = '.conv-item';
  const CONV_ACTIVE_SELECTOR = '.conv-item.selected, .conv-item.active, .conv-item.is-selected';
  const CHAT_ITEM_SELECTOR = '.chat-item';

  const selectedIds = new Set();
  const reportedKnown = new Map();
  const convInfoCache = new WeakMap();
  const domNodeLastSignature = new WeakMap();
  const sentKeys = new Set();
  const networkSentKeys = new Set();
  let lastSelectionFetch = 0;
  let selectionInFlight = false;
  let lastCurrent = null;
  let lastCurrentReportAt = 0;

  function cleanLabel(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  function cleanText(value) {
    return String(value || '').replace(/\u0000/g, '').trim().slice(0, 20000);
  }

  function normalizeId(raw) {
    if (raw === null || raw === undefined) return '';
    let id = String(raw).trim();
    if (!id) return '';
    if (!ID_RE.test(id)) return '';
    const lower = id.toLowerCase();
    if (EXCLUDED_IDS.has(lower) || /^(div_|tab_|btn_|icon_|za-)/.test(lower)) return '';
    if (/^-\d+$/.test(id)) return '';
    return id;
  }

  function cleanIdValue(value) {
    return String(value === undefined || value === null ? '' : value).trim().slice(0, 128);
  }

  function isExcludedNode(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(node.closest('#za-setup-overlay, #za-setup-tab, .za-toast'));
  }

  function getFiber(node) {
    if (!node || typeof node !== 'object') return null;
    try {
      const keys = Object.keys(node);
      for (const key of keys) {
        if (key.indexOf('__reactInternalInstance$') === 0 || key.indexOf('__reactFiber$') === 0) {
          return node[key];
        }
      }
    } catch (_) {}
    return null;
  }

  function getEventProps(node) {
    if (!node || typeof node !== 'object') return null;
    try {
      const keys = Object.keys(node);
      for (const key of keys) {
        if (key.indexOf('__reactEventHandlers$') === 0 || key.indexOf('__reactProps$') === 0) {
          return node[key];
        }
      }
    } catch (_) {}
    return null;
  }

  function eachFiberProps(node, visit) {
    let fiber = getFiber(node);
    const seen = new Set();
    let depth = 0;
    while (fiber && depth < 28 && !seen.has(fiber)) {
      seen.add(fiber);
      try {
        if (fiber.memoizedProps) visit(fiber.memoizedProps);
        if (fiber.pendingProps && fiber.pendingProps !== fiber.memoizedProps) visit(fiber.pendingProps);
        if (fiber.stateNode && typeof fiber.stateNode === 'object') {
          if (fiber.stateNode.props) visit(fiber.stateNode.props);
          if (fiber.stateNode.state) visit(fiber.stateNode.state);
        }
      } catch (_) {}
      fiber = fiber.return;
      depth++;
    }
    const eventProps = getEventProps(node);
    if (eventProps) visit(eventProps);
  }

  function isConversationLike(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (value.userId === undefined || value.userId === null) return false;
    if (!normalizeId(value.userId)) return false;
    return Boolean(
      value.displayName !== undefined ||
      value.dName !== undefined ||
      value.name !== undefined ||
      value.zaloName !== undefined ||
      value.title !== undefined ||
      value.isGroup !== undefined ||
      value.avatar !== undefined ||
      value.avatarUrl !== undefined ||
      value.lastMessage !== undefined ||
      value.lastSmsLocalId !== undefined ||
      value.lastMsg !== undefined ||
      value.conversationType !== undefined
    );
  }

  function isMessageLike(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const hasId = value.msgId !== undefined || value.globalMsgId !== undefined ||
      value.cliMsgId !== undefined || value.msg_id !== undefined || value.messageId !== undefined;
    const hasPeer = value.conversationId !== undefined || value.convId !== undefined ||
      value.fromUid !== undefined || value.uidFrom !== undefined || value.toUid !== undefined;
    const hasBody = value.message !== undefined || value.content !== undefined ||
      value.msgType !== undefined || value.type !== undefined || value.text !== undefined;
    return Boolean(hasId && hasPeer && hasBody);
  }

  function findNestedConversation(root) {
    const queue = [{ value: root, depth: 0 }];
    const seen = new Set();
    let visited = 0;
    while (queue.length && visited < 80) {
      const item = queue.shift();
      const value = item.value;
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      visited++;
      if (Array.isArray(value)) {
        if (item.depth < 2) {
          for (let i = 0; i < Math.min(value.length, 10); i++) {
            if (value[i] && typeof value[i] === 'object') queue.push({ value: value[i], depth: item.depth + 1 });
          }
        }
        continue;
      }
      if (isConversationLike(value)) return value;
      if (item.depth >= 2) continue;
      let keys = 0;
      for (const key of Object.keys(value)) {
        if (keys++ > 35) break;
        if (key === 'children' || key === 'child' || key === 'return' || key === 'sibling' || key === 'stateNode' || key === '_owner' || key === 'ref') continue;
        const child = value[key];
        if (child && typeof child === 'object') queue.push({ value: child, depth: item.depth + 1 });
      }
    }
    return null;
  }

  function findNestedMessage(root) {
    const queue = [{ value: root, depth: 0 }];
    const seen = new Set();
    let visited = 0;
    while (queue.length && visited < 90) {
      const item = queue.shift();
      const value = item.value;
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      visited++;
      if (Array.isArray(value)) {
        if (item.depth < 2) {
          for (let i = 0; i < Math.min(value.length, 8); i++) {
            if (value[i] && typeof value[i] === 'object') queue.push({ value: value[i], depth: item.depth + 1 });
          }
        }
        continue;
      }
      if (isMessageLike(value)) return value;
      if (item.depth >= 2) continue;
      let keys = 0;
      for (const key of Object.keys(value)) {
        if (keys++ > 35) break;
        if (key === 'children' || key === 'child' || key === 'return' || key === 'sibling' || key === 'stateNode' || key === '_owner' || key === 'ref') continue;
        const child = value[key];
        if (child && typeof child === 'object') queue.push({ value: child, depth: item.depth + 1 });
      }
    }
    return null;
  }

  function getConversationData(node) {
    let conversation = null;
    eachFiberProps(node, (props) => {
      if (conversation || !props || typeof props !== 'object') return;
      const candidates = [props.conversation, props.conv, props.conversationInfo, props.chatInfo, props.item, props.data];
      for (const cand of candidates) {
        if (isConversationLike(cand)) {
          conversation = cand;
          return;
        }
        if (Array.isArray(cand)) {
          for (let i = 0; i < Math.min(cand.length, 10); i++) {
            if (isConversationLike(cand[i])) {
              conversation = cand[i];
              return;
            }
          }
        }
      }
      if (isConversationLike(props)) {
        conversation = props;
        return;
      }
      const nested = findNestedConversation(props);
      if (nested) conversation = nested;
    });
    if (!conversation) return null;
    const id = normalizeId(conversation.userId);
    if (!id) return null;
    const name = cleanLabel(
      conversation.displayName ||
      conversation.dName ||
      conversation.name ||
      conversation.zaloName ||
      conversation.title
    ) || id;
    return { id, name, raw: conversation };
  }

  function getMessageData(node) {
    const messages = [];
    const seenMessages = new Set();
    let conversation = null;
    let senderName = '';
    const addMessage = (candidate) => {
      if (isMessageLike(candidate) && !seenMessages.has(candidate)) {
        seenMessages.add(candidate);
        messages.push(candidate);
      }
    };
    const considerProps = (props) => {
      if (!props || typeof props !== 'object') return;
      if (!conversation) {
        const conv = props.conversation || props.chatConversation || props.conv;
        if (isConversationLike(conv)) conversation = conv;
      }
      if (!senderName && typeof props.senderName === 'string') {
        senderName = cleanLabel(props.senderName);
      }
      if (messages.length) return;
      const candidates = [props.message, props.msg, props.msgInfo, props.chatItem, props.item, props.data];
      for (const cand of candidates) {
        if (isMessageLike(cand)) {
          addMessage(cand);
          continue;
        }
        if (Array.isArray(cand)) {
          const limit = Math.min(cand.length, 80);
          for (let i = 0; i < limit; i++) addMessage(cand[i]);
        }
      }
      if (!messages.length) {
        const nested = findNestedMessage(props);
        if (nested) addMessage(nested);
      }
    };

    let fiber = getFiber(node);
    const visitedFibers = new Set();
    let depth = 0;
    while (fiber && depth < 28 && !visitedFibers.has(fiber)) {
      visitedFibers.add(fiber);
      const propSources = [];
      try {
        if (fiber.memoizedProps) propSources.push(fiber.memoizedProps);
        if (fiber.pendingProps && fiber.pendingProps !== fiber.memoizedProps) propSources.push(fiber.pendingProps);
        if (fiber.stateNode && typeof fiber.stateNode === 'object') {
          if (fiber.stateNode.props) propSources.push(fiber.stateNode.props);
          if (fiber.stateNode.state) propSources.push(fiber.stateNode.state);
        }
      } catch (_) {}
      for (const props of propSources) considerProps(props);
      if (messages.length && (conversation || depth >= 4)) break;
      fiber = fiber.return;
      depth++;
    }
    if (!messages.length) {
      const eventProps = getEventProps(node);
      if (eventProps) considerProps(eventProps);
    }
    if (!messages.length) return null;
    let conversationId = conversation ? normalizeId(conversation.userId) : '';
    if (!conversationId) {
      conversationId = normalizeId(messages[0].conversationId || messages[0].convId);
    }
    const conversationName = conversation
      ? cleanLabel(conversation.displayName || conversation.dName || conversation.name || conversation.zaloName || '')
      : '';
    return {
      messages,
      conversation,
      conversationId,
      conversationName,
      senderName,
    };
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

  function safeRaw(value, depth, seen, budget) {
    if (value === null || value === undefined) return value;
    const kind = typeof value;
    if (kind === 'string') return value.length > 8000 ? value.slice(0, 8000) : value;
    if (kind === 'number' || kind === 'boolean') return value;
    if (kind !== 'object') return undefined;
    if (depth <= 0 || seen.has(value)) return undefined;
    if (budget.count >= 120) return undefined;
    if (typeof Node !== 'undefined' && value instanceof Node) return undefined;
    seen.add(value);
    budget.count++;
    if (Array.isArray(value)) {
      const out = [];
      const limit = Math.min(value.length, 12);
      for (let i = 0; i < limit; i++) {
        const item = safeRaw(value[i], depth - 1, seen, budget);
        if (item !== undefined) out.push(item);
      }
      return out;
    }
    const out = {};
    let keys = 0;
    for (const key of Object.keys(value)) {
      if (keys++ >= 40) break;
      const child = value[key];
      if (typeof child === 'function' || typeof child === 'symbol' || typeof child === 'undefined') continue;
      const cloned = safeRaw(child, depth - 1, seen, budget);
      if (cloned !== undefined) out[key] = cloned;
    }
    return out;
  }

  function extractMessageText(message, node) {
    const candidates = [message.message, message.content, message.text, message.caption];
    for (const value of candidates) {
      if (typeof value === 'string') {
        const text = cleanText(value);
        if (text) return text;
      } else if (value && typeof value === 'object') {
        const inner = value.text || value.content || value.msg || value.caption;
        if (typeof inner === 'string') {
          const text = cleanText(inner);
          if (text) return text;
        }
      }
    }
    let contentNode = null;
    try { contentNode = node.querySelector('.chat-content'); } catch (_) {}
    if (!contentNode) contentNode = node;
    return cleanText(contentNode.innerText || contentNode.textContent || '');
  }

  function buildMessageRecord(message, info, node, current) {
    if (!message) return null;
    const conversation = info.conversation;
    let conversationId = (conversation && normalizeId(conversation.userId)) ||
      (current && normalizeId(current.id)) ||
      normalizeId(info.conversationId);
    if (!conversationId) return null;
    const conversationName = info.conversationName ||
      cleanLabel(current && current.name) ||
      conversationId;

    const rawId = message.msgId !== undefined && message.msgId !== null && message.msgId !== ''
      ? message.msgId
      : (message.globalMsgId !== undefined && message.globalMsgId !== null && message.globalMsgId !== ''
        ? message.globalMsgId
        : message.cliMsgId);
    const msgId = cleanIdValue(rawId);
    const tsRaw = message.sendDttm !== undefined
      ? message.sendDttm
      : (message.ts !== undefined ? message.ts : (message.timestamp !== undefined ? message.timestamp : message.sendTime));
    const ts = normalizeTs(tsRaw);

    const isMe = Boolean(node.classList && typeof node.classList.contains === 'function' && node.classList.contains('me')) ||
      message.fromUid === '0' || message.fromUid === 0 || message.fromSelf === true || message.isSelf === true;
    const hasFrom = message.fromUid !== undefined || message.uidFrom !== undefined || message.senderId !== undefined;
    const direction = isMe ? 'out' : (hasFrom ? 'in' : 'unknown');
    const senderId = cleanIdValue(
      message.fromUid !== undefined ? message.fromUid :
        (message.uidFrom !== undefined ? message.uidFrom : message.senderId)
    );
    const senderName = cleanLabel(message.dName || message.senderName || message.fromName || (info && info.senderName) || '');
    const typeRaw = message.msgType !== undefined ? message.msgType : message.type;
    const type = typeRaw !== undefined && typeRaw !== null && typeRaw !== ''
      ? cleanLabel(typeRaw).slice(0, 64)
      : 'text';
    const text = extractMessageText(message, node);
    const raw = safeRaw(message, 2, new Set(), { count: 0 });

    const record = {
      conversationId,
      conversationName,
      msgId: msgId || undefined,
      ts,
      direction,
      senderId: senderId || undefined,
      senderName: senderName || undefined,
      type: type || 'text',
      text,
    };
    if (raw && typeof raw === 'object') record.raw = raw;
    return record;
  }

  function getConversationInfoFromElement(node) {
    if (!node || isExcludedNode(node)) return null;
    let domName = '';
    try {
      const nameNode = node.querySelector('.conv-item-title__name');
      domName = cleanLabel(nameNode && nameNode.textContent);
    } catch (_) {}
    const cached = convInfoCache.get(node);
    if (cached && (!domName || domName === cached.name)) return cached;
    // Tên trên DOM đổi khác cache: node có thể đã bị React dùng lại cho hội thoại
    // khác (hoặc hội thoại đổi tên) nên phải trích xuất lại ID thay vì dùng cache cũ.
    // Trích xuất React fiber khá nặng (đi ngược tối đa 28 tầng + BFS) nên chỉ làm
    // một lần cho mỗi DOM node; các lần quét sau chỉ đọc lại tên hiển thị.
    const info = getConversationData(node);
    if (!info || !info.id) return null;
    const name = domName || info.name || info.id;
    const out = { id: info.id, name };
    convInfoCache.set(node, out);
    return out;
  }

  function getCurrentConversationFromDom() {
    let activeNodes = [];
    try { activeNodes = document.querySelectorAll(CONV_ACTIVE_SELECTOR); } catch (_) {}
    for (const node of activeNodes) {
      const info = getConversationInfoFromElement(node);
      if (info) return info;
    }

    let chatNodes = [];
    try { chatNodes = document.querySelectorAll(CHAT_ITEM_SELECTOR); } catch (_) {}
    const limit = Math.min(chatNodes.length, 4);
    for (let i = 0; i < limit; i++) {
      const data = getMessageData(chatNodes[i]);
      if (!data || !data.conversation) continue;
      const id = normalizeId(data.conversation.userId);
      if (!id) continue;
      const name = data.conversationName || id;
      return { id, name };
    }
    return null;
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
    let nodes = [];
    try { nodes = document.querySelectorAll(CONV_SELECTOR); } catch (_) {}
    const limit = Math.min(nodes.length, 400);
    for (let i = 0; i < limit; i++) {
      const node = nodes[i];
      if (!node || isExcludedNode(node)) continue;
      const info = getConversationInfoFromElement(node);
      if (info) reportDetected(info.id, info.name);
    }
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
    const current = getCurrentConversationFromDom();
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

  function scanDomMessages(current) {
    // Không có hội thoại nào đang được theo dõi thì bỏ qua hoàn toàn việc duyệt DOM tin nhắn.
    if (!selectedIds.size) return;
    if (!current || !selectedIds.has(current.id)) return;
    let nodes = [];
    try { nodes = document.querySelectorAll(CHAT_ITEM_SELECTOR); } catch (_) {}
    const limit = Math.min(nodes.length, 300);
    for (let i = 0; i < limit; i++) {
      const node = nodes[i];
      if (!node || isExcludedNode(node)) continue;
      const info = getMessageData(node);
      if (!info || !info.messages || !info.messages.length) continue;
      for (const message of info.messages) {
        const record = buildMessageRecord(message, info, node, current);
        if (!record) continue;
        if (!selectedIds.has(record.conversationId)) continue;
        const signature = `${record.msgId || ''}|${record.ts}|${record.direction}|${String(record.text || '').slice(0, 200)}`;
        let seenSignatures = domNodeLastSignature.get(node);
        if (!seenSignatures) {
          seenSignatures = new Set();
          domNodeLastSignature.set(node, seenSignatures);
        }
        if (seenSignatures.has(signature)) continue;
        seenSignatures.add(signature);
        if (seenSignatures.size > 80) {
          const first = seenSignatures.values().next().value;
          seenSignatures.delete(first);
        }
        const key = record.msgId
          ? `${record.conversationId}:${record.msgId}`
          : `dom:${record.conversationId}:${hashString(signature)}`;
        if (!rememberKey(sentKeys, key)) continue;
        sendIngest(record);
      }
    }
  }

  function normalizeField(obj, keys) {
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
    }
    return '';
  }

  function extractNetworkMessage(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const conversationId = normalizeId(normalizeField(obj, [
      'conversationId', 'conversation_id', 'convId', 'conv_id',
      'threadId', 'thread_id', 'groupId', 'group_id',
      'chatId', 'chat_id', 'cid', 'toid', 'toId', 'to_id', 'toUid', 'uidTo', 'uid_to', 'idTo', 'id_to',
    ]));
    if (!conversationId) return null;
    const textRaw = normalizeField(obj, ['message', 'content', 'text', 'msg', 'caption']);
    if (typeof textRaw !== 'string') return null;
    const text = cleanText(textRaw);
    if (!text) return null;
    const msgIdRaw = normalizeField(obj, ['msgId', 'msg_id', 'msgid', 'globalMsgId', 'messageId', 'message_id', 'clientMsgId', 'cliMsgId']);
    const tsRaw = normalizeField(obj, ['sendDttm', 'send_dttm', 'ts', 'timestamp', 'time', 'sendTime', 'send_time']);
    const fromRaw = normalizeField(obj, ['fromUid', 'from_uid', 'uidFrom', 'uid_from', 'fromId', 'from_id', 'senderId', 'sender_id']);
    if (!msgIdRaw && !(tsRaw && fromRaw)) return null;
    const explicitDir = normalizeField(obj, ['direction', 'dir']);
    let direction = 'unknown';
    if (fromRaw === '0' || fromRaw === 0 || obj.fromSelf === true || obj.isSelf === true) direction = 'out';
    else if (/^(out|sent|self|me)$/i.test(String(explicitDir))) direction = 'out';
    else if (/^(in|received|recv)$/i.test(String(explicitDir))) direction = 'in';
    else if (fromRaw !== '') direction = 'in';
    const typeRaw = normalizeField(obj, ['msgType', 'msg_type', 'type']);
    const record = {
      conversationId,
      msgId: msgIdRaw ? cleanIdValue(msgIdRaw) : undefined,
      ts: normalizeTs(tsRaw),
      direction,
      senderId: fromRaw ? cleanIdValue(fromRaw) : undefined,
      senderName: cleanLabel(normalizeField(obj, ['dName', 'senderName', 'sender_name', 'fromName', 'from_name'])) || undefined,
      type: typeRaw !== '' ? cleanLabel(typeRaw).slice(0, 64) || 'text' : 'text',
      text,
    };
    const raw = safeRaw(obj, 2, new Set(), { count: 0 });
    if (raw && typeof raw === 'object') record.raw = raw;
    return record;
  }

  function handleNetworkMessage(message) {
    if (!message || !message.conversationId) return;
    if (!selectedIds.has(message.conversationId)) return;
    const key = `${message.conversationId}:${message.msgId || hashString(`${message.ts}|${message.senderId}|${message.text}`)}`;
    if (!rememberKey(networkSentKeys, key)) return;
    sendIngest(message);
  }

  function processJsonPayload(data) {
    if (!selectedIds.size) return;
    if (!data || typeof data !== 'object') return;
    const stack = [{ value: data, depth: 0 }];
    let visited = 0;
    while (stack.length && visited < 3000) {
      const item = stack.pop();
      const value = item.value;
      if (!value || typeof value !== 'object') continue;
      visited++;
      if (Array.isArray(value)) {
        if (item.depth < 7) {
          for (const child of value) {
            if (child && typeof child === 'object') stack.push({ value: child, depth: item.depth + 1 });
          }
        }
        continue;
      }
      if (item.depth < 7) {
        const message = extractNetworkMessage(value);
        if (message) handleNetworkMessage(message);
        for (const key of Object.keys(value)) {
          const child = value[key];
          if (child && typeof child === 'object' && item.depth < 7) {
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
          if (!selectedIds.size) return promise;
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
          if (!selectedIds.size) return origSend.apply(this, arguments);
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
                  if (!selectedIds.size) return;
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

  function scan() {
    refreshSelection(false);
    scanKnownConversations();
    const current = reportCurrent();
    scanDomMessages(current);
  }

  let scanTimer = 0;
  function onDomMutation() {
    // Gộp mọi thay đổi DOM trong một cửa sổ ngắn thay vì quét theo từng frame:
    // lúc Zalo khởi động/đồng bộ, DOM đổi liên tục nên quét mỗi frame rất nặng.
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      if (document.hidden) return;
      try { scan(); } catch (_) {}
    }, 350);
  }

  installNetworkHooks();
  refreshSelection(true);
  try {
    window.addEventListener('zalux:agent-state-changed', () => {
      refreshSelection(true);
      onDomMutation();
    });
  } catch (_) {}

  try {
    const observer = new MutationObserver(onDomMutation);
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
    });
  } catch (_) {}

  setInterval(() => {
    if (document.hidden) return;
    try { scan(); } catch (_) {}
  }, 3000);

  window.__zaluxAgentObserver = {
    getCurrentConversation: () => {
      const current = reportCurrent();
      return current ? { id: current.id, name: current.name } : null;
    },
    getConversationFromElement: (node) => {
      const info = getConversationInfoFromElement(node);
      if (info) reportDetected(info.id, info.name);
      return info;
    },
    refreshSelection: () => refreshSelection(true),
    scan: () => {
      try { scan(); } catch (_) {}
    },
  };
})();
