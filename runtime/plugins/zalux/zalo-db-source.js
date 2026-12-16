'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { loadSqliteAddon, normalizeMessageEvent } = require('./agent-store');

const SKIP_DIRS = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'logs', 'Crashpad', 'node_modules', 'Service Worker', 'IndexedDB', 'Local Storage',
  'Session Storage', 'blob_storage', 'Network', 'extensions',
]);

const COLUMN_ROLES = {
  conv: /^(conv_?id|conversation_?id|thread_?id|chat_?id|group_?id|groupid|cid|zcid|peer_?id)$/,
  sender: /^(sender_?id|from_?id|fromid|uid_?from|uidfrom|user_?id|author_?id|src_?uid)$/,
  senderName: /^(sender_?name|from_?name|fromname|display_?name|dname)$/,
  text: /^(text|content|message|msg|body|message_?content|msg_?content|message_?text|msg_?text)$/,
  ts: /^(ts|timestamp|create_?time|created_?at|send_?time|sent_?at|msg_?time|ctime)$/,
  msgId: /^(msg_?id|message_?id|global_?id|globalid|client_?id|cli_?msg_?id)$/,
  direction: /^(direction|is_?me|from_?me|is_?sent|sender_?type)$/,
  convTitle: /^(conv_?name|group_?name|chat_?title|conversation_?title|title)$/,
};

function defaultZaloRoots(userDataDir) {
  const home = os.homedir();
  const roots = [
    process.env.ZALO_DATA_DIR,
    userDataDir,
    path.join(home, '.config', 'Zalo'),
    path.join(home, '.config', 'zalux'),
    path.join(home, '.local', 'share', 'Zalo'),
    path.join(home, '.local', 'share', 'zalux'),
  ].filter(Boolean);
  return Array.from(new Set(roots));
}

function findZaloDbCandidates(roots, options = {}) {
  const maxFiles = Math.max(1, Math.min(Number(options.maxFiles) || 12, 48));
  const maxDepth = Math.max(1, Math.min(Number(options.maxDepth) || 4, 6));
  const found = [];
  const seen = new Set();

  const walk = (dir, depth) => {
    if (depth > maxDepth || found.length >= maxFiles * 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.startsWith('zalux-agent')) continue;
      if (!(lower.endsWith('.db') || lower.endsWith('.sqlite') || lower.endsWith('.sqlite3'))) continue;
      if (seen.has(full)) continue;
      seen.add(full);
      let stat = null;
      try { stat = fs.statSync(full); } catch (_) {}
      if (!stat || stat.size <= 0) continue;
      found.push({ dbPath: full, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  };

  for (const root of roots) {
    if (!root) continue;
    let stat = null;
    try { stat = fs.statSync(root); } catch (_) {}
    if (!stat || !stat.isDirectory()) continue;
    walk(root, 0);
  }
  found.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0) || (b.size || 0) - (a.size || 0));
  return found.slice(0, maxFiles);
}

function detectMapping(columns) {
  const mapping = {};
  for (const col of columns) {
    const lower = String(col.name || '').toLowerCase();
    for (const [role, re] of Object.entries(COLUMN_ROLES)) {
      if (mapping[role]) continue;
      if (re.test(lower)) mapping[role] = col.name;
    }
  }
  if (!mapping.text) return null;
  if (!mapping.conv && !mapping.sender) return null;
  if (!mapping.ts && !mapping.msgId) return null;
  return mapping;
}

function openReadOnly(addon, dbPath) {
  const db = new addon.Database(dbPath, addon.OPEN_READONLY);
  if (typeof db.serialize === 'function') {
    try { db.serialize(); } catch (_) {}
  }
  return db;
}

function execExec(db, sql) {
  return new Promise((resolve, reject) => {
    db.exec(sql, (err) => (err ? reject(err) : resolve()));
  });
}

function queryAll(addon, db, sql, params = []) {
  return new Promise((resolve, reject) => {
    const stmt = new addon.Statement(db, sql);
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

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

async function inspectZaloDatabase(dbPath, options = {}) {
  const addon = options.addon || loadSqliteAddon(options.nativePath);
  const db = openReadOnly(addon, dbPath);
  try {
    await execExec(db, 'PRAGMA query_only = ON');
    const tables = await queryAll(addon, db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const results = [];
    for (const t of tables) {
      const name = String(t.name || '');
      const lower = name.toLowerCase();
      if (!name || lower.includes('fts') || lower.startsWith('sqlite_')) continue;
      let cols;
      try {
        cols = await queryAll(addon, db, `PRAGMA table_info(${quoteIdent(name)})`);
      } catch (_) {
        continue;
      }
      const mapping = detectMapping(cols);
      if (!mapping) continue;
      let score = 0;
      if (/msg|message|chat|conversation/.test(lower)) score += 3;
      if (mapping.conv) score += 2;
      if (mapping.sender) score += 1;
      if (mapping.ts) score += 1;
      if (mapping.msgId) score += 1;
      let rowCount = null;
      let hasRowid = true;
      try {
        const countRow = await queryAll(addon, db, `SELECT COUNT(*) AS c FROM ${quoteIdent(name)}`);
        rowCount = countRow.length ? Number(countRow[0].c) : 0;
      } catch (_) {}
      try {
        await queryAll(addon, db, `SELECT rowid FROM ${quoteIdent(name)} LIMIT 1`);
      } catch (_) {
        hasRowid = false;
      }
      results.push({
        table: name,
        columns: cols.map((c) => c.name),
        mapping,
        score,
        rowCount,
        hasRowid,
      });
    }
    results.sort((a, b) => b.score - a.score || (b.rowCount || 0) - (a.rowCount || 0));
    return { dbPath, tables: results };
  } finally {
    try { db.close(); } catch (_) {}
  }
}

function buildRawEventFromRow(row, mapping, tableName) {
  const pick = (role) => (mapping[role] ? row[mapping[role]] : undefined);
  const rowid = row.__rowid;
  const raw = {
    convId: pick('conv'),
    senderId: pick('sender'),
    senderName: pick('senderName'),
    convTitle: pick('convTitle'),
    text: pick('text'),
    ts: pick('ts'),
    source: `zalo-db:${tableName}`,
  };
  const sender = raw.senderId != null ? String(raw.senderId) : '';
  if (!raw.convId && sender) raw.convId = `peer:${sender}`;
  const msgId = pick('msgId');
  if (msgId != null && String(msgId) !== '') {
    raw.msgId = `${tableName}:${String(msgId)}`;
  } else if (rowid != null) {
    raw.msgId = `${tableName}:r${rowid}`;
  }
  if (mapping.direction) {
    const col = String(mapping.direction).toLowerCase();
    const val = row[mapping.direction];
    if (/is_?me|from_?me|is_?sent/.test(col)) {
      raw.isMe = val === 1 || val === true || val === '1' || val === 'true';
    } else if (typeof val === 'string') {
      raw.direction = val;
    }
  }
  if (raw.convId != null && String(raw.convId) === '') raw.convId = undefined;
  return raw;
}

class ZaloDbSource {
  constructor(options = {}) {
    this.store = options.store;
    this.addonPath = options.nativePath || '';
    this.userDataDir = options.userDataDir || '';
    this.roots = options.roots || null;
    this.pollInterval = Math.max(Number(options.pollInterval) || 15000, 3000);
    this.maxRowsPerPoll = Math.max(Number(options.maxRowsPerPoll) || 200, 1);
    this.maxBatchesPerPoll = 5;
    this.logger = options.logger || null;
    this.timer = null;
    this.stopped = false;
    this.sources = [];
    this.status = {
      discovered: false,
      dbFiles: 0,
      tables: 0,
      lastPollAt: null,
      lastResult: null,
      lastError: null,
    };
  }

  _log(...args) {
    if (this.logger && typeof this.logger.warn === 'function') {
      try { this.logger.warn('[Zalux Agent DB]', ...args); } catch (_) {}
    }
  }

  async discover() {
    const roots = this.roots || defaultZaloRoots(this.userDataDir);
    const files = findZaloDbCandidates(roots);
    const sources = [];
    for (const file of files) {
      try {
        const info = await inspectZaloDatabase(file.dbPath, { nativePath: this.addonPath });
        for (const table of info.tables) {
          sources.push({
            dbPath: file.dbPath,
            table: table.table,
            mapping: table.mapping,
            hasRowid: table.hasRowid,
            rowCount: table.rowCount,
          });
        }
      } catch (err) {
        this._log('inspect failed', file.dbPath, err && err.message ? err.message : err);
      }
    }
    this.sources = sources;
    this.status.discovered = true;
    this.status.dbFiles = files.length;
    this.status.tables = sources.length;
    return { files, sources: sources.map((s) => ({ dbPath: s.dbPath, table: s.table, mapping: s.mapping, rowCount: s.rowCount })) };
  }

  _cursorName(src) {
    const key = crypto.createHash('sha1').update(`${src.dbPath}|${src.table}`).digest('hex').slice(0, 16);
    return `zdb:${key}`;
  }

  async _pollSource(addon, src, insertedOut) {
    const cursorName = this._cursorName(src);
    const prevRaw = await this.store.getCursor(cursorName);
    let cursor = 0;
    if (prevRaw != null && prevRaw !== '') {
      const parsed = Number(prevRaw);
      if (Number.isFinite(parsed)) cursor = parsed;
    }
    const table = quoteIdent(src.table);
    const useRowid = src.hasRowid;
    let totalInserted = 0;
    let advanced = false;

    for (let batch = 0; batch < this.maxBatchesPerPoll; batch += 1) {
      const db = openReadOnly(addon, src.dbPath);
      let rows;
      try {
        await execExec(db, 'PRAGMA query_only = ON');
        if (useRowid) {
          rows = await queryAll(
            addon, db,
            `SELECT rowid AS __rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`,
            [cursor, this.maxRowsPerPoll]
          );
        } else {
          const tsCol = src.mapping.ts;
          if (!tsCol) break;
          rows = await queryAll(
            addon, db,
            `SELECT * FROM ${table} WHERE ${quoteIdent(tsCol)} > ? ORDER BY ${quoteIdent(tsCol)} ASC LIMIT ?`,
            [cursor, this.maxRowsPerPoll]
          );
        }
      } finally {
        try { db.close(); } catch (_) {}
      }
      if (!rows.length) break;

      const events = rows.map((row) => buildRawEventFromRow(row, src.mapping, src.table));
      const result = await this.store.ingestMessages(events, { source: 'zalo-db' });
      totalInserted += result.inserted;
      if (Array.isArray(result.insertedEvents)) insertedOut.push(...result.insertedEvents);

      let nextCursor = cursor;
      if (useRowid) {
        for (const row of rows) {
          const rid = Number(row.__rowid);
          if (Number.isFinite(rid) && rid > nextCursor) nextCursor = rid;
        }
      } else {
        const tsCol = src.mapping.ts;
        for (const row of rows) {
          const t = Number(row[tsCol]);
          if (Number.isFinite(t) && t > nextCursor) nextCursor = t;
        }
      }
      if (nextCursor > cursor) {
        cursor = nextCursor;
        advanced = true;
        await this.store.setCursor(cursorName, String(cursor));
      } else {
        break;
      }
      if (rows.length < this.maxRowsPerPoll) break;
    }

    return { inserted: totalInserted, advanced };
  }

  async pollOnce() {
    if (this.stopped) return { inserted: 0, skipped: 0, sources: 0 };
    if (!this.status.discovered) await this.discover();
    const addon = loadSqliteAddon(this.addonPath);
    let inserted = 0;
    let skipped = 0;
    const insertedEvents = [];
    const errors = [];
    for (const src of this.sources) {
      try {
        const res = await this._pollSource(addon, src, insertedEvents);
        inserted += res.inserted;
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        errors.push(`${src.table}: ${msg}`);
        this._log('poll failed', src.dbPath, src.table, msg);
      }
    }
    this.status.lastPollAt = Date.now();
    this.status.lastResult = { inserted, skipped, sources: this.sources.length };
    this.status.lastError = errors.length ? errors.join('; ').slice(0, 500) : null;
    return { inserted, skipped, sources: this.sources.length, insertedEvents, error: this.status.lastError };
  }

  async start() {
    if (this.timer) return;
    this.stopped = false;
    try {
      await this.discover();
      await this.pollOnce();
    } catch (err) {
      this.status.lastError = err && err.message ? err.message : String(err);
      this._log('initial poll failed', this.status.lastError);
    }
    this.timer = setInterval(() => {
      this.pollOnce().catch((err) => {
        this.status.lastError = err && err.message ? err.message : String(err);
      });
    }, this.pollInterval);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus() {
    return {
      discovered: this.status.discovered,
      dbFiles: this.status.dbFiles,
      tables: this.status.tables,
      lastPollAt: this.status.lastPollAt,
      lastResult: this.status.lastResult,
      lastError: this.status.lastError,
      sources: this.sources.map((s) => ({ dbPath: s.dbPath, table: s.table, rowCount: s.rowCount })),
    };
  }
}

module.exports = {
  ZaloDbSource,
  findZaloDbCandidates,
  inspectZaloDatabase,
  detectMapping,
  buildRawEventFromRow,
  defaultZaloRoots,
};
