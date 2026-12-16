'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const NOTE_STATUSES = Object.freeze(['todo', 'doing', 'done']);
const MAX_BATCH = 500;

let cachedAddon = null;

function sqliteCandidates(nativePath) {
  const appRoot = path.resolve(__dirname, '..', '..');
  const list = [
    nativePath,
    process.env.ZALUX_SQLITE_ADDON,
    path.join(__dirname, '..', '..', 'nativelibs', 'node_sqlite3.node'),
    path.join(appRoot, 'native', 'nativelibs', 'sqlite3', 'binding', 'napi-v6-linux-x64', 'node_sqlite3.node'),
  ].filter(Boolean);
  return list;
}

function loadSqliteAddon(nativePath) {
  if (cachedAddon) return cachedAddon;
  const errors = [];
  for (const candidate of sqliteCandidates(nativePath)) {
    if (!fs.existsSync(candidate)) continue;
    try {
      cachedAddon = require(candidate);
      return cachedAddon;
    } catch (err) {
      errors.push(`${candidate}: ${err && err.message ? err.message : err}`);
    }
  }
  throw new Error(`Không tải được node_sqlite3${errors.length ? ` (${errors.join('; ')})` : ''}`);
}

function nowMs() {
  return Date.now();
}

function cleanText(value, max) {
  if (value == null) return '';
  let s = String(value);
  s = s.replace(/\u0000/g, '').trim();
  if (typeof max === 'number' && s.length > max) s = s.slice(0, max);
  return s;
}

function cleanId(value, max) {
  if (value == null) return '';
  return cleanText(value, max || 160).replace(/\s+/g, ' ');
}

function normalizeTimestamp(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    value = Number(value.trim());
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeStatus(value, fallback) {
  const s = cleanText(value, 16).toLowerCase();
  if (!s) return fallback === undefined ? 'todo' : fallback;
  if (!NOTE_STATUSES.includes(s)) throw new Error('Trạng thái ghi chú không hợp lệ');
  return s;
}

function parseTagsInput(value) {
  let raw = value;
  if (typeof value === 'string') {
    raw = value.split(/[,\n;]+/);
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const tag = cleanText(item, 40);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 30) break;
  }
  return out;
}

function parseTagsJson(text) {
  try {
    const arr = JSON.parse(text || '[]');
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  } catch (_) {
    return [];
  }
}

function firstString(obj, keys, max) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return cleanText(v, max || 500);
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function firstValue(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  return undefined;
}

function hashString(parts) {
  return crypto.createHash('sha1').update(parts.join('\u001f')).digest('hex').slice(0, 32);
}

function normalizeSearchText(value) {
  return String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMessageEvent(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const convId = cleanId(firstString(raw, [
    'convId', 'conversationId', 'threadId', 'chatId', 'groupId', 'group_id', 'cid', 'zcid', 'peerId',
  ]) || defaults.convId, 160);
  const senderId = cleanId(firstString(raw, [
    'senderId', 'sender_id', 'fromId', 'from_id', 'uidFrom', 'userId', 'user_id', 'authorId', 'author_id',
  ]) || defaults.senderId, 160);

  let text = firstString(raw, [
    'text', 'content', 'message', 'msg', 'body', 'messageContent', 'msgContent',
  ], 20000);
  let kind = cleanText(raw.kind || raw.type || raw.msgType || defaults.kind || '', 40).toLowerCase();
  if (!kind) kind = 'text';

  const msgId = cleanId(firstString(raw, [
    'msgId', 'msg_id', 'messageId', 'message_id', 'globalId', 'global_id', 'clientId', 'client_id', 'id',
  ]), 160);

  const ts = normalizeTimestamp(firstValue(raw, [
    'ts', 'timestamp', 'createTime', 'createdAt', 'time', 'sendTime', 'sentAt', 'msgTime', 'ctime',
  ])) || defaults.ts || nowMs();

  let direction = cleanText(raw.direction || defaults.direction || '', 16).toLowerCase();
  if (!direction) {
    const flag = firstValue(raw, ['isMe', 'isSelf', 'fromMe', 'isSent', 'is_outgoing']);
    if (flag === true || flag === 1 || flag === '1') direction = 'out';
    if (flag === false || flag === 0 || flag === '0') direction = 'in';
  }
  if (direction === 'outgoing' || direction === 'self') direction = 'out';
  if (direction === 'incoming' || direction === 'other') direction = 'in';

  const hasAttachment = Boolean(
    firstValue(raw, ['attachment', 'attachments', 'file', 'files', 'media', 'thumb', 'localPath'])
  );
  if (!convId) return null;
  if (!text && !hasAttachment && !msgId) return null;
  if (!text && hasAttachment && kind === 'text') kind = 'attachment';
  if (text.length > 20000) text = text.slice(0, 20000);

  const senderName = cleanText(firstString(raw, [
    'senderName', 'sender_name', 'fromName', 'from_name', 'displayName', 'display_name', 'dname',
  ]) || defaults.senderName, 200);
  const convTitle = cleanText(firstString(raw, [
    'convTitle', 'conversationTitle', 'convName', 'groupName', 'chatTitle', 'title',
  ]) || defaults.convTitle, 200);

  const source = cleanText(raw.source || defaults.source || '', 40);
  const explicitEventId = cleanId(raw.eventId, 200);
  const fallbackKey = hashString([convId, String(ts), senderId, text.slice(0, 500)]);
  const eventId = explicitEventId || (msgId ? `${convId}:${msgId}` : `${convId}:h:${fallbackKey}`);

  let rawJson = '';
  if (raw.raw && typeof raw.raw === 'object') {
    try {
      rawJson = JSON.stringify(raw.raw).slice(0, 4000);
    } catch (_) {
      rawJson = '';
    }
  }

  return {
    eventId,
    convId,
    senderId,
    senderName,
    direction,
    kind,
    text,
    ts,
    source,
    convTitle,
    rawJson,
    hasAttachment,
    textNorm: normalizeSearchText(text),
  };
}

function buildFtsQuery(query) {
  const tokens = normalizeSearchText(cleanText(query, 200))
    .split(/\s+/)
    .map((t) => t.replace(/["*^(){}[\]:]/g, ''))
    .filter(Boolean)
    .slice(0, 12);
  if (!tokens.length) return '';
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&').toLowerCase();
}

function mapMessageRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    eventId: row.event_id,
    convId: row.conv_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    direction: row.direction,
    kind: row.kind,
    text: row.text,
    ts: row.ts,
    source: row.source,
    createdAt: row.created_at,
  };
}

function mapNoteRow(row) {
  if (!row) return null;
  const note = {
    id: row.id,
    convId: row.conv_id,
    content: row.content,
    status: row.status,
    dueAt: row.due_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at || null,
  };
  if (row.conv_name !== undefined) note.convName = row.conv_name || row.conv_id;
  return note;
}

function mapContactRow(row) {
  if (!row) return null;
  return {
    convId: row.conv_id,
    name: row.name || row.conv_id,
    displayName: row.display_name || '',
    alias: row.alias || '',
    phone: row.phone || '',
    tags: typeof row.tags === 'string' ? parseTagsJson(row.tags) : (row.tags || []),
    conversationTitle: row.conversation_title || '',
    lastMessageAt: row.last_message_at || null,
    noteCount: Number(row.note_count || 0),
    openNoteCount: Number(row.open_note_count || 0),
    hasContact: Boolean(row.has_contact),
  };
}

class AgentStore {
  constructor(options = {}) {
    this.dbPath = options.dbPath || ':memory:';
    this.nativePath = options.nativePath || '';
    this._addon = options.addon || null;
    this._db = null;
    this._queue = Promise.resolve();
    this._closed = false;
  }

  _enqueue(fn) {
    const task = this._queue.then(fn, fn);
    this._queue = task.then(() => undefined, () => undefined);
    return task;
  }

  _assertOpen() {
    if (this._closed) throw new Error('Agent store đã đóng');
    if (!this._db) throw new Error('Agent store chưa được mở');
  }

  _exec(sql) {
    return new Promise((resolve, reject) => {
      this._db.exec(sql, (err) => (err ? reject(err) : resolve()));
    });
  }

  _run(sql, params = []) {
    return new Promise((resolve, reject) => {
      const stmt = new this._addon.Statement(this._db, sql);
      try {
        stmt.run(params, function onRun(err) {
          try { stmt.finalize(); } catch (_) {}
          if (err) return reject(err);
          resolve({ changes: this && this.changes ? this.changes : 0, lastID: this && this.lastID ? this.lastID : 0 });
        });
      } catch (err) {
        try { stmt.finalize(); } catch (_) {}
        reject(err);
      }
    });
  }

  _all(sql, params = []) {
    return new Promise((resolve, reject) => {
      const stmt = new this._addon.Statement(this._db, sql);
      try {
        stmt.all(params, (err, rows) => {
          try { stmt.finalize(); } catch (_) {}
          if (err) return reject(err);
          resolve(Array.isArray(rows) ? rows : []);
        });
      } catch (err) {
        try { stmt.finalize(); } catch (_) {}
        reject(err);
      }
    });
  }

  _get(sql, params = []) {
    return new Promise((resolve, reject) => {
      const stmt = new this._addon.Statement(this._db, sql);
      try {
        stmt.get(params, (err, row) => {
          try { stmt.finalize(); } catch (_) {}
          if (err) return reject(err);
          resolve(row || null);
        });
      } catch (err) {
        try { stmt.finalize(); } catch (_) {}
        reject(err);
      }
    });
  }

  _tx(fn) {
    return (async () => {
      await this._exec('BEGIN IMMEDIATE');
      try {
        const result = await fn();
        await this._exec('COMMIT');
        return result;
      } catch (err) {
        try { await this._exec('ROLLBACK'); } catch (_) {}
        throw err;
      }
    })();
  }

  async open() {
    return this._enqueue(async () => {
      if (this._db) return this;
      if (this._closed) throw new Error('Agent store đã đóng');
      if (this.dbPath !== ':memory:') {
        try {
          fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
        } catch (_) {}
      }
      if (!this._addon) this._addon = loadSqliteAddon(this.nativePath);
      const db = new this._addon.Database(this.dbPath);
      this._db = db;
      try {
        if (typeof db.serialize === 'function') db.serialize();
        if (typeof db.configure === 'function') db.configure('busyTimeout', 4000);
      } catch (_) {}
      try {
        if (this.dbPath !== ':memory:') {
          try { await this._exec('PRAGMA journal_mode = WAL'); } catch (_) {}
        }
        try { await this._exec('PRAGMA foreign_keys = ON'); } catch (_) {}
        await this._initSchema();
      } catch (err) {
        this._db = null;
        try { db.close(); } catch (_) {}
        throw err;
      }
      if (this.dbPath !== ':memory:') {
        try { fs.chmodSync(this.dbPath, 0o600); } catch (_) {}
      }
      return this;
    });
  }

  async _initSchema() {
    await this._exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        conv_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        last_message_at INTEGER,
        unread_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        conv_id TEXT NOT NULL,
        sender_id TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL DEFAULT '',
        direction TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'text',
        text TEXT NOT NULL DEFAULT '',
        text_norm TEXT NOT NULL DEFAULT '',
        ts INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        raw_json TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conv_ts ON messages(conv_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize = 'unicode61');
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text_norm);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE rowid = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        DELETE FROM messages_fts WHERE rowid = old.id;
        INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text_norm);
      END;
      CREATE TABLE IF NOT EXISTS contacts (
        conv_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL DEFAULT '',
        alias TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conv_id TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'todo',
        due_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_notes_conv ON notes(conv_id, deleted_at, updated_at DESC);
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL DEFAULT 'manual',
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cursors (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  async close() {
    return this._enqueue(async () => {
      if (this._db) {
        const db = this._db;
        this._db = null;
        await new Promise((resolve) => {
          try {
            db.close(() => resolve());
          } catch (_) {
            resolve();
          }
        });
      }
      this._closed = true;
    });
  }

  // ---------------------------------------------------------------- Contacts

  async listContacts(options = {}) {
    const query = cleanText(options.query, 120);
    const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500);
    return this._enqueue(async () => {
      this._assertOpen();
      const params = [];
      let where = '';
      if (query) {
        const like = `%${escapeLike(query)}%`;
        where = `WHERE lower(ids.conv_id) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(c.alias, '')) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(c.display_name, '')) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(c.phone, '')) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(v.title, '')) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(c.tags, '')) LIKE ? ESCAPE '\\'`;
        params.push(like, like, like, like, like, like);
      }
      params.push(limit);
      const rows = await this._all(`
        SELECT ids.conv_id,
               CASE
                 WHEN c.alias IS NOT NULL AND c.alias != '' THEN c.alias
                 ELSE COALESCE(NULLIF(v.title, ''), NULLIF(c.display_name, ''), ids.conv_id)
               END AS name,
               c.display_name,
               c.alias,
               c.phone,
               c.tags,
               v.title AS conversation_title,
               v.last_message_at,
               COALESCE(n.note_count, 0) AS note_count,
               COALESCE(n.open_note_count, 0) AS open_note_count,
               CASE WHEN c.conv_id IS NOT NULL THEN 1 ELSE 0 END AS has_contact
        FROM (
          SELECT conv_id FROM conversations
          UNION
          SELECT conv_id FROM contacts
        ) ids
        LEFT JOIN contacts c ON c.conv_id = ids.conv_id
        LEFT JOIN conversations v ON v.conv_id = ids.conv_id
        LEFT JOIN (
          SELECT conv_id,
                 COUNT(*) AS note_count,
                 SUM(CASE WHEN status != 'done' THEN 1 ELSE 0 END) AS open_note_count
          FROM notes
          WHERE deleted_at IS NULL
          GROUP BY conv_id
        ) n ON n.conv_id = ids.conv_id
        ${where}
        ORDER BY COALESCE(v.last_message_at, 0) DESC, ids.conv_id ASC
        LIMIT ?
      `, params);
      return rows.map(mapContactRow);
    });
  }

  async getContact(convId) {
    const id = cleanId(convId, 160);
    if (!id) throw new Error('Thiếu mã hội thoại');
    return this._enqueue(async () => {
      this._assertOpen();
      const row = await this._get('SELECT * FROM contacts WHERE conv_id = ?', [id]);
      if (!row) return null;
      const conv = await this._get('SELECT title, last_message_at FROM conversations WHERE conv_id = ?', [id]);
      return {
        convId: row.conv_id,
        displayName: row.display_name || '',
        alias: row.alias || '',
        phone: row.phone || '',
        tags: parseTagsJson(row.tags),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        conversationTitle: conv ? conv.title || '' : '',
        lastMessageAt: conv ? conv.last_message_at || null : null,
      };
    });
  }

  async upsertContact(patch = {}) {
    const convId = cleanId(patch.convId, 160);
    if (!convId) throw new Error('Thiếu mã hội thoại');
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    return this._enqueue(async () => {
      this._assertOpen();
      const existing = await this._get('SELECT * FROM contacts WHERE conv_id = ?', [convId]);
      const now = nowMs();
      const displayName = has('displayName') ? cleanText(patch.displayName, 200) : (existing ? existing.display_name : '');
      const alias = has('alias') ? cleanText(patch.alias, 120) : (existing ? existing.alias : '');
      const phone = has('phone') ? cleanText(patch.phone, 60) : (existing ? existing.phone : '');
      const tags = has('tags') ? parseTagsInput(patch.tags) : (existing ? parseTagsJson(existing.tags) : []);
      if (existing) {
        await this._run(
          'UPDATE contacts SET display_name = ?, alias = ?, phone = ?, tags = ?, updated_at = ? WHERE conv_id = ?',
          [displayName, alias, phone, JSON.stringify(tags), now, convId]
        );
      } else {
        await this._run(
          'INSERT INTO contacts(conv_id, display_name, alias, phone, tags, created_at, updated_at) VALUES(?,?,?,?,?,?,?)',
          [convId, displayName, alias, phone, JSON.stringify(tags), now, now]
        );
      }
      return {
        convId,
        displayName,
        alias,
        phone,
        tags,
        createdAt: existing ? existing.created_at : now,
        updatedAt: now,
      };
    });
  }

  // ---------------------------------------------------------------- Notes

  async listNotes(options = {}) {
    const convId = cleanId(options.convId, 160);
    const includeDeleted = Boolean(options.includeDeleted);
    const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500);
    return this._enqueue(async () => {
      this._assertOpen();
      const where = [];
      const params = [];
      if (convId) {
        where.push('n.conv_id = ?');
        params.push(convId);
      }
      if (!includeDeleted) where.push('n.deleted_at IS NULL');
      params.push(limit);
      const rows = await this._all(`
        SELECT n.*,
               COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), n.conv_id) AS conv_name
        FROM notes n
        LEFT JOIN contacts c ON c.conv_id = n.conv_id
        LEFT JOIN conversations v ON v.conv_id = n.conv_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY n.updated_at DESC, n.id DESC
        LIMIT ?
      `, params);
      return rows.map(mapNoteRow);
    });
  }

  async addNote(patch = {}) {
    const convId = cleanId(patch.convId, 160);
    if (!convId) throw new Error('Thiếu mã hội thoại');
    const content = cleanText(patch.content, 10000);
    if (!content) throw new Error('Nội dung ghi chú không được để trống');
    const status = normalizeStatus(patch.status, 'todo');
    const dueAt = normalizeTimestamp(patch.dueAt);
    return this._enqueue(async () => {
      this._assertOpen();
      const now = nowMs();
      const result = await this._run(
        'INSERT INTO notes(conv_id, content, status, due_at, created_at, updated_at) VALUES(?,?,?,?,?,?)',
        [convId, content, status, dueAt, now, now]
      );
      const row = await this._get('SELECT * FROM notes WHERE id = ?', [result.lastID]);
      return mapNoteRow(row);
    });
  }

  async updateNote(id, patch = {}) {
    const noteId = Number(id);
    if (!Number.isInteger(noteId) || noteId <= 0) throw new Error('Mã ghi chú không hợp lệ');
    return this._enqueue(async () => {
      this._assertOpen();
      const existing = await this._get('SELECT * FROM notes WHERE id = ? AND deleted_at IS NULL', [noteId]);
      if (!existing) throw new Error('Không tìm thấy ghi chú');
      const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
      const content = has('content') ? cleanText(patch.content, 10000) : existing.content;
      if (!content) throw new Error('Nội dung ghi chú không được để trống');
      const status = has('status') ? normalizeStatus(patch.status) : existing.status;
      const dueAt = has('dueAt') ? normalizeTimestamp(patch.dueAt) : existing.due_at;
      const now = nowMs();
      await this._run(
        'UPDATE notes SET content = ?, status = ?, due_at = ?, updated_at = ? WHERE id = ?',
        [content, status, dueAt, now, noteId]
      );
      const row = await this._get('SELECT * FROM notes WHERE id = ?', [noteId]);
      return mapNoteRow(row);
    });
  }

  async deleteNote(id) {
    const noteId = Number(id);
    if (!Number.isInteger(noteId) || noteId <= 0) throw new Error('Mã ghi chú không hợp lệ');
    return this._enqueue(async () => {
      this._assertOpen();
      const now = nowMs();
      const result = await this._run(
        'UPDATE notes SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
        [now, now, noteId]
      );
      if (!result.changes) throw new Error('Không tìm thấy ghi chú');
      const row = await this._get('SELECT * FROM notes WHERE id = ?', [noteId]);
      return mapNoteRow(row);
    });
  }

  async restoreNote(id) {
    const noteId = Number(id);
    if (!Number.isInteger(noteId) || noteId <= 0) throw new Error('Mã ghi chú không hợp lệ');
    return this._enqueue(async () => {
      this._assertOpen();
      const row = await this._get('SELECT * FROM notes WHERE id = ?', [noteId]);
      if (!row) throw new Error('Không tìm thấy ghi chú');
      const now = nowMs();
      await this._run('UPDATE notes SET deleted_at = NULL, updated_at = ? WHERE id = ?', [now, noteId]);
      const updated = await this._get('SELECT * FROM notes WHERE id = ?', [noteId]);
      return mapNoteRow(updated);
    });
  }

  // ---------------------------------------------------------------- Messages

  async ingestMessages(events, options = {}) {
    if (!Array.isArray(events) || events.length === 0) {
      return { inserted: 0, skipped: 0, duplicates: 0, insertedEvents: [] };
    }
    const source = cleanText(options.source, 40);
    const normalized = [];
    let skipped = 0;
    for (const raw of events.slice(0, MAX_BATCH)) {
      const ev = normalizeMessageEvent(raw, source ? { source } : {});
      if (!ev) { skipped += 1; continue; }
      normalized.push(ev);
    }
    if (events.length > MAX_BATCH) skipped += events.length - MAX_BATCH;
    if (!normalized.length) return { inserted: 0, skipped, duplicates: 0, insertedEvents: [] };

    return this._enqueue(async () => {
      this._assertOpen();
      let inserted = 0;
      const insertedEvents = [];
      await this._tx(async () => {
        const now = nowMs();
        for (const ev of normalized) {
          const result = await this._run(`
            INSERT OR IGNORE INTO messages(
              event_id, conv_id, sender_id, sender_name, direction, kind, text, text_norm, ts, source, raw_json, created_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
          `, [
            ev.eventId, ev.convId, ev.senderId, ev.senderName, ev.direction, ev.kind,
            ev.text, ev.textNorm, ev.ts, ev.source, ev.rawJson, now,
          ]);
          if (!result.changes) continue;
          inserted += 1;
          insertedEvents.push({
            eventId: ev.eventId,
            convId: ev.convId,
            senderId: ev.senderId,
            senderName: ev.senderName,
            convTitle: ev.convTitle,
            ts: ev.ts,
            text: ev.text,
            direction: ev.direction,
          });
          await this._run(`
            INSERT INTO conversations(conv_id, title, last_message_at, updated_at)
            VALUES(?,?,?,?)
            ON CONFLICT(conv_id) DO UPDATE SET
              title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
              last_message_at = CASE
                WHEN conversations.last_message_at IS NULL OR excluded.last_message_at > conversations.last_message_at
                  THEN excluded.last_message_at
                ELSE conversations.last_message_at
              END,
              updated_at = excluded.updated_at
          `, [ev.convId, ev.convTitle, ev.ts, now]);
        }
      });
      return { inserted, skipped, duplicates: normalized.length - inserted, insertedEvents };
    });
  }

  async listMessages(options = {}) {
    const convId = cleanId(options.convId, 160);
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
    const before = normalizeTimestamp(options.before);
    return this._enqueue(async () => {
      this._assertOpen();
      const where = [];
      const params = [];
      if (convId) { where.push('m.conv_id = ?'); params.push(convId); }
      if (before) { where.push('m.ts < ?'); params.push(before); }
      params.push(limit);
      const rows = await this._all(`
        SELECT m.*, COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), m.conv_id) AS conv_name
        FROM messages m
        LEFT JOIN contacts c ON c.conv_id = m.conv_id
        LEFT JOIN conversations v ON v.conv_id = m.conv_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY m.ts DESC, m.id DESC
        LIMIT ?
      `, params);
      return rows.map((row) => Object.assign(mapMessageRow(row), { convName: row.conv_name || row.conv_id }));
    });
  }

  async searchMessages(query, options = {}) {
    const q = cleanText(query, 200);
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
    if (!q) return [];
    return this._enqueue(async () => {
      this._assertOpen();
      const ftsQuery = buildFtsQuery(q);
      if (ftsQuery) {
        try {
          const rows = await this._all(`
            SELECT m.*, COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), m.conv_id) AS conv_name
            FROM messages_fts f
            JOIN messages m ON m.id = f.rowid
            LEFT JOIN contacts c ON c.conv_id = m.conv_id
            LEFT JOIN conversations v ON v.conv_id = m.conv_id
            WHERE messages_fts MATCH ?
            ORDER BY m.ts DESC
            LIMIT ?
          `, [ftsQuery, limit]);
          if (rows.length) {
            return rows.map((row) => Object.assign(mapMessageRow(row), { convName: row.conv_name || row.conv_id }));
          }
        } catch (_) {}
      }
      const like = `%${escapeLike(normalizeSearchText(q))}%`;
      const rows = await this._all(`
        SELECT m.*, COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), m.conv_id) AS conv_name
        FROM messages m
        LEFT JOIN contacts c ON c.conv_id = m.conv_id
        LEFT JOIN conversations v ON v.conv_id = m.conv_id
        WHERE m.text_norm LIKE ? ESCAPE '\\'
        ORDER BY m.ts DESC
        LIMIT ?
      `, [like, limit]);
      return rows.map((row) => Object.assign(mapMessageRow(row), { convName: row.conv_name || row.conv_id }));
    });
  }

  async listConversations(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500);
    return this._enqueue(async () => {
      this._assertOpen();
      const rows = await this._all(`
        SELECT v.conv_id,
               COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), v.conv_id) AS name,
               v.title, v.last_message_at, v.unread_count, v.updated_at,
               (SELECT COUNT(*) FROM messages m WHERE m.conv_id = v.conv_id) AS message_count
        FROM conversations v
        LEFT JOIN contacts c ON c.conv_id = v.conv_id
        ORDER BY COALESCE(v.last_message_at, 0) DESC, v.conv_id ASC
        LIMIT ?
      `, [limit]);
      return rows.map((row) => ({
        convId: row.conv_id,
        name: row.name || row.conv_id,
        title: row.title || '',
        lastMessageAt: row.last_message_at || null,
        unreadCount: row.unread_count || 0,
        updatedAt: row.updated_at,
        messageCount: Number(row.message_count || 0),
      }));
    });
  }

  async getActivitySummary(options = {}) {
    const since = normalizeTimestamp(options.since) || 0;
    const until = normalizeTimestamp(options.until) || nowMs();
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
    return this._enqueue(async () => {
      this._assertOpen();
      const rows = await this._all(`
        SELECT m.conv_id,
               COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), m.conv_id) AS name,
               COUNT(*) AS message_count,
               SUM(CASE WHEN m.direction = 'out' THEN 1 ELSE 0 END) AS outgoing_count,
               SUM(CASE WHEN m.direction = 'out' THEN 0 ELSE 1 END) AS incoming_count,
               MAX(m.ts) AS last_message_at
        FROM messages m
        LEFT JOIN contacts c ON c.conv_id = m.conv_id
        LEFT JOIN conversations v ON v.conv_id = m.conv_id
        WHERE m.ts >= ? AND m.ts <= ?
        GROUP BY m.conv_id
        ORDER BY last_message_at DESC
        LIMIT ?
      `, [since, until, limit]);
      const totals = await this._get(`
        SELECT COUNT(*) AS message_count,
               COALESCE(SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END), 0) AS outgoing_count,
               COALESCE(SUM(CASE WHEN direction = 'out' THEN 0 ELSE 1 END), 0) AS incoming_count,
               MIN(ts) AS first_message_at,
               MAX(ts) AS last_message_at
        FROM messages
        WHERE ts >= ? AND ts <= ?
      `, [since, until]);
      return {
        since,
        until,
        totals: {
          messageCount: Number(totals.message_count || 0),
          outgoingCount: Number(totals.outgoing_count || 0),
          incomingCount: Number(totals.incoming_count || 0),
          firstMessageAt: totals.first_message_at || null,
          lastMessageAt: totals.last_message_at || null,
        },
        conversations: rows.map((row) => ({
          convId: row.conv_id,
          name: row.name || row.conv_id,
          messageCount: Number(row.message_count || 0),
          outgoingCount: Number(row.outgoing_count || 0),
          incomingCount: Number(row.incoming_count || 0),
          lastMessageAt: row.last_message_at || null,
        })),
      };
    });
  }

  async listDueNotes(options = {}) {
    const until = normalizeTimestamp(options.until) || nowMs();
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
    return this._enqueue(async () => {
      this._assertOpen();
      const rows = await this._all(`
        SELECT n.*,
               COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), n.conv_id) AS conv_name
        FROM notes n
        LEFT JOIN contacts c ON c.conv_id = n.conv_id
        LEFT JOIN conversations v ON v.conv_id = n.conv_id
        WHERE n.deleted_at IS NULL AND n.status != 'done' AND n.due_at IS NOT NULL AND n.due_at <= ?
        ORDER BY n.due_at ASC, n.id ASC
        LIMIT ?
      `, [until, limit]);
      return rows.map(mapNoteRow);
    });
  }

  async listOpenNotes(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 100, 1), 500);
    return this._enqueue(async () => {
      this._assertOpen();
      const rows = await this._all(`
        SELECT n.*,
               COALESCE(NULLIF(c.alias, ''), NULLIF(v.title, ''), NULLIF(c.display_name, ''), n.conv_id) AS conv_name
        FROM notes n
        LEFT JOIN contacts c ON c.conv_id = n.conv_id
        LEFT JOIN conversations v ON v.conv_id = n.conv_id
        WHERE n.deleted_at IS NULL AND n.status != 'done'
        ORDER BY n.updated_at DESC
        LIMIT ?
      `, [limit]);
      return rows.map(mapNoteRow);
    });
  }

  // ---------------------------------------------------------------- Reports

  async addReport(report = {}) {
    const type = cleanText(report.type || 'manual', 40) || 'manual';
    const title = cleanText(report.title, 300);
    const body = String(report.body == null ? '' : report.body).slice(0, 200000);
    if (!title) throw new Error('Thiếu tiêu đề báo cáo');
    const metaJson = (() => {
      try { return JSON.stringify(report.meta && typeof report.meta === 'object' ? report.meta : {}); } catch (_) { return '{}'; }
    })();
    return this._enqueue(async () => {
      this._assertOpen();
      const now = nowMs();
      const result = await this._run(
        'INSERT INTO reports(type, title, body, meta_json, created_at) VALUES(?,?,?,?,?)',
        [type, title, body, metaJson, now]
      );
      const row = await this._get('SELECT * FROM reports WHERE id = ?', [result.lastID]);
      return mapReportRow(row);
    });
  }

  async listReports(options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 30, 1), 200);
    return this._enqueue(async () => {
      this._assertOpen();
      const rows = await this._all(
        'SELECT * FROM reports ORDER BY created_at DESC, id DESC LIMIT ?',
        [limit]
      );
      return rows.map(mapReportRow);
    });
  }

  async getReport(id) {
    const reportId = Number(id);
    if (!Number.isInteger(reportId) || reportId <= 0) throw new Error('Mã báo cáo không hợp lệ');
    return this._enqueue(async () => {
      this._assertOpen();
      const row = await this._get('SELECT * FROM reports WHERE id = ?', [reportId]);
      return mapReportRow(row);
    });
  }

  // ---------------------------------------------------------------- Cursors & stats

  async getCursor(name) {
    const key = cleanText(name, 200);
    if (!key) throw new Error('Thiếu tên cursor');
    return this._enqueue(async () => {
      this._assertOpen();
      const row = await this._get('SELECT value FROM cursors WHERE name = ?', [key]);
      return row ? row.value : null;
    });
  }

  async setCursor(name, value) {
    const key = cleanText(name, 200);
    if (!key) throw new Error('Thiếu tên cursor');
    const val = String(value == null ? '' : value).slice(0, 500);
    return this._enqueue(async () => {
      this._assertOpen();
      const now = nowMs();
      await this._run(`
        INSERT INTO cursors(name, value, updated_at) VALUES(?,?,?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `, [key, val, now]);
      return val;
    });
  }

  async getStats() {
    return this._enqueue(async () => {
      this._assertOpen();
      const row = await this._get(`
        SELECT
          (SELECT COUNT(*) FROM messages) AS message_count,
          (SELECT COUNT(*) FROM conversations) AS conversation_count,
          (SELECT COUNT(*) FROM contacts) AS contact_count,
          (SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL) AS note_count,
          (SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL AND status != 'done') AS open_note_count,
          (SELECT COUNT(*) FROM reports) AS report_count,
          (SELECT MAX(ts) FROM messages) AS last_message_at
      `);
      return {
        messageCount: Number(row.message_count || 0),
        conversationCount: Number(row.conversation_count || 0),
        contactCount: Number(row.contact_count || 0),
        noteCount: Number(row.note_count || 0),
        openNoteCount: Number(row.open_note_count || 0),
        reportCount: Number(row.report_count || 0),
        lastMessageAt: row.last_message_at || null,
      };
    });
  }
}

function mapReportRow(row) {
  if (!row) return null;
  let meta = {};
  try { meta = JSON.parse(row.meta_json || '{}'); } catch (_) {}
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    meta,
    createdAt: row.created_at,
  };
}

module.exports = {
  AgentStore,
  NOTE_STATUSES,
  normalizeMessageEvent,
  normalizeTimestamp,
  normalizeStatus,
  parseTagsInput,
  buildFtsQuery,
  escapeLike,
  loadSqliteAddon,
};
