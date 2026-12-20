'use strict';

const fs = require('fs');
const path = require('path');
const { app, ipcMain, shell } = require('electron');
const { createAgentStore, normalizeConversationId } = require('./agent-store');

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

  ipcMain.handle('za-agent:open-data', async (_event, payload) => {
    const data = payload && typeof payload === 'object' ? payload : {};
    const target = String(data.target || 'messages');
    const paths = store._paths;

    try {
      fs.mkdirSync(paths.messagesDir, { recursive: true, mode: 0o700 });
    } catch (_) {}

    if (target === 'conversation') {
      const id = normalizeConversationId(data.conversationId);
      if (!id) throw new Error('ID hội thoại không hợp lệ');
      const file = paths.messageFilePath(id);
      if (fs.existsSync(file)) {
        shell.showItemInFolder(file);
        return { ok: true, opened: 'file', path: file };
      }
      const err = await shell.openPath(paths.messagesDir);
      if (err) throw new Error(err);
      return { ok: true, opened: 'dir', path: paths.messagesDir, note: 'empty' };
    }

    if (target === 'config') {
      if (fs.existsSync(paths.configPath)) {
        shell.showItemInFolder(paths.configPath);
        return { ok: true, opened: 'file', path: paths.configPath };
      }
      const err = await shell.openPath(path.dirname(paths.configPath));
      if (err) throw new Error(err);
      return { ok: true, opened: 'dir', path: path.dirname(paths.configPath) };
    }

    const dir = target === 'root' ? path.dirname(paths.messagesDir) : paths.messagesDir;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (_) {}
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return { ok: true, opened: 'dir', path: dir };
  });
}

function getStore() {
  return store;
}

module.exports = { init, getStore };
