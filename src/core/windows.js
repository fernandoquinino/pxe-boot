'use strict';
// Windows network install: iPXE + wimboot boots Windows Setup (boot.wim) into RAM,
// then a small install.cmd maps an SMB share with the ISO's files and runs setup.exe.

const fs = require('fs');
const path = require('path');
const net = require('net');
const { execFile } = require('child_process');

function labelFromFile(file, volumeId) {
  const base = path.basename(file || '').replace(/\.iso$/i, '');
  if (/win/i.test(base)) {
    const m = base.match(/(\d{5})/);
    const lang = (base.match(/_([a-z]{2}-[a-z]{2})_/i) || [])[1];
    const ver = /11/.test(base) ? 'Windows 11' : /10/.test(base) ? 'Windows 10' : /server/i.test(base) ? 'Windows Server' : 'Windows';
    return [ver, lang && `(${lang})`, m && `build ${m[1]}`].filter(Boolean).join(' ');
  }
  return volumeId || 'Windows';
}

function detectWindows(img, file) {
  const need = ['/boot/bcd', '/boot/boot.sdi', '/sources/boot.wim'];
  if (!need.every((p) => img.lookup(p))) return null;
  const hasInstall = img.lookup('/sources/install.wim') || img.lookup('/sources/install.esd') || img.lookup('/sources/install.swm');
  if (!hasInstall) return { supported: false, family: 'windows', label: labelFromFile(file, img.volumeId), reason: 'This Windows ISO has no install.wim/install.esd.' };
  const efi = !!img.lookup('/efi/boot/bootx64.efi');
  return { supported: true, family: 'windows', label: labelFromFile(file, img.volumeId), mode: 'windows', efi, hasBootmgr: !!img.lookup('/bootmgr') };
}

// ---------- copying the ISO's files to the share folder ----------

function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return Infinity;
  }
}

/**
 * Copies every file of a UDF/ISO image into dest/ (resumable: files already complete are skipped).
 * onProgress({ copied, total, file })
 */
async function copyImageTo(img, dest, { onProgress, signal } = {}) {
  const files = [];
  let total = 0;
  for (const { path: p, entry } of img.walk()) {
    if (entry.isDir) continue;
    files.push({ p, entry });
    total += entry.size;
  }
  fs.mkdirSync(dest, { recursive: true });
  let already = 0;
  for (const f of files) {
    try {
      if (fs.statSync(path.join(dest, f.p)).size === f.entry.size) already += f.entry.size;
    } catch {}
  }
  const free = freeBytes(dest);
  if (total - already > free) {
    throw new Error(`Not enough disk space: need ${((total - already) / 1e9).toFixed(1)} GB, ${(free / 1e9).toFixed(1)} GB free.`);
  }
  let copied = 0;
  for (const f of files) {
    if (signal?.aborted) throw new Error('Cancelled');
    const out = path.join(dest, f.p);
    if (!out.startsWith(path.resolve(dest))) continue;
    try {
      if (fs.statSync(out).size === f.entry.size) {
        copied += f.entry.size;
        continue;
      }
    } catch {}
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await new Promise((resolve, reject) => {
      const rs = img.createReadStream(f.entry);
      const ws = fs.createWriteStream(out + '.part');
      let last = 0;
      rs.on('data', (d) => {
        copied += d.length;
        const now = Date.now();
        if (onProgress && now - last > 400) {
          last = now;
          onProgress({ copied, total, file: f.p });
        }
      });
      rs.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', () => {
        fs.renameSync(out + '.part', out);
        resolve();
      });
      signal?.addEventListener('abort', () => rs.destroy(new Error('Cancelled')), { once: true });
      rs.pipe(ws);
    });
  }
  onProgress?.({ copied: total, total, file: '' });
  fs.writeFileSync(path.join(dest, '.pxe-complete'), String(total));
  return { total, files: files.length };
}

function isCopied(dest) {
  return fs.existsSync(path.join(dest, '.pxe-complete'));
}

// ---------- WinPE scripts ----------

function cmdEscape(s) {
  return String(s).replace(/%/g, '%%');
}

function installCmd({ serverIp, shareName, folder, user, password, bypassChecks = true, guest = false }) {
  if (/["\r\n]/.test(password || '') || /["\r\n]/.test(user || '')) throw new Error('The share user name and password cannot contain quotes or line breaks.');
  const unc = `\\\\${serverIp}\\${shareName}`;
  const lines = [
    '@echo off',
    'title PXE Lab Installer - Windows Setup',
    'echo Starting network...',
    'wpeinit',
    ':wait',
    `ping -n 2 ${serverIp} >nul || goto wait`,
  ];
  if (bypassChecks) {
    lines.push(
      'rem Lab machines: skip the TPM / Secure Boot / RAM / CPU checks of Windows 11 Setup',
      'for %%k in (BypassTPMCheck BypassSecureBootCheck BypassRAMCheck BypassCPUCheck BypassStorageCheck) do reg add HKLM\\SYSTEM\\Setup\\LabConfig /v %%k /t REG_DWORD /d 1 /f >nul'
    );
  }
  const P = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\LanmanWorkstation\\Parameters';
  lines.push(
    'rem Windows 11 blocks password-less (guest) shares and requires SMB signing: allow both, in this Setup session only',
    `reg add ${P} /v AllowInsecureGuestAuth /t REG_DWORD /d 1 /f >nul`,
    `reg add ${P} /v RequireSecuritySignature /t REG_DWORD /d 0 /f >nul`,
    'reg add HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\LanmanWorkstation /v AllowInsecureGuestAuth /t REG_DWORD /d 1 /f >nul',
    'net stop workstation /y >nul 2>&1',
    'net start workstation >nul 2>&1',
    `echo Connecting to ${unc} ...`,
    'set tries=0',
    ':connect',
    password && !guest
      ? `net use Z: "${unc}" "${cmdEscape(password)}" ${user ? `/user:"${cmdEscape(user)}"` : ''} /persistent:no`.replace(/\s+/g, ' ').trim()
      : `net use Z: "${unc}" "" /user:guest /persistent:no`,
    'if not errorlevel 1 goto run',
    `net use Z: "${unc}" "" /user:guest /persistent:no >nul 2>&1`,
    'if not errorlevel 1 goto run',
    'set /a tries+=1',
    'if %tries% lss 5 (timeout /t 3 >nul & goto connect)',
    'echo.',
    `echo Could not connect to ${unc}.`,
    'echo Check that the PXE Lab Installer share is on and the user name/password are right.',
    `echo To retry by hand: net use Z: ${unc} /user:NAME   then run Z:\\${folder}\\setup.exe`,
    'cmd /k',
    'goto :eof',
    ':run',
    `if not exist "Z:\\${folder}\\sources\\setup.exe" (echo setup.exe not found in ${unc}\\${folder} & cmd /k & goto :eof)`,
    'echo Starting Windows Setup...',
    // sources\setup.exe is the classic installer that works from a network share in Windows PE.
    // The root setup.exe of recent builds starts the new Setup, which collects the answers and then exits there.
    `"Z:\\${folder}\\sources\\setup.exe"`,
    'echo.',
    'echo Windows Setup closed. If Windows was not installed, the errors are below:',
    'for %%f in ("X:\\$WINDOWS.~BT\\Sources\\Panther\\setuperr.log" "X:\\Windows\\Panther\\setuperr.log") do if exist %%f type %%f',
    `echo To try again type:  Z:\\${folder}\\sources\\setup.exe`,
    'cmd /k'
  );
  return lines.join('\r\n') + '\r\n';
}

// wimboot drops extra files into X:\Windows\System32, which is also winpeshl's working folder
const WINPESHL = '[LaunchApps]\r\n"install.cmd"\r\n';

function menuEntry(img) {
  const iso = `\${server}/iso/${img.id}`;
  const win = `\${server}/win/${img.id}`;
  return [
    `echo Loading ${img.label} (Windows Setup) ...`,
    'kernel ${server}/bootfiles/wimboot gui || goto failed',
    img.hasBootmgr ? `iseq \${platform} pcbios && initrd -n bootmgr ${iso}/bootmgr bootmgr ||` : '',
    `initrd -n winpeshl.ini ${win}/winpeshl.ini winpeshl.ini || goto failed`,
    `initrd -n install.cmd ${win}/install.cmd install.cmd || goto failed`,
    `initrd -n BCD ${iso}/boot/bcd BCD || goto failed`,
    `initrd -n boot.sdi ${iso}/boot/boot.sdi boot.sdi || goto failed`,
    `initrd -n boot.wim ${iso}/sources/boot.wim boot.wim || goto failed`,
    'boot || goto failed',
  ].filter(Boolean);
}

// ---------- OS file sharing ----------

function run(cmd, args) {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 120000 }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)))
  );
}

/** Creates/refreshes the SMB share. Asks for the administrator password (OS dialog). */
async function createOsShare({ folder, shareName, guest = true }) {
  fs.mkdirSync(folder, { recursive: true });
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(shareName)) throw new Error('Share name: letters, numbers, - and _ only.');
  if (process.platform === 'darwin') {
    const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const script = [
      `/usr/sbin/sharing -r ${q(shareName)} >/dev/null 2>&1`,
      `/usr/sbin/sharing -a ${q(folder)} -S ${q(shareName)} -n ${q(shareName)}`,
      // "Allow guest users to connect to shared folders"
      guest ? '/usr/sbin/sysadminctl -smbGuestAccess on 2>&1' : 'true',
      // the guest account must be able to read the folder and every folder above it
      guest ? `/bin/chmod -R o+rX ${q(folder)}` : 'true',
      '/bin/launchctl enable system/com.apple.smbd >/dev/null 2>&1',
      '/bin/launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.smbd.plist >/dev/null 2>&1',
      '/bin/launchctl kickstart -k system/com.apple.smbd >/dev/null 2>&1',
      'true',
    ].join('; ');
    const as = `do shell script ${JSON.stringify(script)} with prompt "PXE Lab Installer wants to share the Windows setup folder on your network." with administrator privileges`;
    await run('/usr/bin/osascript', ['-e', as]);
    return { platform: 'darwin' };
  }
  if (process.platform === 'win32') {
    const ps = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const inner = [
      `if (Get-SmbShare -Name ${ps(shareName)} -ErrorAction SilentlyContinue) { Remove-SmbShare -Name ${ps(shareName)} -Force }`,
      `New-SmbShare -Name ${ps(shareName)} -Path ${ps(folder)} -ReadAccess 'Everyone' | Out-Null`,
      guest ? `net user guest /active:yes; icacls ${ps(folder)} /grant 'Everyone:(OI)(CI)RX' /T | Out-Null` : '',
      `Set-NetFirewallRule -Name 'FPS-SMB-In-TCP' -Enabled True -ErrorAction SilentlyContinue`,
    ].join('; ');
    const outer = `Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-Command',${ps(inner)}`;
    await run('powershell.exe', ['-NoProfile', '-Command', outer]);
    return { platform: 'win32' };
  }
  throw new Error('Automatic sharing is only available on macOS and Windows. Share the folder with Samba yourself.');
}

function testPort(host, port = 445, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

module.exports = { detectWindows, labelFromFile, copyImageTo, isCopied, installCmd, WINPESHL, menuEntry, createOsShare, testPort, cmdEscape };
