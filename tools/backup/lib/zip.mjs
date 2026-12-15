// A small zip reader with no dependencies beyond Node itself, so the pull tool runs anywhere Node 18+ is installed.
// It reads one entry at a time (never the whole archive), which keeps memory use to about the size of one file.
// Handles what the app's backup parts contain: stored and deflated entries, no encryption, archives under 4 GB.
import { openSync, readSync, closeSync, fstatSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

/** @typedef {{ name: string, method: number, compressedSize: number, size: number, crc32: number, offset: number }} ZipEntry */
/** @typedef {{ size: number, read: (offset: number, length: number) => Buffer, close: () => void }} ZipSource */

/** @param {string} file @returns {ZipSource} */
export function fileSource(file) {
  const fd = openSync(file, "r");
  return {
    size: fstatSync(fd).size,
    read(offset, length) {
      const buf = Buffer.allocUnsafe(length);
      let got = 0;
      while (got < length) {
        const n = readSync(fd, buf, got, length - got, offset + got);
        if (n <= 0) throw new Error(`${file}: unexpected end of file (it may be cut off; download it again)`);
        got += n;
      }
      return buf;
    },
    close() { closeSync(fd); },
  };
}

/** @param {Uint8Array} bytes @returns {ZipSource} */
export function bufferSource(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    size: buf.length,
    read(offset, length) {
      if (offset < 0 || offset + length > buf.length) throw new Error("unexpected end of zip (it may be cut off)");
      return buf.subarray(offset, offset + length);
    },
    close() {},
  };
}

/**
 * Read the list of entries from the end of the archive. A zip that was cut off mid-download has no list and fails here.
 * @param {ZipSource} src @returns {ZipEntry[]}
 */
export function listEntries(src) {
  if (src.size < 22) throw new Error("not a zip file, or it was cut off");
  const tailLen = Math.min(src.size, 22 + 65535);
  const tail = src.read(src.size - tailLen, tailLen);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { at = i; break; }
  if (at < 0) throw new Error("not a complete zip file (the end is missing; download it again)");
  const count = tail.readUInt16LE(at + 10), dirSize = tail.readUInt32LE(at + 12), dirOffset = tail.readUInt32LE(at + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw new Error("zip64 archives are not supported by this reader");
  const dir = src.read(dirOffset, dirSize);
  /** @type {ZipEntry[]} */
  const out = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (dir.readUInt32LE(p) !== 0x02014b50) throw new Error("zip directory is damaged");
    const method = dir.readUInt16LE(p + 10), crc32 = dir.readUInt32LE(p + 16), compressedSize = dir.readUInt32LE(p + 20), size = dir.readUInt32LE(p + 24);
    const nameLen = dir.readUInt16LE(p + 28), extraLen = dir.readUInt16LE(p + 30), commentLen = dir.readUInt16LE(p + 32), offset = dir.readUInt32LE(p + 42);
    const name = dir.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    out.push({ name, method, compressedSize, size, crc32, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** One entry's bytes, decompressed. @param {ZipSource} src @param {ZipEntry} e @returns {Buffer} */
export function readEntry(src, e) {
  const head = src.read(e.offset, 30);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`zip entry ${e.name} is damaged`);
  const start = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const raw = e.compressedSize ? src.read(start, e.compressedSize) : Buffer.alloc(0);
  if (e.method === 0) return raw;
  if (e.method === 8) {
    const out = inflateRawSync(raw);
    if (out.length !== e.size) throw new Error(`zip entry ${e.name} is damaged (wrong length after unpacking)`);
    return out;
  }
  throw new Error(`zip entry ${e.name} uses a compression method this reader does not know (${e.method})`);
}

/** Open a zip and look entries up by name. @param {ZipSource} src */
export function openZip(src) {
  const entries = listEntries(src);
  const byName = new Map(entries.map((e) => [e.name, e]));
  return {
    entries,
    has: (/** @type {string} */ name) => byName.has(name),
    /** @param {string} name @returns {Buffer} */
    read(name) { const e = byName.get(name); if (!e) throw new Error(`the zip has no entry called ${name}`); return readEntry(src, e); },
    close: () => src.close(),
  };
}
