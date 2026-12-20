'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const SCHEMA_VERSION = 2;
const MAX_TEXT_LENGTH = 20000;
const MAX_RAW_BYTES = 50000;
const MAX_KNOWN = 100;
const MAX_CONVERSATIONS = 500;
const MAX_SEEN_KEYS = 5000;
const MAX_MEDIA_PER_MESSAGE = 16;
const MAX_MEDIA_BYTES = 40 * 1024 * 1024;
const MAX_REMOTE_BYTES = 30 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const TRUSTED_MEDIA_HOST = /(^|\.)(zadn\.vn|zdn\.vn|zalo\.me|zaloapp\.com|zing\.vn)$/i;
const GROUP_GAP_MS = 5 * 60 * 1000;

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

function normalizeKind(rawKind, type) {
  const kind = cleanString(rawKind, 24).toLowerCase();
  if (kind) return kind;
  const t = cleanString(type, 24);
  if (t === '1') return 'text';
  if (t === '2') return 'photo';
  if (t === '3') return 'sticker';
  if (t === '6') return 'link';
  if (t === '18') return 'video';
  return 'unknown';
}

function normalizeMediaKind(raw) {
  const kind = cleanString(raw, 24).toLowerCase();
  if (kind === 'photo' || kind === 'image' || kind === 'picture' || kind === 'sticker' || kind === 'avatar') return 'image';
  if (kind === 'video' || kind === 'video_thumb' || kind === 'video_thumbnail') return 'video_thumb';
  if (kind === 'link' || kind === 'link_thumb' || kind === 'link_thumbnail') return 'link_thumb';
  return kind || 'image';
}

function hash32(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex').slice(0, 32);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sanitizeToken(value, max) {
  const token = String(value || '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return token.slice(0, max || 64) || 'msg';
}

function conversationFolderName(id) {
  const raw = String(id || '');
  const simple = /^[A-Za-z0-9_-]{1,64}$/.test(raw);
  if (simple) return raw;
  const base = raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 56) || 'conv';
  return `${base}-${hash32(raw).slice(0, 8)}`;
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function dateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function dateLabel(ts) {
  const d = new Date(ts);
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function timeLabel(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function dateTimeLabel(ts) {
  return `${dateLabel(ts)} ${timeLabel(ts)}`;
}

function sniffMediaExt(buf, fallback) {
  const cleanFallback = String(fallback || '').toLowerCase().replace(/^\./, '').replace(/^jpeg$/, 'jpg');
  const fb = /^[a-z0-9]{1,5}$/.test(cleanFallback) ? cleanFallback : 'bin';
  if (!buf || !buf.length) return fb;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 4 && buf.slice(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0x0a) return 'jxl';
  if (buf.length >= 12 && buf.slice(4, 8).toString('ascii') === 'ftyp') return 'mp4';
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x00 && buf[3] === 0x0c && buf.slice(4, 8).toString('ascii') === 'JXL ') return 'jxl';
  return fb;
}

function atomicWrite(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch (_) {}
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
}

function readJsonFile(filePath, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed === undefined || parsed === null ? fallback : parsed;
  } catch (_) {
    return fallback;
  }
}

function readJsonlRecords(filePath) {
  let text = '';
  try { text = fs.readFileSync(filePath, 'utf8'); } catch (_) { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch (_) {}
  }
  return out;
}

function dedupeKeyFor(record) {
  const msgId = cleanString(record && (record.msgId || record.msg_id || record.messageId), 128);
  if (msgId) return `id:${msgId}`;
  const text = cleanString(record && (record.text !== undefined ? record.text : record.message), MAX_TEXT_LENGTH);
  return `h:${hash32(`${Number(record && record.ts) || 0}|${cleanString(record && record.senderId, 128)}|${normalizeDirection(record && record.direction)}|${text}`)}`;
}

function stripRawFromMediaItem(item) {
  return {
    file: cleanString(item.file, 240),
    kind: normalizeMediaKind(item.kind),
    width: Math.max(0, Math.floor(Number(item.width) || 0)),
    height: Math.max(0, Math.floor(Number(item.height) || 0)),
    bytes: Math.max(0, Math.floor(Number(item.bytes) || 0)),
    sha256: cleanString(item.sha256, 64),
    source: cleanString(item.source, 32),
    status: cleanString(item.status, 24),
    url: cleanString(item.url, 2048),
    savedAt: Math.max(0, Math.floor(Number(item.savedAt) || 0)),
  };
}

function normalizeStoredRecord(raw, fallbackSeq) {
  if (!raw || typeof raw !== 'object') return null;
  const conversationId = normalizeConversationId(raw.conversationId || raw.convId);
  if (!conversationId) return null;
  const type = cleanString(raw.type, 64) || 'text';
  const media = [];
  if (Array.isArray(raw.media)) {
    for (const item of raw.media) {
      if (!item || typeof item !== 'object') continue;
      const entry = stripRawFromMediaItem(item);
      if (entry.file || entry.url) media.push(entry);
      if (media.length >= MAX_MEDIA_PER_MESSAGE) break;
    }
  }
  const rec = {
    seq: Math.max(1, Math.floor(Number(raw.seq) || fallbackSeq || 1)),
    savedAt: Math.max(0, Math.floor(Number(raw.savedAt) || 0)),
    conversationId,
    conversationName: cleanString(raw.conversationName, 160) || conversationId,
    msgId: cleanString(raw.msgId, 128),
    ts: Math.max(0, Math.floor(Number(raw.ts) || 0)),
    direction: normalizeDirection(raw.direction),
    senderId: cleanString(raw.senderId, 128),
    senderName: cleanString(raw.senderName, 160),
    type,
    kind: normalizeKind(raw.kind, type),
    text: cleanString(raw.text, MAX_TEXT_LENGTH),
    media,
  };
  if (raw.quote && typeof raw.quote === 'object') {
    const q = {
      msgId: cleanString(raw.quote.msgId, 128),
      senderName: cleanString(raw.quote.senderName, 160),
      text: cleanString(raw.quote.text, 4000),
    };
    if (q.msgId || q.text || q.senderName) rec.quote = q;
  }
  if (raw.linkUrl) rec.linkUrl = cleanString(raw.linkUrl, 2048);
  if (raw.raw && typeof raw.raw === 'object') rec.raw = raw.raw;
  if (raw.rawTruncated) rec.rawTruncated = true;
  return rec;
}

function createAgentStore(options) {
  const userDataDir = options && options.userDataDir;
  if (!userDataDir) throw new Error('userDataDir is required');
  const nowFn = options && typeof options.now === 'function' ? options.now : () => Date.now();

  const configPath = path.join(userDataDir, 'za-agent.json');
  const knownPath = path.join(userDataDir, 'za-agent-known.json');
  const rootDir = path.join(userDataDir, 'za-agent');
  const conversationsDir = path.join(rootDir, 'conversations');
  const legacyMessagesDir = path.join(rootDir, 'messages');
  const statsPath = path.join(rootDir, 'stats.json');
  const catalogPath = path.join(conversationsDir, 'index.json');
  const readmePath = path.join(conversationsDir, 'README.md');

  function conversationPaths(conversationId) {
    const folder = conversationFolderName(conversationId);
    const dir = path.join(conversationsDir, folder);
    const mediaDir = path.join(dir, 'media');
    return {
      folder,
      dir,
      mediaDir,
      messagesPath: path.join(dir, 'messages.jsonl'),
      layoutPath: path.join(dir, 'layout.json'),
      transcriptPath: path.join(dir, 'transcript.md'),
      metaPath: path.join(dir, 'meta.json'),
      mediaIndexPath: path.join(mediaDir, 'index.json'),
    };
  }

  function legacyMessageFilePath(conversationId) {
    return path.join(legacyMessagesDir, `${hash32(conversationId)}.jsonl`);
  }

  function loadConfig() {
    const raw = readJsonFile(configPath, null);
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
    const raw = readJsonFile(knownPath, null);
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
    const raw = readJsonFile(statsPath, null);
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const key of Object.keys(raw)) {
      const id = normalizeConversationId(key);
      const item = raw[key];
      if (!id || !item || typeof item !== 'object') continue;
      out[id] = {
        count: Math.max(0, Math.floor(Number(item.count) || 0)),
        mediaCount: Math.max(0, Math.floor(Number(item.mediaCount) || 0)),
        lastTs: Math.max(0, Math.floor(Number(item.lastTs) || 0)),
        lastSavedAt: Math.max(0, Math.floor(Number(item.lastSavedAt) || 0)),
      };
    }
    return out;
  }

  const cfg = loadConfig();
  const knownMap = loadKnown();
  const stats = loadStats();
  const states = new Map();
  const seenByConversation = new Map();
  let knownDirty = false;
  let knownTimer = null;
  let catalogTimer = null;

  function saveConfig() {
    atomicWrite(configPath, JSON.stringify({
      enabled: cfg.enabled,
      conversations: cfg.conversations,
    }, null, 2));
  }

  function saveStats() {
    atomicWrite(statsPath, JSON.stringify(stats, null, 2));
  }

  function readmeText() {
    return [
      '# Zalux — kho hội thoại đã lưu',
      '',
      'Mỗi hội thoại là một thư mục con logic:',
      '',
      '- `<id hội thoại>/meta.json` — thông tin hội thoại: id, tên, số tin, số media, người tham gia.',
      '- `<id hội thoại>/messages.jsonl` — mỗi dòng 1 tin nhắn JSON đầy đủ (thời gian, người gửi, loại, nội dung, quote, media).',
      '- `<id hội thoại>/layout.json` — bố cục dựng sẵn theo ngày → nhóm người gửi → tin nhắn, kèm media/quotes để agent dựng lại hội thoại.',
      '- `<id hội thoại>/transcript.md` — bản transcript đọc được (dành cho agent tóm tắt).',
      '- `<id hội thoại>/media/` — ảnh/media đã tải về, kèm `index.json` mô tả từng file.',
      '- `index.json` (thư mục này) — danh mục các hội thoại đã lưu.',
      '',
      'Ghi chú: ảnh được sao chép từ bộ nhớ đệm đã giải mã của Zalo (JPEG/PNG/WebP); nếu chưa có bản địa phương thì lưu URL gốc để tham chiếu.',
      '',
    ].join('\n');
  }

  function ensureReadme() {
    try {
      if (!fs.existsSync(readmePath)) {
        fs.mkdirSync(conversationsDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(readmePath, readmeText(), { encoding: 'utf8', mode: 0o600 });
      }
    } catch (_) {}
  }

  function scheduleCatalogSave() {
    if (catalogTimer) return;
    catalogTimer = setTimeout(() => {
      catalogTimer = null;
      writeCatalog();
    }, 600);
    if (typeof catalogTimer.unref === 'function') catalogTimer.unref();
  }

  function writeCatalog() {
    const entries = [];
    const seen = new Set();
    for (const conv of cfg.conversations) {
      const id = conv.id;
      seen.add(id);
      const st = stats[id] || {};
      const paths = conversationPaths(id);
      entries.push({
        id,
        name: conv.name || id,
        folder: paths.folder,
        path: path.relative(rootDir, paths.dir),
        messageCount: Number(st.count) || 0,
        mediaCount: Number(st.mediaCount) || 0,
        lastTs: Number(st.lastTs) || 0,
        lastSavedAt: Number(st.lastSavedAt) || 0,
      });
    }
    for (const key of Object.keys(stats)) {
      if (seen.has(key)) continue;
      if (!stats[key] || !stats[key].count) continue;
      const paths = conversationPaths(key);
      if (!fs.existsSync(paths.dir)) continue;
      entries.push({
        id: key,
        name: key,
        folder: paths.folder,
        path: path.relative(rootDir, paths.dir),
        messageCount: Number(stats[key].count) || 0,
        mediaCount: Number(stats[key].mediaCount) || 0,
        lastTs: Number(stats[key].lastTs) || 0,
        lastSavedAt: Number(stats[key].lastSavedAt) || 0,
      });
    }
    ensureReadme();
    atomicWrite(catalogPath, JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      generatedAt: nowFn(),
      conversations: entries,
    }, null, 2));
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

  function getSeenSet(conversationId) {
    let set = seenByConversation.get(conversationId);
    if (!set) {
      set = new Set();
      seenByConversation.set(conversationId, set);
    }
    return set;
  }

  function buildBuildOutputs(state) {
    const records = state.records.slice().sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
    const participantsMap = new Map();
    const blocks = [];
    const mediaList = [];
    let curDate = '';
    let curBlock = null;
    let curGroup = null;

    for (const r of records) {
      const senderId = r.senderId || (r.direction === 'out' ? 'me' : '');
      const senderName = r.senderName || (r.direction === 'out' ? 'Bạn' : (senderId || 'Không rõ'));
      const pKey = senderId || `name:${senderName}`;
      let part = participantsMap.get(pKey);
      if (!part) {
        part = { id: senderId, name: senderName, messages: 0, media: 0 };
        participantsMap.set(pKey, part);
      }
      part.messages += 1;

      const item = {
        order: r.seq,
        msgId: r.msgId || '',
        ts: r.ts,
        time: timeLabel(r.ts),
        direction: r.direction,
        senderId: senderId,
        senderName,
        type: r.type || 'text',
        kind: r.kind || 'text',
        text: r.text || '',
      };
      if (r.linkUrl) item.linkUrl = r.linkUrl;
      if (r.quote) item.quote = r.quote;
      if (r.media && r.media.length) {
        item.media = [];
        for (const m of r.media) {
          const entry = {
            file: m.file || '',
            kind: m.kind || 'image',
          };
          if (m.width) entry.width = m.width;
          if (m.height) entry.height = m.height;
          if (m.url && !m.file) entry.url = m.url;
          if (m.status) entry.status = m.status;
          item.media.push(entry);
          part.media += 1;
          mediaList.push({
            file: m.file || '',
            url: m.url || '',
            msgId: r.msgId || '',
            ts: r.ts,
            kind: m.kind || 'image',
            width: m.width || 0,
            height: m.height || 0,
            bytes: m.bytes || 0,
            sha256: m.sha256 || '',
            source: m.source || '',
            status: m.status || (m.file ? 'saved' : 'remote_only'),
            savedAt: m.savedAt || r.savedAt || 0,
          });
        }
      }

      const dk = dateKey(r.ts);
      if (dk !== curDate) {
        curDate = dk;
        curBlock = { date: dk, label: dateLabel(r.ts), groups: [] };
        blocks.push(curBlock);
        curGroup = null;
      }
      const sameSender = curGroup &&
        curGroup.senderId === item.senderId &&
        curGroup.senderName === item.senderName &&
        curGroup.direction === item.direction;
      const withinGap = curGroup && item.ts >= curGroup.endTs && (item.ts - curGroup.endTs) <= GROUP_GAP_MS;
      if (!sameSender || !withinGap) {
        curGroup = {
          senderId: item.senderId,
          senderName: item.senderName,
          direction: item.direction,
          startTs: item.ts,
          endTs: item.ts,
          items: [],
        };
        curBlock.groups.push(curGroup);
      }
      curGroup.items.push(item);
      curGroup.endTs = Math.max(curGroup.endTs, item.ts);
    }

    const participants = Array.from(participantsMap.values()).sort((a, b) => b.messages - a.messages);
    const firstTs = records.length ? records[0].ts : 0;
    const lastTs = records.length ? records[records.length - 1].ts : 0;
    const meta = {
      schemaVersion: SCHEMA_VERSION,
      id: state.id,
      name: state.name,
      folder: state.folder,
      createdAt: state.createdAt || nowFn(),
      updatedAt: nowFn(),
      messageCount: records.length,
      mediaCount: mediaList.filter((m) => m.file).length,
      firstTs,
      lastTs,
      participants,
    };
    const layout = {
      schemaVersion: SCHEMA_VERSION,
      type: 'zalux.conversation.layout',
      generatedAt: nowFn(),
      conversation: {
        id: state.id,
        name: state.name,
        folder: state.folder,
        messageCount: records.length,
        mediaCount: mediaList.filter((m) => m.file).length,
        firstTs,
        lastTs,
      },
      participants,
      blocks,
    };
    const mediaIndex = {
      schemaVersion: SCHEMA_VERSION,
      type: 'zalux.conversation.media-index',
      generatedAt: nowFn(),
      conversationId: state.id,
      items: mediaList,
    };
    const transcript = buildTranscript(meta, blocks);
    return { meta, layout, mediaIndex, transcript };
  }

  function mdQuote(text) {
    const lines = String(text || '').split('\n');
    return lines.map((line) => `> ${line}`).join('\n');
  }

  function buildTranscript(meta, blocks) {
    const lines = [];
    lines.push(`# ${meta.name}`);
    lines.push('');
    lines.push(`- ID hội thoại: \`${meta.id}\``);
    lines.push(`- Tin nhắn: ${meta.messageCount} • Media đã lưu: ${meta.mediaCount}`);
    if (meta.participants && meta.participants.length) {
      const names = meta.participants
        .map((p) => `${p.name}${p.messages ? ` (${p.messages})` : ''}`)
        .join(', ');
      lines.push(`- Người tham gia: ${names}`);
    }
    if (meta.firstTs) lines.push(`- Thời gian: ${dateTimeLabel(meta.firstTs)} → ${dateTimeLabel(meta.lastTs)}`);
    lines.push(`- Xuất lúc: ${dateTimeLabel(meta.updatedAt)}`);
    lines.push('');

    for (const block of blocks) {
      lines.push(`## ${block.label}`);
      lines.push('');
      for (const group of block.groups) {
        for (let i = 0; i < group.items.length; i++) {
          const item = group.items[i];
          const dirLabel = item.direction === 'out' ? 'out' : (item.direction === 'in' ? 'in' : '?');
          const sender = item.senderName || (item.direction === 'out' ? 'Bạn' : item.senderId || 'Không rõ');
          const headingTime = i === 0 || item.time !== group.items[i - 1].time ? `${item.time} — ` : '';
          lines.push(`**${headingTime}${sender}** (${dirLabel})${item.msgId ? ` · \`${item.msgId}\`` : ''}`);
          lines.push('');
          if (item.text) {
            lines.push(mdQuote(item.text));
            lines.push('');
          }
          if (item.linkUrl) {
            lines.push(`Liên kết: ${item.linkUrl}`);
            lines.push('');
          }
          if (Array.isArray(item.media) && item.media.length) {
            for (let j = 0; j < item.media.length; j++) {
              const m = item.media[j];
              const label = m.kind === 'video_thumb' ? 'Video (ảnh đại diện)' : (m.kind === 'link_thumb' ? 'Ảnh liên kết' : 'Hình ảnh');
              if (m.file) {
                lines.push(`![${label}](${m.file})`);
              } else if (m.url) {
                lines.push(`- ${label}: ${m.url}`);
              }
              lines.push('');
            }
          }
          if (item.quote && (item.quote.text || item.quote.senderName)) {
            const who = item.quote.senderName ? `${item.quote.senderName}: ` : '';
            const qtext = String(item.quote.text || '').replace(/\s+/g, ' ').slice(0, 500);
            lines.push(`↪ Trả lời ${who}“${qtext}”`);
            lines.push('');
          }
          if (!item.text && !item.linkUrl && !(item.media && item.media.length) && !item.quote) {
            lines.push(`_Tin loại ${item.kind || item.type || 'unknown'}_`);
            lines.push('');
          }
        }
      }
    }
    return `${lines.join('\n').trim()}\n`;
  }

  function gcUnreferencedMedia(state) {
    const referenced = new Set();
    for (const record of state.records) {
      if (!Array.isArray(record.media)) continue;
      for (const m of record.media) {
        if (m && m.file) referenced.add(path.basename(m.file));
      }
    }
    let names = [];
    try { names = fs.readdirSync(state.paths.mediaDir); } catch (_) { return; }
    const now = Date.now();
    for (const name of names) {
      if (name === 'index.json' || referenced.has(name)) continue;
      const full = path.join(state.paths.mediaDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        // Chỉ dọn file cũ hơn 5 giây để không đụng file vừa ghi xong đang chờ dựng layout.
        if (now - st.mtimeMs < 5000) continue;
        fs.unlinkSync(full);
      } catch (_) {}
    }
  }

  function writeStateBuild(state) {
    const outputs = buildBuildOutputs(state);
    const paths = state.paths;
    fs.mkdirSync(paths.mediaDir, { recursive: true, mode: 0o700 });
    atomicWrite(paths.layoutPath, JSON.stringify(outputs.layout, null, 2));
    atomicWrite(paths.transcriptPath, outputs.transcript);
    atomicWrite(paths.metaPath, JSON.stringify(outputs.meta, null, 2));
    atomicWrite(paths.mediaIndexPath, JSON.stringify(outputs.mediaIndex, null, 2));
    gcUnreferencedMedia(state);
    state.lastMeta = outputs.meta;
    state.dirtyBuild = false;
    scheduleCatalogSave();
    return outputs;
  }

  function scheduleBuild(state) {
    state.dirtyBuild = true;
    if (state.buildTimer) return;
    state.buildTimer = setTimeout(() => {
      state.buildTimer = null;
      if (!state.dirtyBuild) return;
      try { writeStateBuild(state); } catch (_) {}
    }, 350);
    if (typeof state.buildTimer.unref === 'function') state.buildTimer.unref();
  }

  function flushStateBuild(state) {
    if (!state) return;
    if (state.buildTimer) {
      clearTimeout(state.buildTimer);
      state.buildTimer = null;
    }
    if (state.dirtyBuild) {
      try { writeStateBuild(state); } catch (_) {}
    }
  }

  function flushAll() {
    if (knownDirty) flushKnown();
    for (const state of states.values()) flushStateBuild(state);
    if (catalogTimer) {
      clearTimeout(catalogTimer);
      catalogTimer = null;
      writeCatalog();
    }
  }

  function readMetaCreatedAt(paths) {
    const meta = readJsonFile(paths.metaPath, null);
    return meta && Number(meta.createdAt) > 0 ? Number(meta.createdAt) : 0;
  }

  function rewriteMessagesFile(state) {
    const records = state.records.slice().sort((a, b) => a.seq - b.seq);
    const text = records.map((r) => JSON.stringify(r)).join('\n');
    atomicWrite(state.paths.messagesPath, text ? `${text}\n` : '');
  }

  function migrateLegacy(state) {
    const legacyPath = legacyMessageFilePath(state.id);
    if (!fs.existsSync(legacyPath)) return false;
    const rawRecords = readJsonlRecords(legacyPath);
    if (!rawRecords.length) return false;
    let changed = false;
    for (const raw of rawRecords) {
      const normalized = normalizeStoredRecord({
        ...raw,
        conversationId: raw.conversationId || state.id,
        conversationName: raw.conversationName || state.name,
      }, state.nextSeq);
      if (!normalized) continue;
      if (state.byId.has(normalized.msgId) && normalized.msgId) continue;
      normalized.seq = state.nextSeq++;
      state.records.push(normalized);
      if (normalized.msgId) state.byId.set(normalized.msgId, normalized);
      addRecordToSeen(state, normalized);
      changed = true;
    }
    if (!changed) return false;
    rewriteMessagesFile(state);
    try { fs.renameSync(legacyPath, `${legacyPath}.migrated`); } catch (_) {}
    state.dirtyBuild = true;
    return true;
  }

  function addRecordToSeen(state, record) {
    const seen = getSeenSet(state.id);
    seen.add(dedupeKeyFor(record));
    if (record.msgId) state.byId.set(record.msgId, record);
    while (seen.size > MAX_SEEN_KEYS) {
      seen.delete(seen.values().next().value);
    }
  }

  function getState(conversationId, name) {
    let state = states.get(conversationId);
    if (state) {
      if (name) state.name = name;
      return state;
    }
    const paths = conversationPaths(conversationId);
    const records = [];
    const rawRecords = readJsonlRecords(paths.messagesPath);
    let nextSeq = 1;
    for (const raw of rawRecords) {
      const normalized = normalizeStoredRecord(raw, nextSeq);
      if (!normalized) continue;
      if (nextSeq === 1 && normalized.seq > 0) nextSeq = normalized.seq;
      normalized.seq = nextSeq++;
      records.push(normalized);
    }
    state = {
      id: conversationId,
      name: name || cleanString((records[0] && records[0].conversationName), 160) || conversationId,
      folder: paths.folder,
      paths,
      records,
      byId: new Map(),
      nextSeq,
      createdAt: readMetaCreatedAt(paths) || nowFn(),
      dirtyBuild: false,
      buildTimer: null,
      lastMeta: null,
    };
    for (const record of records) {
      if (record.msgId) state.byId.set(record.msgId, record);
      const seen = getSeenSet(conversationId);
      seen.add(dedupeKeyFor(record));
    }
    states.set(conversationId, state);
    if (!records.length) {
      if (migrateLegacy(state)) {
        state.name = name || cleanString((records[0] && records[0].conversationName), 160) || conversationId;
      }
    }
    if (state.records.length && updateStatsMediaCount(state)) {
      saveStats();
    }
    if (state.dirtyBuild) {
      writeStateBuild(state);
    }
    return state;
  }

  function ensureConversationFolder(conversationId, name) {
    const state = getState(conversationId, name);
    state.name = cleanString(name, 160) || state.name || conversationId;
    if (!state.records.length) {
      const paths = state.paths;
      fs.mkdirSync(paths.mediaDir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(paths.messagesPath)) {
        try { fs.writeFileSync(paths.messagesPath, '', { mode: 0o600 }); } catch (_) {}
      }
      if (!fs.existsSync(paths.metaPath)) {
        atomicWrite(paths.metaPath, JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          id: state.id,
          name: state.name,
          folder: state.folder,
          createdAt: state.createdAt,
          updatedAt: nowFn(),
          messageCount: 0,
          mediaCount: 0,
          firstTs: 0,
          lastTs: 0,
          participants: [],
        }, null, 2));
      }
    } else if (!fs.existsSync(state.paths.metaPath)) {
      scheduleBuild(state);
    }
    scheduleCatalogSave();
    return state;
  }

  function resolveLocalMediaPath(item) {
    if (!item || typeof item !== 'object') return '';
    let rawPath = '';
    if (typeof item.path === 'string' && item.path) rawPath = item.path;
    else if (typeof item.src === 'string' && item.src.startsWith('file://')) {
      try { rawPath = decodeURIComponent(new URL(item.src).pathname); } catch (_) {}
    }
    if (!rawPath) return '';
    let resolved;
    try { resolved = path.resolve(rawPath); } catch (_) { return ''; }
    const rel = path.relative(userDataDir, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
    return resolved;
  }

  function trustedRemoteUrl(raw) {
    const str = cleanString(raw, 2048);
    if (!/^https:\/\//i.test(str)) return '';
    try {
      const u = new URL(str);
      if (!TRUSTED_MEDIA_HOST.test(u.hostname)) return '';
      return u.toString();
    } catch (_) {
      return '';
    }
  }

  function nextMediaFileName(state, record, idx, ext) {
    const base = sanitizeToken(record.msgId || `${record.ts}_${record.seq}`, 48);
    const seqPart = String(record.seq || 0).padStart(4, '0');
    let name = `${seqPart}-${base}-${idx + 1}.${ext}`;
    if (name.length > 110) name = `${seqPart}-${hash32(base).slice(0, 12)}-${idx + 1}.${ext}`;
    return name;
  }

  function saveLocalMedia(state, record, item, idx) {
    const srcPath = resolveLocalMediaPath(item);
    if (!srcPath) return null;
    let stat;
    try { stat = fs.statSync(srcPath); } catch (_) { return null; }
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MEDIA_BYTES) return null;
    let buf;
    try { buf = fs.readFileSync(srcPath); } catch (_) { return null; }
    const sha = sha256Buffer(buf);
    if (Array.isArray(record.media) && record.media.some((m) => m && m.sha256 === sha)) return null;
    const ext = sniffMediaExt(buf.slice(0, 16), path.extname(srcPath).slice(1));
    const fileName = nextMediaFileName(state, record, idx, ext);
    const paths = state.paths;
    try {
      fs.mkdirSync(paths.mediaDir, { recursive: true, mode: 0o700 });
      const dest = path.join(paths.mediaDir, fileName);
      if (!fs.existsSync(dest) || fs.statSync(dest).size !== buf.length) {
        fs.writeFileSync(dest, buf, { mode: 0o600 });
      }
      try { fs.chmodSync(dest, 0o600); } catch (_) {}
      return {
        file: `media/${fileName}`,
        kind: normalizeMediaKind(item.kind),
        width: Math.max(0, Math.floor(Number(item.width) || 0)),
        height: Math.max(0, Math.floor(Number(item.height) || 0)),
        bytes: buf.length,
        sha256: sha,
        source: 'zalo-cache',
        status: 'saved',
        url: '',
        savedAt: nowFn(),
      };
    } catch (_) {
      return null;
    }
  }

  function downloadRemote(url, redirectsLeft) {
    return new Promise((resolve, reject) => {
      if (redirectsLeft < 0) return reject(new Error('too many redirects'));
      let parsed;
      try { parsed = new URL(url); } catch (err) { return reject(err); }
      const client = parsed.protocol === 'http:' ? http : https;
      const req = client.get(parsed, {
        timeout: 20000,
        headers: { 'User-Agent': 'Mozilla/5.0 Zalux' },
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, parsed).toString();
          if (!trustedRemoteUrl(next)) return reject(new Error('untrusted redirect'));
          return downloadRemote(next, redirectsLeft - 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_REMOTE_BYTES) {
            req.destroy();
            reject(new Error('file too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ buffer: Buffer.concat(chunks), contentType: res.headers['content-type'] || '' }));
        res.on('error', reject);
      });
      req.on('timeout', () => { req.destroy(new Error('timeout')); });
      req.on('error', reject);
    });
  }

  function saveRemoteMedia(state, record, item, idx, buffer) {
    const paths = state.paths;
    const extFallback = (() => {
      const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(String(item.url || ''));
      return m ? m[1] : 'jpg';
    })();
    const ext = sniffMediaExt(buffer.slice(0, 16), extFallback);
    const fileName = nextMediaFileName(state, record, idx, ext);
    fs.mkdirSync(paths.mediaDir, { recursive: true, mode: 0o700 });
    const dest = path.join(paths.mediaDir, fileName);
    fs.writeFileSync(dest, buffer, { mode: 0o600 });
    try { fs.chmodSync(dest, 0o600); } catch (_) {}
    return {
      file: `media/${fileName}`,
      kind: normalizeMediaKind(item.kind),
      width: Math.max(0, Math.floor(Number(item.width) || 0)),
      height: Math.max(0, Math.floor(Number(item.height) || 0)),
      bytes: buffer.length,
      sha256: sha256Buffer(buffer),
      source: 'url',
      status: 'saved',
      url: '',
      savedAt: nowFn(),
    };
  }

  function isJxlUrl(url) {
    return /\.jxl(?:$|[?#])/i.test(String(url || '')) || /\/jxl\//i.test(String(url || ''));
  }

  function queueRemoteDownload(state, record, item, fileIdx) {
    const url = trustedRemoteUrl(item.url || item.src);
    if (!url) return false;
    const mediaUrl = url;
    const kind = normalizeMediaKind(item.kind);
    const existingList = Array.isArray(record.media) ? record.media : [];
    if (existingList.some((m) => m && m.url === mediaUrl)) return false;
    // Đã có ảnh cục bộ cho tin này rồi thì không thêm tham chiếu URL thay thế nữa.
    if (existingList.some((m) => m && m.file && m.kind === kind)) return false;
    // Mark the reference synchronously so layout/transcript still records the image URL.
    const entry = {
      file: '',
      kind,
      width: Math.max(0, Math.floor(Number(item.width) || 0)),
      height: Math.max(0, Math.floor(Number(item.height) || 0)),
      bytes: 0,
      sha256: '',
      source: 'url',
      status: 'remote_only',
      url: mediaUrl,
      savedAt: nowFn(),
    };
    record.media = record.media || [];
    record.media.push(entry);

    // Ảnh Zalo CDN là JPEG XL (.jxl) — Pillow/agent không đọc được; chỉ lưu tham chiếu URL,
    // khi ảnh hiện trong cửa sổ chat sẽ có bản JPEG đã decode trong cache và thay thế ở đây.
    if (isJxlUrl(mediaUrl)) return true;

    downloadRemote(mediaUrl, 3).then(({ buffer }) => {
      if (!buffer || !buffer.length || entry.status !== 'remote_only') return;
      const saved = saveRemoteMedia(state, record, { ...item, kind, url: mediaUrl }, fileIdx, buffer);
      Object.assign(entry, saved);
      rewriteMessagesFile(state);
      scheduleBuild(state);
    }).catch(() => {});
    return true;
  }

  function mergeMediaEntries(state, existing, incoming) {
    const list = (Array.isArray(existing) ? existing : []).slice();
    const keys = new Set();
    for (const item of list) {
      if (item.sha256) keys.add(`sha:${item.sha256}`);
      if (item.file) keys.add(`file:${item.file}`);
      if (item.url) keys.add(`url:${item.url}`);
    }
    let changed = false;
    const oldFilesToRemove = [];
    const removeOldFile = (relFile, ignoreRecord) => {
      if (!relFile || !state || !state.paths) return;
      const dest = path.resolve(state.paths.dir, relFile);
      const rel = path.relative(state.paths.mediaDir, dest);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
      let stillUsed = false;
      for (const rec of state.records) {
        if (rec === ignoreRecord || !Array.isArray(rec.media)) continue;
        if (rec.media.some((m) => m && m.file === relFile)) { stillUsed = true; break; }
      }
      if (!stillUsed) oldFilesToRemove.push(dest);
    };
    for (const item of incoming) {
      const keysToCheck = [];
      if (item.sha256) keysToCheck.push(`sha:${item.sha256}`);
      if (item.file) keysToCheck.push(`file:${item.file}`);
      if (item.url) keysToCheck.push(`url:${item.url}`);
      if (keysToCheck.some((k) => keys.has(k))) continue;
      // Bản cục bộ (JPEG đã decode) thay chỗ tham chiếu remote_only hoặc bản .jxl tải từ URL.
      const placeholderIdx = list.findIndex((x) => x && item.file && x.kind === item.kind && (
        (x.status === 'remote_only' && !x.file) ||
        (x.source === 'url' && x.file && /\.jxl$/i.test(x.file))
      ));
      if (placeholderIdx >= 0) {
        const oldFile = list[placeholderIdx].file;
        list[placeholderIdx] = item;
        if (oldFile && oldFile !== item.file) removeOldFile(oldFile, existing);
        keysToCheck.forEach((k) => keys.add(k));
        changed = true;
        continue;
      }
      list.push(item);
      keysToCheck.forEach((k) => keys.add(k));
      changed = true;
    }
    if (!changed) return false;
    existing.length = 0;
    for (const item of list) existing.push(item);
    for (const dest of oldFilesToRemove) {
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (_) {}
    }
    return true;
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
    const kind = normalizeKind(rawMessage.kind, type);
    const rawSource = rawMessage.raw !== undefined ? rawMessage.raw : rawMessage.payload;
    if (!text && !rawType && rawSource === undefined && !Array.isArray(rawMessage.media)) {
      return { saved: false, reason: 'empty' };
    }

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

    const state = getState(conversationId, selected.name || cleanString(rawMessage.conversationName, 160));
    if (selected.name && state.name !== selected.name) state.name = selected.name;

    const quote = normalizeQuote(rawMessage.quote);
    const linkUrl = cleanString(rawMessage.linkUrl || rawMessage.link, 2048);
    const mediaInput = Array.isArray(rawMessage.media) ? rawMessage.media.slice(0, MAX_MEDIA_PER_MESSAGE) : [];

    const dedupeKey = dedupeKeyFor({ ...rawMessage, ts, senderId, direction, text, msgId: providedId });
    const existing = providedId ? state.byId.get(providedId) : null;
    if (existing) {
      let changed = false;
      if (!existing.quote && quote) { existing.quote = quote; changed = true; }
      if (!existing.linkUrl && linkUrl) { existing.linkUrl = linkUrl; changed = true; }
      if (mediaInput.length) {
        const existingList = Array.isArray(existing.media) ? existing.media : [];
        const baseCount = existingList.length;
        const newMedia = [];
        const placeholderIdxFor = (kind) => existingList.findIndex((x) => x && x.kind === normalizeMediaKind(kind) && (
          (x.status === 'remote_only' && !x.file) ||
          (x.source === 'url' && x.file && /\.jxl$/i.test(x.file))
        ));
        mediaInput.forEach((item, idx) => {
          if (!item || typeof item !== 'object') return;
          const slot = placeholderIdxFor(item.kind);
          const fileIdx = slot >= 0 ? slot : baseCount + newMedia.length;
          const saved = saveLocalMedia(state, existing, item, fileIdx);
          if (saved) newMedia.push(saved);
          else if (item.url || (item.src && /^https?:\/\//i.test(item.src))) {
            if (queueRemoteDownload(state, existing, { ...item, url: item.url || item.src }, fileIdx)) changed = true;
          }
        });
        if (newMedia.length && mergeMediaEntries(state, existing.media || (existing.media = []), newMedia)) changed = true;
      }
      if (changed) {
        rewriteMessagesFile(state);
        scheduleBuild(state);
        updateStatsMediaCount(state);
        saveStats();
      }
      return { saved: false, reason: 'duplicate', updated: changed };
    }

    const seen = getSeenSet(conversationId);
    if (!providedId && seen.has(dedupeKey)) return { saved: false, reason: 'duplicate' };

    const msgId = providedId || hash32(`${conversationId}|${ts}|${senderId}|${direction}|${text}`);
    const record = {
      seq: state.nextSeq++,
      savedAt: nowFn(),
      conversationId,
      conversationName: state.name || conversationId,
      msgId,
      ts,
      direction,
      senderId,
      senderName,
      type: type || 'unknown',
      kind,
      text,
      media: [],
    };
    if (quote) record.quote = quote;
    if (linkUrl) record.linkUrl = linkUrl;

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

    mediaInput.forEach((item, idx) => {
      if (!item || typeof item !== 'object') return;
      const saved = saveLocalMedia(state, record, item, idx);
      if (saved) record.media.push(saved);
      else if (item.url || (item.src && /^https?:\/\//i.test(item.src))) {
        queueRemoteDownload(state, record, { ...item, url: item.url || item.src }, idx);
      }
    });

    state.records.push(record);
    addRecordToSeen(state, record);
    fs.mkdirSync(state.paths.dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(state.paths.mediaDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(state.paths.messagesPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(state.paths.messagesPath, 0o600); } catch (_) {}

    const currentStats = stats[conversationId] || { count: 0, mediaCount: 0, lastTs: 0, lastSavedAt: 0 };
    currentStats.count += 1;
    const savedMediaCount = record.media.filter((m) => m.file).length;
    currentStats.mediaCount = (Number(currentStats.mediaCount) || 0) + savedMediaCount;
    currentStats.lastTs = Math.max(currentStats.lastTs || 0, ts);
    currentStats.lastSavedAt = record.savedAt;
    stats[conversationId] = currentStats;
    saveStats();
    scheduleBuild(state);
    scheduleCatalogSave();

    return { saved: true, msgId, conversationId, media: savedMediaCount };
  }

  function normalizeQuote(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const keys = Object.keys(raw);
    if (!keys.length) return null;
    let text = raw.text !== undefined ? raw.text
      : (raw.content !== undefined ? raw.content
        : (raw.msg !== undefined ? raw.msg
          : (raw.message !== undefined ? raw.message : '')));
    if (text && typeof text === 'object') {
      text = text.title || text.text || text.content || text.msg || '';
    }
    if (typeof text !== 'string') text = '';
    text = cleanString(text, 4000);
    const senderName = cleanString(raw.senderName || raw.ownerName || raw.dName || raw.fromName || raw.displayName, 160);
    const msgId = cleanString(raw.msgId || raw.globalMsgId || raw.cliMsgId || raw.messageId, 128);
    if (!text && !senderName && !msgId) return null;
    return { msgId, senderName, text };
  }

  function updateStatsMediaCount(state) {
    let mediaCount = 0;
    for (const record of state.records) {
      if (Array.isArray(record.media)) {
        mediaCount += record.media.filter((m) => m.file).length;
      }
    }
    let lastTs = 0;
    let lastSavedAt = 0;
    for (const record of state.records) {
      lastTs = Math.max(lastTs, record.ts || 0);
      lastSavedAt = Math.max(lastSavedAt, record.savedAt || 0);
    }
    const prev = stats[state.id];
    const next = {
      count: state.records.length,
      mediaCount,
      lastTs,
      lastSavedAt,
    };
    if (prev && prev.count === next.count && prev.mediaCount === next.mediaCount &&
      prev.lastTs === next.lastTs && prev.lastSavedAt === next.lastSavedAt) {
      return false;
    }
    stats[state.id] = next;
    return true;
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
      try {
        ensureConversationFolder(id, name || (cfg.conversations[idx >= 0 ? idx : cfg.conversations.length - 1].name));
      } catch (_) {}
    } else if (idx >= 0) {
      cfg.conversations.splice(idx, 1);
      saveConfig();
      scheduleCatalogSave();
    }
    return getSnapshot();
  }

  function flushFor(conversationId) {
    const state = states.get(conversationId);
    if (state) flushStateBuild(state);
    if (catalogTimer) {
      clearTimeout(catalogTimer);
      catalogTimer = null;
    }
  }

  function getSnapshot() {
    flushAll();

    const savedIds = new Map(cfg.conversations.map((item) => [item.id, item]));
    const conversations = cfg.conversations.map((item) => {
      const st = stats[item.id] || {};
      const paths = conversationPaths(item.id);
      return {
        id: item.id,
        name: item.name || item.id,
        addedAt: item.addedAt || 0,
        count: Number(st.count) || 0,
        mediaCount: Number(st.mediaCount) || 0,
        lastTs: Number(st.lastTs) || 0,
        lastSavedAt: Number(st.lastSavedAt) || 0,
        folder: paths.folder,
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
        mediaCount: Number((stats[item.id] || {}).mediaCount) || 0,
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
        mediaCount: Number(st.mediaCount) || 0,
      });
    }

    const known = Array.from(merged.values()).sort((a, b) => {
      if (a.saved !== b.saved) return a.saved ? -1 : 1;
      return (b.lastSeen || 0) - (a.lastSeen || 0);
    });

    let totalMessages = 0;
    let totalMedia = 0;
    for (const key of Object.keys(stats)) {
      totalMessages += Number(stats[key].count) || 0;
      totalMedia += Number(stats[key].mediaCount) || 0;
    }

    return {
      enabled: cfg.enabled,
      conversations,
      known,
      totalMessages,
      totalMedia,
      totalSavedConversations: cfg.conversations.length,
      storageDir: conversationsDir,
    };
  }

  return {
    detect,
    setEnabled,
    setConversation,
    ingest,
    getSnapshot,
    ensureConversationFolder,
    flush: flushAll,
    flushFor,
    _paths: {
      configPath,
      knownPath,
      rootDir,
      conversationsDir,
      legacyMessagesDir,
      statsPath,
      catalogPath,
      conversationFolderName,
      conversationPaths,
      legacyMessageFilePath,
    },
  };
}

module.exports = {
  createAgentStore,
  normalizeConversationId,
  extractConversationId,
  normalizeDirection,
  normalizeTimestamp,
};
