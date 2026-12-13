'use strict';
// Minimal read-only UDF reader (UDF 1.02 – 2.01, type-1 partition maps).
// Windows ISOs keep their real files in UDF; the ISO 9660 part only holds a README.
// Same interface as IsoImage: lookup(), list(), readDir(), readFile(), createReadStream().

const fs = require('fs');
const { Readable } = require('stream');

const SECTOR = 2048;

function hasUdf(fd) {
  const b = Buffer.alloc(SECTOR);
  for (let s = 16; s < 32; s++) {
    if (fs.readSync(fd, b, 0, SECTOR, s * SECTOR) < SECTOR) break;
    const id = b.toString('latin1', 1, 6);
    if (id === 'NSR02' || id === 'NSR03') return true;
    if (id === 'TEA01') break;
  }
  return false;
}

function dstring(buf) {
  // OSTA compressed unicode, last byte = used length
  if (!buf.length) return '';
  const used = buf[buf.length - 1];
  return osta(buf.subarray(0, used));
}

function osta(buf) {
  if (!buf.length) return '';
  const comp = buf[0];
  const body = buf.subarray(1);
  if (comp === 8) return body.toString('latin1');
  if (comp === 16) {
    const sw = Buffer.from(body);
    for (let i = 0; i + 1 < sw.length; i += 2) [sw[i], sw[i + 1]] = [sw[i + 1], sw[i]];
    return sw.toString('utf16le');
  }
  return body.toString('latin1');
}

class UdfImage {
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, 'r');
    this.size = fs.fstatSync(this.fd).size;
    this.mode = 'udf';
    this.dirCache = new Map();
    this._mount();
  }

  close() {
    if (this.fd != null) fs.closeSync(this.fd);
    this.fd = null;
  }

  _read(pos, len) {
    const b = Buffer.alloc(len);
    const n = fs.readSync(this.fd, b, 0, len, pos);
    return n === len ? b : b.subarray(0, n);
  }
  _sector(n, count = 1) {
    return this._read(n * SECTOR, count * SECTOR);
  }

  _mount() {
    const avdp = this._sector(256);
    if (avdp.readUInt16LE(0) !== 2) throw new Error('No UDF anchor at sector 256');
    const vdsLen = avdp.readUInt32LE(16);
    const vdsLoc = avdp.readUInt32LE(20);
    const parts = new Map();
    let lvd = null;
    for (let i = 0; i < Math.ceil(vdsLen / SECTOR); i++) {
      const d = this._sector(vdsLoc + i);
      const tag = d.readUInt16LE(0);
      if (tag === 5) parts.set(d.readUInt16LE(22), { start: d.readUInt32LE(188), length: d.readUInt32LE(192) });
      else if (tag === 6 && !lvd) lvd = d;
      else if (tag === 8) break; // terminating descriptor
    }
    if (!lvd) throw new Error('UDF logical volume descriptor not found');
    if (lvd.readUInt32LE(212) !== SECTOR) throw new Error('Unsupported UDF block size');
    this.volumeId = dstring(lvd.subarray(84, 212)).trim();

    // partition maps: only type 1 (physical) supported
    const nMaps = lvd.readUInt32LE(268);
    this.partMap = [];
    let off = 440;
    for (let i = 0; i < nMaps; i++) {
      const type = lvd[off];
      const len = lvd[off + 1];
      if (type !== 1) throw new Error('UDF metadata/virtual partitions are not supported');
      const p = parts.get(lvd.readUInt16LE(off + 4));
      if (!p) throw new Error('UDF partition missing');
      this.partMap.push(p);
      off += len;
    }

    const fsdLbn = lvd.readUInt32LE(252);
    const fsdRef = lvd.readUInt16LE(256);
    const fsd = this._sector(this._abs(fsdRef, fsdLbn));
    if (fsd.readUInt16LE(0) !== 256) throw new Error('UDF file set descriptor not found');
    const rootLbn = fsd.readUInt32LE(404);
    const rootRef = fsd.readUInt16LE(408);
    this.root = this._entry('', rootRef, rootLbn);
  }

  _abs(ref, lbn) {
    const p = this.partMap[ref] || this.partMap[0];
    return p.start + lbn;
  }

  // Read a File Entry / Extended File Entry and return { isDir, size, extents | embedded }
  _entry(name, ref, lbn) {
    const fe = this._sector(this._abs(ref, lbn));
    const tag = fe.readUInt16LE(0);
    let lea, lad, adStart;
    if (tag === 261) {
      lea = fe.readUInt32LE(168);
      lad = fe.readUInt32LE(172);
      adStart = 176 + lea;
    } else if (tag === 266) {
      lea = fe.readUInt32LE(208);
      lad = fe.readUInt32LE(212);
      adStart = 216 + lea;
    } else throw new Error(`Bad UDF file entry (tag ${tag}) for "${name}"`);
    const fileType = fe[27];
    const adType = fe.readUInt16LE(34) & 7;
    const size = Number(fe.readBigUInt64LE(56));
    const entry = { name, isDir: fileType === 4, size, extents: [] };
    if (adType === 3) {
      entry.embedded = Buffer.from(fe.subarray(adStart, adStart + lad));
      return entry;
    }
    let ads = fe.subarray(adStart, adStart + lad);
    let guard = 0;
    while (ads && ads.length) {
      let next = null;
      const step = adType === 0 ? 8 : adType === 1 ? 16 : 20;
      for (let i = 0; i + step <= ads.length; i += step) {
        const raw = ads.readUInt32LE(i);
        const len = raw & 0x3fffffff;
        const kind = raw >>> 30;
        if (len === 0) break;
        // short_ad: len,lbn | long_ad: len,lbn,partref | ext_ad: len,recLen,infoLen,lbn,partref
        const lbnx = adType === 2 ? ads.readUInt32LE(i + 12) : ads.readUInt32LE(i + 4);
        const pref = adType === 1 ? ads.readUInt16LE(i + 8) : adType === 2 ? ads.readUInt16LE(i + 16) : ref;
        if (kind === 3) {
          // continuation: next block of allocation descriptors
          const blk = this._sector(this._abs(pref, lbnx));
          next = blk.subarray(24, 24 + blk.readUInt32LE(20));
          break;
        }
        entry.extents.push({ pos: this._abs(pref, lbnx) * SECTOR, len, sparse: kind !== 0 });
      }
      ads = next;
      if (++guard > 10000) break;
    }
    return entry;
  }

  _readEntryData(entry, start, len) {
    if (entry.embedded) return entry.embedded.subarray(start, start + len);
    const out = Buffer.alloc(len);
    let base = 0;
    let filled = 0;
    for (const ext of entry.extents) {
      const s0 = Math.max(start, base);
      const s1 = Math.min(start + len, base + ext.len);
      if (s0 < s1) {
        if (!ext.sparse) fs.readSync(this.fd, out, s0 - start, s1 - s0, ext.pos + (s0 - base));
        filled += s1 - s0;
      }
      base += ext.len;
      if (base >= start + len) break;
    }
    return out.subarray(0, Math.min(len, Math.max(0, entry.size - start)));
  }

  readDir(dir) {
    const key = dir.extents.length ? dir.extents[0].pos : `emb:${dir.name}`;
    if (this.dirCache.has(key)) return this.dirCache.get(key);
    const data = this._readEntryData(dir, 0, dir.size);
    const out = [];
    for (let off = 0; off + 38 <= data.length; ) {
      if (data.readUInt16LE(off) !== 257) break;
      const chars = data[off + 18];
      const lfi = data[off + 19];
      const lbn = data.readUInt32LE(off + 24);
      const ref = data.readUInt16LE(off + 28);
      const liu = data.readUInt16LE(off + 36);
      const nameBuf = data.subarray(off + 38 + liu, off + 38 + liu + lfi);
      off += (38 + liu + lfi + 3) & ~3;
      if (chars & 0x08) continue; // parent
      if (chars & 0x04) continue; // deleted
      const name = osta(nameBuf);
      try {
        const e = this._entry(name, ref, lbn);
        e.isDir = e.isDir || !!(chars & 0x02);
        out.push(e);
      } catch {
        /* skip unreadable entry */
      }
    }
    this.dirCache.set(key, out);
    return out;
  }

  lookup(p) {
    const parts = p.split('/').filter(Boolean);
    let cur = this.root;
    for (const part of parts) {
      if (!cur.isDir) return null;
      const entries = this.readDir(cur);
      const next = entries.find((e) => e.name === part) || entries.find((e) => e.name.toLowerCase() === part.toLowerCase());
      if (!next) return null;
      cur = next;
    }
    return cur;
  }

  list(p) {
    const d = this.lookup(p);
    if (!d || !d.isDir) return [];
    return this.readDir(d).map((e) => ({ name: e.name, isDir: e.isDir, size: e.size }));
  }

  readFile(p, max = 1024 * 1024) {
    const e = this.lookup(p);
    if (!e || e.isDir) return null;
    return this._readEntryData(e, 0, Math.min(e.size, max));
  }

  /** Walk every file: yields { path, entry } (used to copy the ISO to a share folder). */
  *walk(dir = this.root, prefix = '') {
    for (const e of this.readDir(dir)) {
      const p = `${prefix}/${e.name}`;
      if (e.isDir) {
        yield { path: p, entry: e };
        yield* this.walk(e, p);
      } else yield { path: p, entry: e };
    }
  }

  createReadStream(entry, start = 0, end = entry.size - 1) {
    if (entry.embedded) return Readable.from([entry.embedded.subarray(start, end + 1)]);
    const fd = fs.openSync(this.file, 'r');
    const segs = [];
    let base = 0;
    for (const ext of entry.extents) {
      const s0 = Math.max(start, base);
      const s1 = Math.min(end, base + ext.len - 1, entry.size - 1);
      if (s0 <= s1) segs.push({ pos: ext.pos + (s0 - base), len: s1 - s0 + 1, sparse: ext.sparse });
      base += ext.len;
    }
    let i = 0;
    const CHUNK = 256 * 1024;
    return new Readable({
      read() {
        if (i >= segs.length) return this.push(null);
        const s = segs[i];
        const n = Math.min(CHUNK, s.len);
        const buf = Buffer.alloc(n);
        const done = (got) => {
          s.pos += got;
          s.len -= got;
          if (s.len <= 0) i++;
          this.push(got === n ? buf : buf.subarray(0, got));
        };
        if (s.sparse) return done(n);
        fs.read(fd, buf, 0, n, s.pos, (err, got) => (err ? this.destroy(err) : done(got)));
      },
      destroy(err, cb) {
        fs.close(fd, () => cb(err));
      },
    });
  }
}

module.exports = { UdfImage, hasUdf };
