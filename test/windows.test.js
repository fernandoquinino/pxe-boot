'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const windows = require('../src/core/windows');
const { detect } = require('../src/core/detect');
const { buildMenu } = require('../src/core/ipxe-menu');

// A fake image with the same interface as IsoImage/UdfImage
function fakeImage(files, volumeId = 'CCCOMA_X64FRE_PT-BR_DV9') {
  const entries = Object.fromEntries(Object.entries(files).map(([p, data]) => [p.toLowerCase(), { name: path.basename(p), isDir: false, size: data.length, data }]));
  return {
    volumeId,
    lookup: (p) => entries[p.toLowerCase()] || (Object.keys(entries).some((k) => k.startsWith(p.toLowerCase() + '/')) ? { isDir: true } : null),
    list: () => [],
    readFile: (p) => entries[p.toLowerCase()]?.data || null,
    *walk() {
      for (const [p, e] of Object.entries(files)) yield { path: p, entry: entries[p.toLowerCase()] };
    },
    createReadStream: (e, s = 0, en = e.size - 1) => Readable.from([e.data.subarray(s, en + 1)]),
  };
}

const winFiles = {
  '/bootmgr': Buffer.from('BOOTMGR'),
  '/setup.exe': Buffer.from('MZsetup'),
  '/boot/bcd': Buffer.from('BCD'),
  '/boot/boot.sdi': Buffer.from('SDI'),
  '/efi/boot/bootx64.efi': Buffer.from('EFI'),
  '/sources/boot.wim': Buffer.alloc(3000, 1),
  '/sources/install.wim': Buffer.alloc(5000, 2),
};

test('detects a Windows ISO and labels it from the file name', () => {
  const info = detect(fakeImage(winFiles), 'Windows11_Client_x64_pt-br_26300_9457.iso');
  assert.equal(info.supported, true);
  assert.equal(info.family, 'windows');
  assert.equal(info.label, 'Windows 11 (pt-br) build 26300');
  assert.equal(info.hasBootmgr, true);
  const noInstall = { ...winFiles };
  delete noInstall['/sources/install.wim'];
  assert.equal(detect(fakeImage(noInstall), 'x.iso').supported, false);
});

test('Windows menu entry uses wimboot and appears only once the share is ready', () => {
  const img = { id: 'w1', label: 'Windows 11 (pt-br) build 26300', family: 'windows', supported: true, status: 'ready', hasBootmgr: true };
  assert.doesNotMatch(buildMenu([img], { base: 'http://192.168.1.2:8080' }), /img-w1/);
  const menu = buildMenu([{ ...img, shareReady: true }], { base: 'http://192.168.1.2:8080' });
  assert.match(menu, /item img-w1 Windows 11/);
  assert.match(menu, /kernel \$\{server\}\/bootfiles\/wimboot gui/);
  assert.match(menu, /initrd -n install.cmd \$\{server\}\/win\/w1\/install.cmd install.cmd/);
  assert.match(menu, /initrd -n BCD \$\{server\}\/iso\/w1\/boot\/bcd BCD/);
  assert.match(menu, /initrd -n boot.wim \$\{server\}\/iso\/w1\/sources\/boot.wim boot.wim/);
  assert.match(menu, /iseq \$\{platform\} pcbios && initrd -n bootmgr/);
});

test('install.cmd maps the share, escapes % and keeps WinPE alive', () => {
  const cmd = windows.installCmd({ serverIp: '192.168.1.2', shareName: 'PXEWIN', folder: 'w1', user: 'fernando', password: 'p%ss&word', bypassChecks: true });
  assert.match(cmd, /wpeinit/);
  assert.match(cmd, /net use Z: "\\\\192\.168\.1\.2\\PXEWIN" "p%%ss&word" \/user:"fernando"/);
  assert.match(cmd, /BypassTPMCheck/);
  assert.match(cmd, /start "" \/wait "Z:\\w1\\setup.exe"/);
  assert.match(cmd, /cmd \/k\r\n$/);
  assert.ok(cmd.includes('\r\n'));
  assert.throws(() => windows.installCmd({ serverIp: 'x', shareName: 's', folder: 'f', user: 'u', password: 'a"b' }), /quotes/);
  assert.doesNotMatch(windows.installCmd({ serverIp: 'x', shareName: 's', folder: 'f', user: '', password: '', bypassChecks: false }), /LabConfig/);
});

test('copies the ISO files to the share folder, resumably', async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'winshare-'));
  const img = fakeImage(winFiles);
  let last;
  const r = await windows.copyImageTo(img, dest, { onProgress: (p) => (last = p) });
  assert.equal(r.files, 7);
  assert.equal(fs.readFileSync(path.join(dest, 'sources/install.wim')).length, 5000);
  assert.ok(windows.isCopied(dest));
  assert.equal(last.copied, last.total);
  // second run skips everything
  const r2 = await windows.copyImageTo(img, dest);
  assert.equal(r2.files, 7);
});

test('a chosen image can be the default menu entry (USB keyboards that do not work in the menu)', () => {
  const img = { id: 'w1', label: 'Windows 11', family: 'windows', supported: true, status: 'ready', shareReady: true };
  const menu = buildMenu([img], { base: 'http://x', defaultEntry: 'w1', timeoutSec: 10 });
  assert.match(menu, /choose --default img-w1 --timeout 10000 target && goto \$\{target\} \|\| goto img-w1/);
  assert.match(buildMenu([img], { base: 'http://x', defaultEntry: 'gone' }), /choose --default local/);
});

test('Windows is listed first and is the default when nothing else is chosen', () => {
  const ub = { id: 'u1', label: 'Ubuntu', family: 'ubuntu', kernel: '/casper/vmlinuz', initrd: '/casper/initrd', supported: true, status: 'ready' };
  const win = { id: 'w1', label: 'Windows 11', family: 'windows', supported: true, status: 'ready', shareReady: true };
  const menu = buildMenu([ub, win], { base: 'http://x' });
  assert.ok(menu.indexOf('item img-w1') < menu.indexOf('item img-u1'));
  assert.match(menu, /choose --default img-w1/);
  assert.match(buildMenu([ub, win], { base: 'http://x', defaultEntry: 'local' }), /choose --default local/);
});

test('guest mode: no password, SMB signing off and guest logons allowed in WinPE', () => {
  const cmd = windows.installCmd({ serverIp: '192.168.1.2', shareName: 'PXEWIN', folder: 'w1', user: 'u', password: 'secret', guest: true });
  assert.match(cmd, /RequireSecuritySignature \/t REG_DWORD \/d 0/);
  assert.match(cmd, /AllowInsecureGuestAuth \/t REG_DWORD \/d 1/);
  assert.match(cmd, /net stop workstation/);
  assert.match(cmd, /net use Z: "\\\\192\.168\.1\.2\\PXEWIN" "" \/user:guest/);
  assert.doesNotMatch(cmd, /secret/);
});
