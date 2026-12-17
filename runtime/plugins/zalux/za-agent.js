'use strict';

const { app, ipcMain } = require('electron');
const { createAgentStore } = require('./agent-store');

let initialized = false;
let store = null;

function init() {
  if (initialized) return;
  initialized = true;
  store = createAgentStore({ userDataDir: app.getPath('userData') });

  ipcMain.handle('za-agent:get', () => store.getSnapshot());
  ipcMain.handle('za-agent:set-enabled', (_event, enabled) => store.setEnabled(Boolean(enabled)));
  ipcMain.handle('za-agent:set-conversation', (_event, payload) => store.setConversation(payload || {}));
  ipcMain.on('za-agent:detect', (_event, conversation) => {
    try { store.detect(conversation); } catch (_) {}
  });
  ipcMain.on('za-agent:ingest', (_event, message) => {
    try { store.ingest(message); } catch (_) {}
  });
}

function getStore() {
  return store;
}

module.exports = { init, getStore };
