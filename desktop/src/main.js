const { app, BrowserWindow, Menu, clipboard, ipcMain, shell } = require('electron');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');

const pkg = require('../package.json');

const DEVICE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OLD_SERVER = 'https://videolenta.onrender.com';
const NEW_SERVER = 'https://videolenta-gvatu.onrender.com';

function canonicalServer(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!trimmed) return NEW_SERVER;
  if (trimmed.toLowerCase() === OLD_SERVER) return NEW_SERVER;
  return trimmed;
}

const defaults = {
  serverUrl: NEW_SERVER,
  nickname: '',
  uploadKey: '',
  muted: false,
  autoplay: true,
  startMuted: false,
  loop: true,
  volume: 1,
  authToken: '',
  guest: false,
};

function clampVolume(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

function cleanToken(value, fallback) {
  if (value === '') return '';
  if (typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)) return value;
  return fallback;
}

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function writeSettings(settings) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
}

function readSettings() {
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch {
    parsed = {};
  }
  const deviceId = DEVICE_RE.test(parsed.deviceId) ? parsed.deviceId : randomUUID();
  const settings = {
    serverUrl: canonicalServer(parsed.serverUrl),
    nickname: typeof parsed.nickname === 'string' ? parsed.nickname.slice(0, 40) : '',
    uploadKey: typeof parsed.uploadKey === 'string' ? parsed.uploadKey.slice(0, 200) : '',
    muted: Boolean(parsed.muted),
    autoplay: parsed.autoplay !== false,
    startMuted: Boolean(parsed.startMuted),
    loop: parsed.loop !== false,
    volume: clampVolume(parsed.volume, 1),
    authToken: cleanToken(parsed.authToken, ''),
    guest: Boolean(parsed.guest),
    deviceId,
  };
  const savedUrl = typeof parsed.serverUrl === 'string' ? parsed.serverUrl.trim().replace(/\/+$/, '') : '';
  if (parsed.deviceId !== deviceId || savedUrl.toLowerCase() === OLD_SERVER || !savedUrl) {
    writeSettings(settings);
  }
  return settings;
}

function normalizeUrl(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  return trimmed;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#101010',
    title: 'МяуТап',
    autoHideMenuBar: true,
    show: false,
    icon: path.join(__dirname, '../assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('file:')) return;
    event.preventDefault();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

ipcMain.handle('settings:get', () => ({ ...readSettings(), version: pkg.version }));

ipcMain.handle('settings:set', (_event, incoming) => {
  const normalized = normalizeUrl(incoming?.serverUrl);
  if (!normalized) {
    return { ok: false, error: 'Адрес должен начинаться с http:// или https://' };
  }
  const serverUrl = canonicalServer(normalized);
  const current = readSettings();
  const next = {
    serverUrl,
    nickname: String(incoming?.nickname ?? current.nickname).trim().slice(0, 40),
    uploadKey: String(incoming?.uploadKey ?? current.uploadKey).trim().slice(0, 200),
    muted: typeof incoming?.muted === 'boolean' ? incoming.muted : current.muted,
    autoplay: typeof incoming?.autoplay === 'boolean' ? incoming.autoplay : current.autoplay !== false,
    startMuted: typeof incoming?.startMuted === 'boolean' ? incoming.startMuted : Boolean(current.startMuted),
    loop: typeof incoming?.loop === 'boolean' ? incoming.loop : current.loop !== false,
    volume: clampVolume(incoming?.volume ?? current.volume, current.volume ?? 1),
    authToken: cleanToken(incoming?.authToken, current.authToken),
    guest: typeof incoming?.guest === 'boolean' ? incoming.guest : current.guest,
    deviceId: current.deviceId,
  };
  writeSettings(next);
  return { ok: true, settings: { ...next, version: pkg.version } };
});

ipcMain.handle('shell:open', async (_event, url) => {
  const target = String(url || '');
  if (!/^https?:\/\//i.test(target)) return false;
  await shell.openExternal(target);
  return true;
});

ipcMain.handle('clipboard:write', (_event, text) => {
  clipboard.writeText(String(text || ''));
  return true;
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
