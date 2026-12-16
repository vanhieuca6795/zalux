'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const addon = require('../runtime/nativelibs/node_sqlite3.node');
const { AgentStore } = require('../runtime/plugins/zalux/agent-store');
const { generateReport } = require('../runtime/plugins/zalux/agent-report');
const { AgentListener } = require('../runtime/plugins/zalux/agent-listener');
const {
  ZaloDbSource,
  findZaloDbCandidates,
  inspectZaloDatabase,
} = require('../runtime/plugins/zalux/zalo-db-source');

function runExec(db, sql) {
  return new Promise((resolve, reject) => db.exec(sql, (err) => (err ? reject(err) : resolve())));
}

function runStmt(db, sql, params) {
  return new Promise((resolve, reject) => {
    const stmt = new addon.Statement(db, sql);
    stmt.run(params, function onRun(err) {
      stmt.finalize();
      if (err) return reject(err);
      resolve({ changes: this.changes, lastID: this.lastID });
    });
  });
}

async function createFakeZaloDb(dir) {
  const dbPath = path.join(dir, 'ZaloData', 'messages.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new addon.Database(dbPath);
  await runExec(db, `
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conv_id TEXT NOT NULL,
      sender_id TEXT,
      sender_name TEXT,
      content TEXT,
      ts INTEGER NOT NULL,
      is_me INTEGER DEFAULT 0
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  await runStmt(db, 'INSERT INTO messages(conv_id, sender_id, sender_name, content, ts, is_me) VALUES(?,?,?,?,?,?)', [
    'conv-1', 'u-100', 'Nguyễn An', 'Chào shop, còn hàng không?', 1700001000000, 0,
  ]);
  await runStmt(db, 'INSERT INTO messages(conv_id, sender_id, sender_name, content, ts, is_me) VALUES(?,?,?,?,?,?)', [
    'conv-1', 'me', '', 'Còn anh nhé, em gửi báo giá ngay', 1700001060000, 1,
  ]);
  await runStmt(db, 'INSERT INTO messages(conv_id, sender_id, sender_name, content, ts, is_me) VALUES(?,?,?,?,?,?)', [
    'conv-2', 'u-200', 'Trần Bình', 'Hợp đồng đã ký chưa em?', 1700001120000, 0,
  ]);
  db.close();
  return dbPath;
}

test('adapter đọc DB Zalo: discover, inspect, poll tăng dần và read-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalux-dbsrc-test-'));
  const store = new AgentStore({ dbPath: path.join(dir, 'zalux-agent.db') });
  await store.open();
  try {
    const zaloDb = await createFakeZaloDb(dir);
    const roots = [path.join(dir, 'ZaloData'), dir];
    const files = findZaloDbCandidates(roots);
    assert.ok(files.some((f) => f.dbPath === zaloDb));
    assert.ok(!files.some((f) => path.basename(f.dbPath).startsWith('zalux-agent')));

    const info = await inspectZaloDatabase(zaloDb);
    assert.equal(info.tables.length, 1);
    assert.equal(info.tables[0].table, 'messages');
    assert.equal(info.tables[0].mapping.text, 'content');
    assert.equal(info.tables[0].mapping.conv, 'conv_id');
    assert.equal(info.tables[0].mapping.sender, 'sender_id');
    assert.equal(info.tables[0].mapping.ts, 'ts');
    assert.equal(info.tables[0].mapping.direction, 'is_me');
    assert.equal(info.tables[0].hasRowid, true);

    const dbSource = new ZaloDbSource({
      store,
      roots: [path.join(dir, 'ZaloData')],
      pollInterval: 60000,
    });
    await dbSource.discover();
    assert.equal(dbSource.getStatus().tables, 1);
    const first = await dbSource.pollOnce();
    assert.equal(first.inserted, 3);
    const msgs = await store.listMessages({ convId: 'conv-1' });
    assert.equal(msgs.length, 2);
    assert.equal(msgs.find((m) => m.direction === 'out').text, 'Còn anh nhé, em gửi báo giá ngay');
    assert.equal(msgs.find((m) => m.direction === 'in').senderName, 'Nguyễn An');

    const second = await dbSource.pollOnce();
    assert.equal(second.inserted, 0);
    assert.equal(second.insertedEvents.length, 0);

    const db = new addon.Database(zaloDb);
    await runStmt(db, 'INSERT INTO messages(conv_id, sender_id, sender_name, content, ts, is_me) VALUES(?,?,?,?,?,?)', [
      'conv-2', 'u-200', 'Trần Bình', 'Gửi lại hợp đồng giúp anh', 1700001200000, 0,
    ]);
    db.close();
    const third = await dbSource.pollOnce();
    assert.equal(third.inserted, 1);
    assert.equal((await store.listMessages({ convId: 'conv-2' })).length, 2);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listener: ingest bridge, dedupe, onChange và trạng thái an toàn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalux-listener-test-'));
  const store = new AgentStore({ dbPath: path.join(dir, 'zalux-agent.db') });
  await store.open();
  try {
    const changes = [];
    const listener = new AgentListener({
      store,
      onChange: (evt) => changes.push(evt),
      dbSource: new ZaloDbSource({ store, roots: [path.join(dir, 'empty')], pollInterval: 60000 }),
    });
    await listener.start();
    const events = [
      { convId: 'conv-x', msgId: 'm1', text: 'Xin chào', ts: 1700002000000, direction: 'in' },
      { convId: 'conv-y', msgId: 'm2', text: 'Đã nhận hàng', ts: 1700002100000, direction: 'out' },
      { bad: true },
    ];
    const first = await listener.ingest(events, 'bridge');
    assert.equal(first.inserted, 2);
    assert.equal(first.skipped, 1);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].inserted, 2);

    const second = await listener.ingest(events, 'bridge');
    assert.equal(second.inserted, 0);
    assert.equal(second.duplicates, 2);

    const status = listener.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.bridge.events, 6);
    assert.equal(status.bridge.inserted, 2);
    assert.equal(status.safety.mode, 'passive');
    assert.equal(status.safety.readOnlyZaloData, true);
    assert.equal(status.safety.writesToZalo, false);
    assert.equal(status.safety.outboundNetwork, false);
    assert.equal(status.safety.automatedMessages, false);
    listener.stop();
    assert.equal(listener.getStatus().running, false);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('report: tạo báo cáo tổng hợp có ghi chú đến hạn và từ khóa', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalux-report-test-'));
  const store = new AgentStore({ dbPath: path.join(dir, 'zalux-agent.db') });
  await store.open();
  try {
    await store.ingestMessages([
      { convId: 'conv-1', msgId: 'm1', senderId: 'u1', senderName: 'An', text: 'Cho hỏi giá hợp đồng', ts: 1700003000000, direction: 'in' },
      { convId: 'conv-1', msgId: 'm2', text: 'Em gửi báo giá nhé', ts: 1700003060000, direction: 'out' },
      { convId: 'conv-2', msgId: 'm3', text: 'Cảm ơn em', ts: 1700004000000, direction: 'in' },
    ]);
    await store.upsertContact({ convId: 'conv-1', alias: 'An mua hàng' });
    const now = 1700005000000;
    await store.addNote({ convId: 'conv-1', content: 'Gọi xác nhận báo giá', status: 'doing', dueAt: 1700004500000 });
    await store.addNote({ convId: 'conv-2', content: 'Chờ phản hồi', status: 'todo' });

    const report = await generateReport(store, { now, since: 1700000000000, keyword: 'giá' });
    assert.ok(report.id > 0);
    assert.match(report.body, /# Báo cáo hoạt động/);
    assert.match(report.body, /An mua hàng \(conv-1\): 2 tin nhắn/);
    assert.match(report.body, /Ghi chú đến hạn/);
    assert.match(report.body, /Gọi xác nhận báo giá/);
    assert.match(report.body, /Từ khóa "giá"/);
    assert.match(report.body, /Cho hỏi giá hợp đồng/);
    assert.match(report.body, /Em gửi báo giá nhé/);
    assert.equal(report.meta.messageCount, 3);
    assert.equal(report.meta.keywordHits, 2);
    assert.equal((await store.listReports()).length, 1);

    const notPersisted = await generateReport(store, { now, since: 1700000000000, persist: false });
    assert.equal(notPersisted.id, null);
    assert.equal((await store.listReports()).length, 1);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
