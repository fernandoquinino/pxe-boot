# Changelog

All notable changes to PXE Lab Installer. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
versioning: [Semantic Versioning](https://semver.org/). A released version is never changed: fixes ship as a new version.

## [1.2.0] - 2026-12-13

### Added
- Windows 10/11/Server network install: iPXE + wimboot boots Windows Setup (`boot.wim`) into RAM; an injected `install.cmd` maps an SMB share with the ISO's files and runs `sources\setup.exe`. Verified against a real Windows 11 (pt-BR, build 26300) ISO: boot files served byte-identical; Setup started on a real PC from the share.
- UDF reader (UDF 1.02–2.01, multi-extent files over 4 GB) so Windows ISOs are read directly, without mounting.
- "Windows network install" panel: copy the ISO files to the shared folder (resumable), turn on the OS file share (macOS `sharing` / Windows `New-SmbShare`, with an admin prompt), test the share.
- Password-less (guest) share mode, on by default: enables SMB guest access on macOS (`sysadminctl -smbGuestAccess on`) and, inside Windows PE only, allows guest logons and turns off the SMB signing requirement.
- Optional skip of the Windows 11 TPM / Secure Boot / RAM / CPU checks (LabConfig) for lab PCs.
- Default menu entry: choose what boots when the menu timer ends; Windows images are listed first and are the automatic default.
- The server starts by itself when the app opens if it was running when the app closed.

### Changed
- UEFI x64 clients now get `snponly.efi` instead of `ipxe.efi`, so USB keyboards keep working in the boot menu (`ipxe.efi` loads its own USB drivers and took the keyboard away).
- The share password is stored encrypted with the OS keychain (Electron `safeStorage`).

### Fixed
- macOS reports `02:00:00:00:00:00` instead of the real MAC to apps: the router setup now uses the real address (from `networksetup`, or the MAC the router sees for this computer), so the DHCP reservation targets the right network card.

## [1.1.0] - 2026-11-18

### Added
- Quick download list: looks up the latest Ubuntu Server, Debian Live, Fedora Workstation and Proxmox VE ISO on the vendor mirrors, with pinned links for Rocky, AlmaLinux, CentOS Stream and Nutanix CE, and one-click download.
- Proxmox VE network boot (ISO streamed as a second initrd).
- Nutanix CE network boot via a shim initrd (experimental, needs about 32 GB RAM; verified in QEMU, not on real hardware).
- NVIDIA Jetson (Orin Nano) installer network boot through a built-in read-only NFSv3 server (experimental; verified in QEMU arm64, not on a real Jetson).
- Raspberry Pi UEFI guide and Jetson network-boot research notes in `docs/`.
- UI regression test (Playwright, skipped if unavailable).

### Changed
- Help text lists all supported image types.
- Releases are immutable: the pipeline refuses to overwrite an existing release and takes the notes from this file.

### Fixed
- Proxy-DHCP replies to loopback clients on macOS (tests hung on macOS CI).
- iPXE wrapped extra initrds in a second cpio header.

## [1.0.0] - 2026-11-18

### Added
- First release: MikroTik setup, ISO library, proxy-DHCP/TFTP/HTTP iPXE boot server, Ubuntu / Debian Live / Fedora / Rocky / AlmaLinux / CentOS Stream images, macOS and Windows installers.
