'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = require('electron');
const path = require('path');
const { PxeService } = require('./core/pxe-service');
const { discover } = require('./core/catalog');
const routerSetup = require('./core/router-setup');

let win;
let service;
let session = { creds: null, plan: null }; // router password lives only in memory

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 860,
    minWidth: 900,
    minHeight: 640,
    title: 'PXE Lab Installer',
    backgroundColor: '#0f1115',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.removeMenu?.();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function state() {
  return {
    platform: process.platform,
    dataDir: service.dataDir,
    settings: service.settings,
    images: service.publicImages(),
    status: service.status(),
    interfaces: routerSetup.listLocalIPv4(),
    bootfiles: service.bootfileStatus(),
    plan: session.plan,
    winShare: service.winSettings(),
  };
}

// Wrap handlers so errors reach the UI as { error } instead of noisy rejections.
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  });
}

app.whenReady().then(() => {
  service = new PxeService({ dataDir: path.join(app.getPath('userData'), 'data') });
  service.on('log', (m) => send('log', m));
  service.on('images', (imgs) => send('images', imgs));
  service.on('progress', (p) => send('progress', p));
  service.on('status', (s) => send('status', s));
  service.on('client', (c) => send('client', c));
  service.on('shareProgress', (p) => send('shareProgress', p));
  if (safeStorage.isEncryptionAvailable()) {
    service.encrypt = (t) => 'enc:' + safeStorage.encryptString(t).toString('base64');
    service.decrypt = (t) => (t.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(t.slice(4), 'base64')) : t);
  }

  handle('state', () => state());

  handle('router:plan', async ({ host, user, password, desiredIp }) => {
    if (!host || !user) throw new Error('Enter the router IP and username');
    const creds = { host: host.trim(), user: user.trim(), password: password || '' };
    const plan = await routerSetup.plan(creds, { desiredIp: desiredIp || undefined });
    session = { creds, plan };
    service.saveSettings({ router: { host: creds.host, user: creds.user } });
    return plan;
  });

  handle('router:apply', async () => {
    if (!session.plan) throw new Error('Check the router first');
    const done = await routerSetup.apply(session.creds, session.plan);
    service.saveSettings({ serverIp: session.plan.targetIp });
    service.log(`Router configured: ${done.join('; ')}`);
    return { done, plan: session.plan, interfaces: routerSetup.listLocalIPv4() };
  });

  handle('catalog:list', () => discover());
  handle('images:addUrl', (url) => service.addUrl(url) && service.publicImages());
  handle('images:addFile', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a Linux ISO', filters: [{ name: 'ISO images', extensions: ['iso'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return service.publicImages();
    service.addLocalFile(r.filePaths[0]);
    return service.publicImages();
  });
  handle('images:remove', (id) => (service.remove(id), service.publicImages()));
  handle('images:retry', (id) => (service.retry(id), service.publicImages()));
  handle('images:pause', (id) => (service.pause(id), service.publicImages()));
  handle('images:rename', (id, label) => (service.rename(id, label), service.publicImages()));

  handle('settings:save', (patch) => service.saveSettings(patch));

  // ----- Windows network install -----
  const windows = require('./core/windows');
  handle('win:settings', (patch) => (patch ? service.saveWinSettings(patch) : service.winSettings()));
  handle('win:chooseFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Folder to share with Windows Setup', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return service.winSettings();
    return service.saveWinSettings({ folder: r.filePaths[0] });
  });
  handle('win:prepare', (id) => {
    service.prepareWindowsShare(id); // runs in the background, progress via events
    return service.publicImages();
  });
  handle('win:cancel', (id) => (service.cancelWindowsShare(id), service.publicImages()));
  handle('win:createShare', async () => {
    const w = service.settings.winShare;
    await windows.createOsShare({ folder: w.folder, shareName: w.shareName, guest: w.guest !== false });
    service.log(`Network share \\\\<this computer>\\${w.shareName} → ${w.folder}`);
    return true;
  });
  handle('win:testShare', async (serverIp) => windows.testPort(serverIp || '127.0.0.1', 445));
  handle('interfaces', () => routerSetup.listLocalIPv4());

  handle('server:start', async ({ serverIp }) => {
    const ifc = routerSetup.listLocalIPv4().find((i) => i.address === serverIp);
    if (!ifc) throw new Error(`This computer does not have the address ${serverIp} yet. Renew its network address (see step 1), or choose another address.`);
    service.saveSettings({ serverIp, autoStart: true });
    return service.start({ serverIp, netmask: ifc.netmask });
  });
  handle('server:stop', () => (service.saveSettings({ autoStart: false }), service.stop()));

  handle('bootfile:import', async (name) => {
    const r = await dialog.showOpenDialog(win, { title: `Choose ${name}`, properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return service.bootfileStatus();
    service.importBootfile(name, r.filePaths[0]);
    return service.bootfileStatus();
  });
  handle('open:data', () => shell.openPath(service.dataDir));
  handle('open:url', (url) => /^https:\/\//.test(url) && shell.openExternal(url));

  createWindow();

  // Start the server by itself if it was running when the app was closed
  const { autoStart, serverIp } = service.settings;
  if (autoStart && serverIp) {
    const ifc = routerSetup.listLocalIPv4().find((i) => i.address === serverIp);
    if (ifc) {
      service.start({ serverIp, netmask: ifc.netmask }).catch((e) => service.log(`Auto-start failed: ${e.message}`));
    } else service.log(`Auto-start skipped: this computer does not have ${serverIp} right now`);
  }
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
});

app.on('window-all-closed', () => {
  service?.stop();
  app.quit();
});
app.on('before-quit', () => service?.stop());
