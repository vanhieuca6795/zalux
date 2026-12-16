'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AgentStore, normalizeMessageEvent } = require('../runtime/plugins/zalux/agent-store');

function tempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalux-agent-test-'));
  return { dir, dbPath: path.join(dir, 'zalux-agent.db') };
}

test('normalizeMessageEvent chuẩn hoá thời gian, chiều và eventId', () => {
  const fromSec = normalizeMessageEvent({
    convId: 'conv-1',
    senderId: 'u1',
    content: 'xin chào',
    timestamp: 1700000000,
    direction: 'incoming',
  });
  assert.equal(fromSec.ts, 1700000000000);
  assert.equal(fromSec.direction, 'in');
  assert.equal(fromSec.text, 'xin chào');
  assert.match(fromSec.eventId, /^conv-1:h:/);

  const fromMsgId = normalizeMessageEvent({
    convId: 'conv-1',
    msgId: 'm-9',
    text: 'nội dung',
    ts: 1700000001000,
    isMe: true,
  });
  assert.equal(fromMsgId.eventId, 'conv-1:m-9');
  assert.equal(fromMsgId.direction, 'out');

  assert.equal(normalizeMessageEvent({ text: 'thiếu hội thoại' }), null);
  assert.equal(normalizeMessageEvent({ convId: 'conv-1' }), null);
});

test('store: liên hệ, ghi chú, tin nhắn, báo cáo và cursor', async () => {
  const { dir, dbPath } = tempDbPath();
  const store = new AgentStore({ dbPath });
  await store.open();
  try {
    // Contacts CRUD + search
    await store.upsertContact({ convId: 'conv-a', displayName: 'Nguyễn An', alias: 'An văn phòng', phone: '0901234567', tags: ['khách', 'ưu tiên'] });
    const contact = await store.getContact('conv-a');
    assert.equal(contact.alias, 'An văn phòng');
    assert.deepEqual(contact.tags, ['khách', 'ưu tiên']);

    await store.upsertContact({ convId: 'conv-a', alias: 'An mới' });
    assert.equal((await store.getContact('conv-a')).alias, 'An mới');
    assert.equal((await store.getContact('conv-a')).phone, '0901234567');

    assert.equal((await store.listContacts({ query: 'văn phòng' })).length, 0);
    assert.equal((await store.listContacts({ query: 'An mới' })).length, 1);

    // Notes CRUD
    const note = await store.addNote({ convId: 'conv-a', content: 'Gọi lại thứ 2', status: 'todo', dueAt: 1700000000000 });
    assert.equal(note.status, 'todo');
    assert.equal(note.convId, 'conv-a');
    const updated = await store.updateNote(note.id, { content: 'Đã gọi, chờ phản hồi', status: 'doing' });
    assert.equal(updated.status, 'doing');
    assert.equal(updated.content, 'Đã gọi, chờ phản hồi');
    assert.equal(updated.dueAt, 1700000000000);
    await assert.rejects(() => store.updateNote(note.id, { status: 'sai' }), /Trạng thái/);
    await assert.rejects(() => store.addNote({ convId: 'conv-a', content: '   ' }), /trống/);

    const deleted = await store.deleteNote(note.id);
    assert.ok(deleted.deletedAt > 0);
    assert.equal((await store.listNotes({ convId: 'conv-a' })).length, 0);
    assert.equal((await store.listNotes({ convId: 'conv-a', includeDeleted: true })).length, 1);
    const restored = await store.restoreNote(note.id);
    assert.equal(restored.deletedAt, null);
    assert.equal((await store.listNotes({ convId: 'conv-a' })).length, 1);

    // Messages ingestion + dedupe
    const batch = [
      { convId: 'conv-a', msgId: 'm1', senderId: 'u1', text: 'Chào anh, báo giá thế nào', ts: 1700000100000, direction: 'in' },
      { convId: 'conv-b', msgId: 'm2', senderId: 'u2', text: 'Cảm ơn nhé', ts: 1700000200000, direction: 'out', convTitle: 'Nhóm dự án' },
      { convId: 'conv-a', msgId: 'm3', senderId: 'u1', text: 'Gửi hợp đồng giúp em', ts: 1700000300000, direction: 'in' },
    ];
    const first = await store.ingestMessages(batch, { source: 'test' });
    assert.equal(first.inserted, 3);
    const second = await store.ingestMessages(batch, { source: 'test' });
    assert.equal(second.inserted, 0);
    assert.equal(second.skipped, 0);
    assert.equal(second.duplicates, 3);

    const msgs = await store.listMessages({ convId: 'conv-a' });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].text, 'Gửi hợp đồng giúp em');

    // Search with and without diacritics
    const found = await store.searchMessages('hợp đồng');
    assert.equal(found.length, 1);
    assert.equal(found[0].convId, 'conv-a');
    const noDiacritic = await store.searchMessages('hop dong');
    assert.equal(noDiacritic.length, 1);

    // listContacts includes auto-created conversations
    const allContacts = await store.listContacts();
    assert.equal(allContacts.length, 2);
    const convB = allContacts.find((c) => c.convId === 'conv-b');
    assert.equal(convB.name, 'Nhóm dự án');
    assert.equal(convB.hasContact, false);

    // Cursor
    assert.equal(await store.getCursor('zd:a'), null);
    await store.setCursor('zd:a', '42');
    assert.equal(await store.getCursor('zd:a'), '42');

    // Activity summary + due notes
    const summary = await store.getActivitySummary({ since: 1699999999000, until: 1700000400000 });
    assert.equal(summary.totals.messageCount, 3);
    assert.equal(summary.totals.outgoingCount, 1);
    assert.equal(summary.conversations.length, 2);

    const cleanNote = await store.addNote({ convId: 'conv-a', content: 'Theo dõi ký hợp đồng', status: 'todo', dueAt: 1700000200000 });
    const due = await store.listDueNotes({ until: 1700000250000 });
    assert.equal(due.length, 2);
    assert.deepEqual(due.map((n) => n.id), [note.id, cleanNote.id]);
    assert.equal((await store.listOpenNotes()).length, 2);

    // Reports
    const report = await store.addReport({ type: 'manual', title: 'Báo cáo thử', body: 'Nội dung', meta: { count: 3 } });
    assert.equal(report.title, 'Báo cáo thử');
    assert.deepEqual(report.meta, { count: 3 });
    assert.equal((await store.listReports()).length, 1);
    assert.equal((await store.getReport(report.id)).body, 'Nội dung');

    const stats = await store.getStats();
    assert.equal(stats.messageCount, 3);
    assert.equal(stats.conversationCount, 2);
    assert.equal(stats.contactCount, 1);
    assert.equal(stats.noteCount, 2);
    assert.equal(stats.openNoteCount, 2);
    assert.equal(stats.reportCount, 1);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: dữ liệu ghi đúng file và không mở lại sau close', async () => {
  const { dir, dbPath } = tempDbPath();
  const store = new AgentStore({ dbPath });
  await store.open();
  await store.addNote({ convId: 'c1', content: 'bền' });
  await store.close();
  assert.ok(fs.existsSync(dbPath));
  const mode = fs.statSync(dbPath).mode & 0o777;
  assert.equal(mode & 0o077, 0);
  await assert.rejects(() => store.getStats(), /đã đóng/);

  const reopened = new AgentStore({ dbPath });
  await reopened.open();
  const notes = await reopened.listNotes({ convId: 'c1' });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].content, 'bền');
  await reopened.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
