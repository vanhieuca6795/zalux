'use strict';

const MAX_EVENTS_PER_BATCH = 200;

class AgentListener {
  constructor(options = {}) {
    this.store = options.store;
    this.dbSource = options.dbSource || null;
    this.logger = options.logger || null;
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.startedAt = null;
    this.stopped = false;
    this.bridge = {
      events: 0,
      inserted: 0,
      duplicates: 0,
      skipped: 0,
      lastAt: null,
      lastError: null,
      diagnostics: null,
    };
  }

  reportDiagnostics(diag) {
    if (!diag || typeof diag !== 'object') return;
    try {
      this.bridge.diagnostics = JSON.parse(JSON.stringify(diag));
    } catch (_) {
      this.bridge.diagnostics = null;
    }
  }

  _log(...args) {
    if (this.logger && typeof this.logger.warn === 'function') {
      try { this.logger.warn('[Zalux Agent]', ...args); } catch (_) {}
    }
  }

  async ingest(events, source = 'bridge') {
    if (!Array.isArray(events) || !events.length) {
      return { inserted: 0, skipped: 0, duplicates: 0, insertedEvents: [] };
    }
    const list = events.slice(0, MAX_EVENTS_PER_BATCH);
    this.bridge.events += list.length;
    try {
      const result = await this.store.ingestMessages(list, { source });
      this.bridge.inserted += result.inserted;
      this.bridge.duplicates += result.duplicates;
      this.bridge.skipped += result.skipped;
      this.bridge.lastAt = Date.now();
      if (this.onChange && result.inserted > 0) {
        try {
          this.onChange({
            type: 'messages',
            source,
            inserted: result.inserted,
            events: result.insertedEvents,
          });
        } catch (_) {}
      }
      return result;
    } catch (err) {
      this.bridge.lastError = err && err.message ? err.message : String(err);
      this._log('ingest failed', this.bridge.lastError);
      throw err;
    }
  }

  async pollOnce() {
    if (!this.dbSource) return { inserted: 0, skipped: 0, sources: 0 };
    const result = await this.dbSource.pollOnce();
    if (this.onChange && result.inserted > 0) {
      try {
        this.onChange({
          type: 'messages',
          source: 'zalo-db',
          inserted: result.inserted,
          events: result.insertedEvents || [],
        });
      } catch (_) {}
    }
    return result;
  }

  async start() {
    this.startedAt = Date.now();
    this.stopped = false;
    if (this.dbSource) {
      try {
        await this.dbSource.start();
      } catch (err) {
        this._log('db source start failed', err && err.message ? err.message : err);
      }
    }
    return this.getStatus();
  }

  stop() {
    this.stopped = true;
    if (this.dbSource) this.dbSource.stop();
  }

  getStatus() {
    return {
      startedAt: this.startedAt,
      running: Boolean(this.startedAt) && !this.stopped,
      bridge: { ...this.bridge, diagnostics: this.bridge.diagnostics ? { ...this.bridge.diagnostics } : null },
      db: this.dbSource ? this.dbSource.getStatus() : null,
      safety: {
        mode: 'passive',
        readOnlyZaloData: true,
        writesToZalo: false,
        outboundNetwork: false,
        automatedMessages: false,
      },
    };
  }
}

module.exports = { AgentListener };
