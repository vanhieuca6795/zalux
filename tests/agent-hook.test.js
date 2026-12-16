'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const hookSource = fs.readFileSync(path.join(__dirname, '../runtime/plugins/zalux/za-agent-hook.js'), 'utf8');

function createContext() {
  const posted = [];
  let fetchCalls = 0;
  const sampleResponse = {
    ok: true,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : '') },
    clone() {
      return {
        text: async () => JSON.stringify({
          data: {
            messages: [
              {
                id: 'm-501',
                uidFrom: 'u-1',
                idTo: 'u-me',
                content: 'Tin nhắn từ API',
                ts: 1700005000000,
                groupId: 'group-9',
              },
            ],
          },
        }),
      };
    },
  };
  const fakeFetch = function fakeFetch(input, init) {
    fetchCalls += 1;
    fakeFetch.lastArgs = [input, init];
    return Promise.resolve(sampleResponse);
  };
  const window = {
    fetch: fakeFetch,
    XMLHttpRequest: function XMLHttpRequest() {},
    postMessage: (msg) => posted.push(msg),
    MutationObserver: function MutationObserver() { this.observe = () => {}; },
  };
  window.XMLHttpRequest.prototype = { open: () => {}, send: () => {} };
  const context = {
    window,
    document: { body: null, addEventListener: () => {} },
    setTimeout,
    clearTimeout,
    Date,
    JSON,
    Math,
    Array,
    Object,
    String,
    Number,
    RegExp,
    WeakSet,
    console,
  };
  vm.createContext(context);
  vm.runInContext(hookSource, context);
  return { window, posted, fetchCalls, context };
}

test('hook: fetch pass-through vẫn giữ kết quả gốc và bóc tách event', async () => {
  const { window, posted, context } = createContext();
  assert.equal(typeof window.__zaluxOrigFetch, 'function');
  const init = { method: 'GET' };
  const res = await window.fetch('/api/message/list?type=1', init);
  assert.equal(res.ok, true);
  assert.deepEqual(window.__zaluxOrigFetch.lastArgs, ['/api/message/list?type=1', init]);
  await new Promise((r) => setTimeout(r, 300));
  const eventsMsg = posted.find((m) => m.__zaluxAgent === 1 && m.type === 'events');
  assert.ok(eventsMsg, 'phải gửi sự kiện lên preload');
  assert.equal(eventsMsg.payload.length, 1);
  assert.equal(eventsMsg.payload[0].convId, 'group-9');
  assert.equal(eventsMsg.payload[0].msgId, 'm-501');
  assert.equal(eventsMsg.payload[0].text, 'Tin nhắn từ API');
  assert.equal(eventsMsg.payload[0].senderId, 'u-1');
  assert.equal(context.window.__zaluxAgentHook.diagnostics.fetchHooked, true);

  // Bỏ qua URL ngoài /api/
  await window.fetch('https://example.com/data.json');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(context.window.__zaluxAgentHook.diagnostics.inspectedResponses, 1);
});

test('hook: eventFromObject chỉ nhận payload dạng tin nhắn hợp lệ', () => {
  const { context } = createContext();
  const { eventFromObject } = context.window.__zaluxAgentHook;
  const ok = eventFromObject({ convId: 'c1', msgId: 'm1', text: 'xin chào', ts: 1700000000000 });
  assert.equal(ok.convId, 'c1');
  assert.equal(ok.msgId, 'm1');
  assert.equal(eventFromObject({ message: 'success', id: 1 }), null);
  assert.equal(eventFromObject({ content: '/api/message/send' }), null);
  const dm = eventFromObject({ uidFrom: 'u1', idTo: 'u2', message: 'hi', timestamp: 1700000000 });
  assert.equal(dm.convId, 'dm:u1:u2');
  assert.equal(dm.ts, 1700000000000);
});
