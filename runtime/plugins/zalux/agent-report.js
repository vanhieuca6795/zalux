'use strict';

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function formatDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function resolveSince(options, now) {
  if (options.since != null) {
    if (typeof options.since === 'number' && Number.isFinite(options.since)) return options.since;
    const parsed = Date.parse(String(options.since));
    if (Number.isFinite(parsed)) return parsed;
  }
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

async function generateReport(store, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const since = resolveSince(options, now);
  const type = options.type || 'manual';
  const keyword = String(options.keyword || '').trim();
  const activity = await store.getActivitySummary({ since, until: now, limit: 15 });
  const dueNotes = await store.listDueNotes({ until: now, limit: 15 });
  const openNotes = await store.listOpenNotes({ limit: 10 });
  const stats = await store.getStats();
  const keywordHits = keyword ? await store.searchMessages(keyword, { limit: 10 }) : [];

  const lines = [];
  lines.push('# Báo cáo hoạt động');
  lines.push('');
  lines.push(`Thời điểm tạo: ${formatDateTime(now)}`);
  lines.push(`Khoảng thời gian: ${formatDateTime(since)} - ${formatDateTime(now)}`);
  lines.push('');
  lines.push('## Tổng quan');
  lines.push(`- Tin nhắn trong khoảng: ${activity.totals.messageCount} (đến: ${activity.totals.incomingCount}, đi: ${activity.totals.outgoingCount})`);
  lines.push(`- Hội thoại có hoạt động: ${activity.conversations.length}`);
  lines.push(`- Tổng lưu trữ: ${stats.conversationCount} hội thoại, ${stats.messageCount} tin nhắn`);
  lines.push(`- Ghi chú đang mở: ${stats.openNoteCount}, đến hạn: ${dueNotes.length}`);
  lines.push('');

  lines.push('## Hội thoại có hoạt động');
  if (!activity.conversations.length) {
    lines.push('Chưa có tin nhắn nào được ghi nhận trong khoảng thời gian này.');
  } else {
    activity.conversations.forEach((conv, idx) => {
      lines.push(
        `${idx + 1}. ${conv.name} (${conv.convId}): ${conv.messageCount} tin nhắn, ` +
        `đến ${conv.incomingCount} / đi ${conv.outgoingCount}, cuối lúc ${formatDateTime(conv.lastMessageAt)}`
      );
    });
  }
  lines.push('');

  lines.push('## Ghi chú đến hạn');
  if (!dueNotes.length) {
    lines.push('Không có ghi chú nào đến hạn.');
  } else {
    dueNotes.forEach((note) => {
      lines.push(`- [${note.status}] ${note.convName}: ${note.content.replace(/\s+/g, ' ').slice(0, 300)} (hạn ${formatDateTime(note.dueAt)})`);
    });
  }
  lines.push('');

  if (openNotes.length) {
    lines.push('## Ghi chú đang theo dõi');
    openNotes.forEach((note) => {
      const due = note.dueAt ? `, hạn ${formatDateTime(note.dueAt)}` : '';
      lines.push(`- [${note.status}] ${note.convName}: ${note.content.replace(/\s+/g, ' ').slice(0, 200)}${due}`);
    });
    lines.push('');
  }

  if (keyword) {
    lines.push(`## Từ khóa "${keyword}"`);
    if (!keywordHits.length) {
      lines.push('Không có tin nhắn nào khớp.');
    } else {
      keywordHits.forEach((msg) => {
        const who = msg.direction === 'out' ? 'Đi' : 'Đến';
        const text = String(msg.text || '').replace(/\s+/g, ' ').slice(0, 200);
        lines.push(`- ${formatDateTime(msg.ts)} - ${msg.convName} (${who}): ${text}`);
      });
    }
    lines.push('');
  }

  const title = `Báo cáo ${type === 'daily' ? 'ngày' : type === 'weekly' ? 'tuần' : 'hoạt động'} ${formatDate(now)} ${formatDateTime(now).slice(-5)}`;
  const body = lines.join('\n').trim() + '\n';
  const meta = {
    since,
    until: now,
    keyword,
    messageCount: activity.totals.messageCount,
    conversationCount: activity.conversations.length,
    dueNoteCount: dueNotes.length,
    keywordHits: keyword ? keywordHits.length : 0,
  };

  if (options.persist === false) {
    return { id: null, type, title, body, meta, createdAt: now };
  }
  return store.addReport({ type, title, body, meta });
}

module.exports = {
  generateReport,
  formatDateTime,
  formatDate,
};
