'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_TEXT_LENGTH = 20000;
const MAX_RAW_BYTES = 50000;
const MAX_KNOWN = 100;
const MAX_CONVERSATIONS = 500;
const MAX_SEEN_KEYS = 5000;
const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;

function cleanString(value, max) {
  if (value === undefined || value === null) return '';
  const str = typeof value === 'string' ? value : String(value);
  return str.replace(/\u0000/g, '').trim().slice(0, max);
}

function extractConversationId(raw) {
  let str = cleanString(raw, 2048);
  if (!str) return '';
  if (/^https?:\/\//i.test(str) || /[?&#]/.test(str) || str.indexOf('/') >= 0) {
    const byQuery = str.match(/[?&#](?:conv[_-]?id|conversation[_-]?id|thread[_-]?id|chat[_-]?id|cid)=([^&#\s]+)/i);
    const byPath = str.match(/\/(?:conversation|conversations|chat|chats|thread|threads|messages?|c)\/([A-Za-z0-9_.:@-]{1,128})/i);
    const match = byQuery || byPath;
    if (match) {
      try {
        return decodeURIComponent(match[1]).trim();
      } catch (_) {
        return match[1].trim();
      }
    }
  }
  return str;
}

function normalizeConversationId(raw) {
  const id = extractConversationId(raw);
  if (!id || !ID_RE.test(id)) return '';
  if (/^(div_|tab_|btn_|icon_|za-setup)/i.test(id)) return '';
  return id;
}

function normalizeDirection(raw) {
  const value = cleanString(raw, 16).toLowerCase();
  if (value === 'out' || value === 'sent' || value === 'self' || value === 'me' || value === 'outgoing') return 'out';
  if (value === 'in' || value === 'received' || value === 'recv' || value === 'incoming' || value === 'other') return 'in';
  return 'unknown';
}

function normalizeTimestamp(raw, fallback) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  if (num < 1e12) return Math.floor(num * 1000);
  return Math.floor(num);
}

function hash32(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex').slice(0, 32);
}

function atomicWrite(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch (_) {}
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
}

function createAgentStore(options) {
  const userDataDir = options && options.userDataDir;
  if (!userDataDir) throw new Error('userDataDir is required');
  const nowFn = options && typeof options.now === 'function' ? options.now : () => Date.now();

  const configPath = path.join(userDataDir, 'za-agent.json');
  const knownPath = path.join(userDataDir, 'za-agent-known.json');
  const rootDir = path.join(userDataDir, 'za-agent');
  const messagesDir = path.join(rootDir, 'messages');
  const statsPath = path.join(rootDir, 'stats.json');

  function loadConfig() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (_) {}
    const cfg = { enabled: true, conversations: [] };
    if (!raw || typeof raw !== 'object') return cfg;
    if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
    if (!Array.isArray(raw.conversations)) return cfg;
    const seen = new Set();
    for (const item of raw.conversations) {
      if (!item || typeof item !== 'object') continue;
      const id = normalizeConversationId(item.id || item.conversationId);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      cfg.conversations.push({
        id,
        name: cleanString(item.name, 160) || id,
        addedAt: Number(item.addedAt) > 0 ? Number(item.addedAt) : nowFn(),
      });
      if (cfg.conversations.length >= MAX_CONVERSATIONS) break;
    }
    return cfg;
  }

  function loadKnown() {
    const map = new Map();
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(knownPath, 'utf8')); } catch (_) {}
    if (!Array.isArray(raw)) return map;
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const id = normalizeConversationId(item.id || item.conversationId);
      if (!id || map.has(id)) continue;
      map.set(id, {
        id,
        name: cleanString(item.name, 160) || id,
        lastSeen: Number(item.lastSeen) > 0 ? Number(item.lastSeen) : 0,
      });
    }
    return map;
  }

  function loadStats() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(statsPath, 'utf8')); } catch (_) {}
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const key of Object.keys(raw)) {
      const id = normalizeConversationId(key);
      const item = raw[key];
      if (!id || !item || typeof item !== 'object') continue;
      out[id] = {
        count: Math.max(0, Math.floor(Number(item.count) || 0)),
        lastTs: Math.max(0, Math.floor(Number(item.lastTs) || 0)),
        lastSavedAt: Math.max(0, Math.floor(Number(item.lastSavedAt) || 0)),
      };
    }
    return out;
  }

  const cfg = loadConfig();
  const knownMap = loadKnown();
  const stats = loadStats();
  const seenByConversation = new Map();
  let knownDirty = false;
  let knownTimer = null;

  function saveConfig() {
    atomicWrite(configPath, JSON.stringify({
      enabled: cfg.enabled,
      conversations: cfg.conversations,
    }, null, 2));
  }

  function saveStats() {
    atomicWrite(statsPath, JSON.stringify(stats, null, 2));
  }

  function flushKnown() {
    if (knownTimer) {
      clearTimeout(knownTimer);
      knownTimer = null;
    }
    knownDirty = false;
    const list = Array.from(knownMap.values())
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
      .slice(0, MAX_KNOWN);
    atomicWrite(knownPath, JSON.stringify(list, null, 2));
  }

  function scheduleKnownSave() {
    knownDirty = true;
    if (knownTimer) return;
    knownTimer = setTimeout(() => {
      knownTimer = null;
      if (knownDirty) flushKnown();
    }, 500);
    if (typeof knownTimer.unref === 'function') knownTimer.unref();
  }

  function touchKnown(id, name) {
    const prev = knownMap.get(id);
    const cleanName = cleanString(name, 160);
    knownMap.set(id, {
      id,
      name: cleanName || (prev && prev.name) || id,
      lastSeen: nowFn(),
    });
    if (knownMap.size > MAX_KNOWN) {
      const ordered = Array.from(knownMap.values()).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      for (const item of ordered.slice(MAX_KNOWN)) knownMap.delete(item.id);
    }
    scheduleKnownSave();
  }

  function messageFilePath(conversationId) {
    return path.join(messagesDir, `${hash32(conversationId)}.jsonl`);
  }

  function getSeenSet(conversationId) {
    let set = seenByConversation.get(conversationId);
    if (!set) {
      set = new Set();
      seenByConversation.set(conversationId, set);
    }
    return set;
  }

  function detect(conversation) {
    if (!conversation || typeof conversation !== 'object') return false;
    const id = normalizeConversationId(conversation.id || conversation.conversationId);
    if (!id) return false;
    touchKnown(id, conversation.name || conversation.conversationName);
    return true;
  }

  function setEnabled(enabled) {
    cfg.enabled = Boolean(enabled);
    saveConfig();
    return getSnapshot();
  }

  function setConversation(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const id = normalizeConversationId(data.id || data.conversationId);
    if (!id) throw new Error('ID hội thoại không hợp lệ');
    const shouldSave = data.save !== undefined ? Boolean(data.save) : true;
    const name = cleanString(data.name || data.conversationName, 160);
    const idx = cfg.conversations.findIndex((item) => item.id === id);

    if (shouldSave) {
      if (idx >= 0) {
        if (name) cfg.conversations[idx].name = name;
      } else {
        cfg.conversations.push({
          id,
          name: name || id,
          addedAt: nowFn(),
        });
        if (cfg.conversations.length > MAX_CONVERSATIONS) {
          cfg.conversations.splice(0, cfg.conversations.length - MAX_CONVERSATIONS);
        }
      }
      touchKnown(id, name);
      saveConfig();
    } else if (idx >= 0) {
      cfg.conversations.splice(idx, 1);
      saveConfig();
    }
    return getSnapshot();
  }

  function ingest(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') return { saved: false, reason: 'invalid' };
    if (!cfg.enabled) return { saved: false, reason: 'disabled' };

    const conversationId = normalizeConversationId(
      rawMessage.conversationId || rawMessage.convId || rawMessage.conv_id ||
      rawMessage.threadId || rawMessage.chatId || rawMessage.cid
    );
    if (!conversationId) return { saved: false, reason: 'invalid_conversation' };

    const selected = cfg.conversations.find((item) => item.id === conversationId);
    if (!selected) return { saved: false, reason: 'not_selected' };

    const rawText = rawMessage.text !== undefined
      ? rawMessage.text
      : (rawMessage.content !== undefined ? rawMessage.content : rawMessage.message);
    const text = cleanString(rawText, MAX_TEXT_LENGTH);
    const rawType = cleanString(rawMessage.type, 64);
    const type = rawType || (text ? 'text' : 'unknown');
    const rawSource = rawMessage.raw !== undefined ? rawMessage.raw : rawMessage.payload;
    if (!text && !rawType && rawSource === undefined) return { saved: false, reason: 'empty' };

    const providedId = cleanString(
      rawMessage.msgId || rawMessage.msg_id || rawMessage.messageId || rawMessage.message_id || rawMessage.id,
      128
    );
    const senderId = cleanString(
      rawMessage.senderId || rawMessage.sender_id || rawMessage.fromId || rawMessage.uidFrom || rawMessage.from,
      128
    );
    const senderName = cleanString(rawMessage.senderName || rawMessage.fromName, 160);
    const direction = normalizeDirection(rawMessage.direction !== undefined ? rawMessage.direction : rawMessage.dir);
    const ts = normalizeTimestamp(
      rawMessage.ts !== undefined
        ? rawMessage.ts
        : (rawMessage.timestamp !== undefined ? rawMessage.timestamp : (rawMessage.time !== undefined ? rawMessage.time : rawMessage.sendTime)),
      nowFn()
    );

    const dedupeKey = providedId
      ? `id:${providedId}`
      : `h:${hash32(`${ts}|${senderId}|${direction}|${text}`)}`;
    const seen = getSeenSet(conversationId);
    if (seen.has(dedupeKey)) return { saved: false, reason: 'duplicate' };

    const msgId = providedId || hash32(`${conversationId}|${ts}|${senderId}|${direction}|${text}`);
    const record = {
      savedAt: nowFn(),
      conversationId,
      conversationName: selected.name || conversationId,
      msgId,
      ts,
      direction,
      senderId,
      senderName,
      type: type || 'unknown',
      text,
    };

    if (rawSource !== undefined) {
      try {
        const serialized = JSON.stringify(rawSource);
        if (serialized && serialized.length <= MAX_RAW_BYTES) {
          record.raw = rawSource;
        } else {
          record.rawTruncated = true;
        }
      } catch (_) {
        record.rawTruncated = true;
      }
    }

    fs.mkdirSync(messagesDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(messageFilePath(conversationId), `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(messageFilePath(conversationId), 0o600); } catch (_) {}

    seen.add(dedupeKey);
    while (seen.size > MAX_SEEN_KEYS) {
      seen.delete(seen.values().next().value);
    }

    const currentStats = stats[conversationId] || { count: 0, lastTs: 0, lastSavedAt: 0 };
    currentStats.count += 1;
    currentStats.lastTs = Math.max(currentStats.lastTs || 0, ts);
    currentStats.lastSavedAt = record.savedAt;
    stats[conversationId] = currentStats;
    saveStats();

    return { saved: true, msgId, conversationId };
  }

  function getSnapshot() {
    if (knownDirty) flushKnown();

    const savedIds = new Map(cfg.conversations.map((item) => [item.id, item]));
    const conversations = cfg.conversations.map((item) => {
      const st = stats[item.id] || {};
      return {
        id: item.id,
        name: item.name || item.id,
        addedAt: item.addedAt || 0,
        count: Number(st.count) || 0,
        lastTs: Number(st.lastTs) || 0,
        lastSavedAt: Number(st.lastSavedAt) || 0,
      };
    });

    const merged = new Map();
    for (const item of knownMap.values()) {
      merged.set(item.id, {
        id: item.id,
        name: item.name || item.id,
        lastSeen: item.lastSeen || 0,
        saved: savedIds.has(item.id),
        count: Number((stats[item.id] || {}).count) || 0,
      });
    }
    for (const item of cfg.conversations) {
      const known = merged.get(item.id);
      const st = stats[item.id] || {};
      merged.set(item.id, {
        id: item.id,
        name: (known && known.name && known.name !== item.id ? known.name : item.name) || item.id,
        lastSeen: Math.max((known && known.lastSeen) || 0, item.addedAt || 0),
        saved: true,
        count: Number(st.count) || 0,
      });
    }

    const known = Array.from(merged.values()).sort((a, b) => {
      if (a.saved !== b.saved) return a.saved ? -1 : 1;
      return (b.lastSeen || 0) - (a.lastSeen || 0);
    });

    let totalMessages = 0;
    for (const key of Object.keys(stats)) {
      totalMessages += Number(stats[key].count) || 0;
    }

    return {
      enabled: cfg.enabled,
      conversations,
      known,
      totalMessages,
      totalSavedConversations: cfg.conversations.length,
      storageDir: messagesDir,
    };
  }

  return {
    detect,
    setEnabled,
    setConversation,
    ingest,
    getSnapshot,
    flush: () => { if (knownDirty) flushKnown(); },
    _paths: { configPath, knownPath, messagesDir, statsPath, messageFilePath },
  };
}

module.exports = {
  createAgentStore,
  normalizeConversationId,
  extractConversationId,
  normalizeDirection,
  normalizeTimestamp,
};
