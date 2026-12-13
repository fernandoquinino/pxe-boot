'use strict';
// Builds the iPXE boot menu shown on every machine that boots from the network.

const { bootArgs, extraInitrds } = require('./detect');
const windows = require('./windows');

const BUILTINS = [
  {
    id: 'debian-netinst',
    label: 'Debian stable - network installer (downloads from deb.debian.org)',
    script: (base) =>
      [
        'iseq ${buildarch} arm64 && set darch arm64 || set darch amd64',
        'set dmirror http://deb.debian.org/debian/dists/stable/main/installer-${darch}/current/images/netboot/debian-installer/${darch}',
        'kernel ${dmirror}/linux initrd=initrd.gz',
        'initrd --name initrd.gz ${dmirror}/initrd.gz',
        'boot',
      ].join('\n'),
  },
  {
    id: 'netbootxyz',
    label: 'netboot.xyz - online menu with dozens of distros',
    script: () => 'chain --autofree https://boot.netboot.xyz || goto failed',
  },
];

function safeText(s) {
  return String(s).replace(/[${}\r\n]/g, '').slice(0, 70);
}

/**
 * images: [{ id, label, family, kernel, initrd, ... , status: 'ready' }]
 * opts: { base, builtins: { 'debian-netinst': true, netbootxyz: true }, timeoutSec }
 */
function buildMenu(images, opts) {
  const { base, builtins = {}, timeoutSec = 60, title = 'PXE Lab Installer', defaultEntry } = opts;
  // Windows images first in the list
  const ready = images
    .filter((i) => i.status === 'ready' && i.supported && (i.family !== 'windows' || i.shareReady))
    .sort((a, b) => (b.family === 'windows') - (a.family === 'windows'));
  const extras = BUILTINS.filter((b) => builtins[b.id] !== false);
  const lines = ['#!ipxe', '', `set server ${base}`, '', ':start', `menu ${safeText(title)} - choose what to install`];

  if (ready.length) {
    lines.push('item --gap --             ------------ Your images ------------');
    for (const img of ready) {
      if (img.variants) img.variants.forEach((v, n) => lines.push(`item img-${img.id}${n ? '-' + n : ''} ${safeText(`${img.label} - ${v.label}`)}`));
      else lines.push(`item img-${img.id} ${safeText(img.label)}`);
    }
  }
  if (extras.length) {
    lines.push('item --gap --             ------------ Online installers ------------');
    for (const b of extras) lines.push(`item ${b.id} ${safeText(b.label)}`);
  }
  lines.push('item --gap --             ------------ Other ------------');
  lines.push('item local Boot from local disk');
  lines.push('item shell iPXE shell');
  lines.push('item reboot Reboot');
  // default entry: an image id, a built-in id, or 'local'. Falls back to local disk if it isn't in the menu.
  const ids = new Set([...ready.map((i) => `img-${i.id}`), ...extras.map((b) => b.id)]);
  // no choice saved: the first Windows image starts by itself when the timer runs out
  let def = !defaultEntry && ready[0] && ready[0].family === 'windows' ? `img-${ready[0].id}` : 'local';
  if (defaultEntry === 'local') def = 'local';
  else if (defaultEntry && ids.has(`img-${defaultEntry}`)) def = `img-${defaultEntry}`;
  else if (defaultEntry && ids.has(defaultEntry)) def = defaultEntry;
  lines.push(`choose --default ${def} --timeout ${timeoutSec * 1000} target && goto \${target} || goto ${def}`);
  lines.push('');

  for (const img of ready) {
    if (img.family === 'windows') {
      lines.push(`:img-${img.id}`, ...windows.menuEntry(img), '');
      continue;
    }
    const k = `\${server}/iso/${img.id}${img.kernel}`;
    const i = `\${server}/iso/${img.id}${img.initrd}`;
    const extra = extraInitrds(img, base).map((x) => `initrd --name ${x.name} ${x.url} || goto failed`);
    const note = img.family === 'proxmox' ? ['echo The whole ISO is loaded into RAM: this machine needs more RAM than the ISO size + 2 GB.'] : img.family === 'nutanix-ce' ? ['echo Nutanix CE: the 7 GB ISO is loaded into RAM first (needs 32 GB RAM). Be patient, this takes several minutes.'] : img.family === 'jetson-installer' ? ['echo Jetson installer: the root filesystem is mounted over NFS from this server.'] : [];
    const n = img.variants ? img.variants.length : 1;
    for (let v = 0; v < n; v++) {
      const args = bootArgs(img, base, v);
      // Extra initrds are already cpio archives, so no path argument: with one, iPXE would wrap them in another cpio header.
      lines.push(`:img-${img.id}${v ? '-' + v : ''}`, `echo Loading ${safeText(img.label)} ...`, ...note, `kernel ${k} initrd=initrd ${args} || goto failed`, `initrd --name initrd ${i} || goto failed`, ...extra, 'boot || goto failed', '');
    }
  }
  for (const b of extras) lines.push(`:${b.id}`, b.script(base), '');

  lines.push(
    ':local',
    'echo Booting from local disk...',
    'exit 1',
    '',
    ':shell',
    'echo Type "exit" to return to the menu',
    'shell',
    'goto start',
    '',
    ':reboot',
    'reboot',
    '',
    ':failed',
    'echo Boot failed. Returning to the menu in 10 seconds...',
    'sleep 10',
    'goto start',
    ''
  );
  return lines.join('\n');
}

module.exports = { buildMenu, BUILTINS };
