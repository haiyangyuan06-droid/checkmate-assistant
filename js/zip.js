/**
 * Zero-dependency PKZIP writer & reader with full UTF-8 Chinese filename support (flag 0x0800).
 * Works identically in browsers (WeChat / Safari / Chrome) and Node.js 22 tests.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosTime, dosDate };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Sanitize an archive entry path to prevent path traversal or invalid OS characters.
 */
const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9]|LPT[0-9])$/i;
const HIDDEN_BIDI_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export function sanitizeArchivePath(rawPath) {
  return String(rawPath || "unnamed")
    .replace(HIDDEN_BIDI_RE, "")
    .replace(/\\/g, "/")
    .split("/")
    .map((seg) => {
      let clean = seg
        .trim()
        .replace(/[<>:"|?*\x00-\x1f\x7f]/g, "_")
        .replace(/\s+\./g, ".")
        .replace(/[. ]+$/, "");
      if (!clean || clean === "." || clean === "..") return "";
      if (clean.length > 120) {
        const dot = clean.lastIndexOf(".");
        if (dot > 0 && clean.length - dot <= 16) {
          const ext = clean.slice(dot);
          clean = clean.slice(0, 120 - ext.length) + ext;
        } else {
          clean = clean.slice(0, 120);
        }
      }
      const stem = clean.split(".")[0].trim().replace(/[. ]+$/, "").normalize("NFKC");
      if (WINDOWS_RESERVED_RE.test(stem)) clean = `_${clean}`;
      return clean;
    })
    .filter(Boolean)
    .join("/");
}

/**
 * Build a standard PKZIP archive (STORE method with UTF-8 flag 0x0800).
 * Guaranteed valid on Windows Explorer, macOS Archive Utility, Android, and Python zipfile.
 * Deduplicates entries AFTER path sanitization so colliding names never overwrite each other.
 *
 * @param {Array<{path: string, data: Uint8Array, lastModified?: Date}>} entries
 * @returns {Uint8Array}
 */
export function buildZipBytes(entries) {
  const normalized = [];
  const seenDirs = new Set();
  const seenFiles = new Set();

  for (const entry of entries) {
    let cleanPath = sanitizeArchivePath(entry.path);
    if (!cleanPath) continue;

    if (seenFiles.has(cleanPath.toLowerCase())) {
      const slash = cleanPath.lastIndexOf("/");
      const dir = slash >= 0 ? cleanPath.slice(0, slash + 1) : "";
      const base = slash >= 0 ? cleanPath.slice(slash + 1) : cleanPath;
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : "";
      let n = 2;
      while (seenFiles.has(`${dir}${stem}_${n}${ext}`.toLowerCase())) n++;
      cleanPath = `${dir}${stem}_${n}${ext}`;
    }
    seenFiles.add(cleanPath.toLowerCase());

    // Emit explicit directory entries for nested folders so all unzip tools display folders cleanly
    const parts = cleanPath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dirPath = parts.slice(0, i).join("/") + "/";
      if (!seenDirs.has(dirPath)) {
        seenDirs.add(dirPath);
        normalized.push({
          path: dirPath,
          data: new Uint8Array(0),
          isDir: true,
          lastModified: entry.lastModified || new Date(),
        });
      }
    }

    const bytes = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data || 0);
    normalized.push({
      path: cleanPath,
      data: bytes,
      isDir: false,
      lastModified: entry.lastModified || new Date(),
    });
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of normalized) {
    const nameBytes = textEncoder.encode(item.path);
    const crc = crc32(item.data);
    const size = item.data.length;
    const { dosTime, dosDate } = toDosTimeDate(item.lastModified);

    // Local file header (30 bytes + filename)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true);         // version needed 2.0
    lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
    lv.setUint16(8, 0, true);          // method 0 = STORE (maximum compatibility + already-compressed JPEG/PDF)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, item.data);

    // Central directory header (46 bytes + filename)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true);         // version made by
    cv.setUint16(6, 20, true);         // version needed
    cv.setUint16(8, 0x0800, true);     // UTF-8 flag
    cv.setUint16(10, 0, true);         // method STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, item.isDir ? 0x10 : 0, true); // external attrs
    cv.setUint32(42, offset, true);    // local header offset
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.length + size;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, normalized.length, true);
  ev.setUint16(10, normalized.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  out.set(eocd, cursor);
  return out;
}

/**
 * Inflate raw or zlib-wrapped DEFLATE bytes using native Web DecompressionStream (supported in modern browsers & Node 22).
 */
export async function inflateBytes(compressed, format = "deflate-raw", maxOutputBytes = 16 * 1024 * 1024) {
  if (typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(compressed).then(() => writer.close()).catch(() => {});
    const chunks = [];
    let total = 0;
    const reader = ds.readable.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxOutputBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("压缩包或数据流解压体积超出安全上限");
      }
      chunks.push(value);
    }
    await writePromise;
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.length;
    }
    return merged;
  }
  throw new Error("当前浏览器环境不支持原生解压流");
}

/**
 * Read entries from a standard ZIP archive with decompression-bomb protection
 * and optional selective path filtering (used for local .docx reading without any CDN).
 *
 * @param {Uint8Array} bytes
 * @param {{ onlyPaths?: Set<string>|Array<string>|null, maxEntries?: number, maxEntryBytes?: number, maxTotalBytes?: number }} [opts]
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function readZipEntries(bytes, opts = {}) {
  const {
    onlyPaths = null,
    maxEntries = 256,
    maxEntryBytes = 16 * 1024 * 1024,
    maxTotalBytes = 32 * 1024 * 1024,
  } = opts;
  const allowSet = onlyPaths ? new Set(onlyPaths) : null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory signature (0x06054b50) scanning backward up to 64KB
  const minPos = Math.max(0, bytes.length - 65557);
  let eocdPos = -1;
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error("不是有效的 ZIP / DOCX 压缩文件");
  }

  const entryCount = view.getUint16(eocdPos + 10, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const result = new Map();
  let totalOut = 0;

  let ptr = cdOffset;
  const limit = Math.min(entryCount, maxEntries);
  if (entryCount > maxEntries) {
    result.truncated = true;
    result.totalEntries = entryCount;
    result.maxEntries = maxEntries;
  } else {
    result.truncated = false;
  }
  for (let idx = 0; idx < limit; idx++) {
    if (ptr + 46 > bytes.length || view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const uncompSize = view.getUint32(ptr + 24, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);

    if (ptr + 46 + nameLen > bytes.length) break;
    const name = textDecoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (allowSet && !allowSet.has(name)) continue;

    if (compSize > maxEntryBytes || (uncompSize !== 0xffffffff && uncompSize > maxEntryBytes)) {
      throw new Error("压缩包内文件体积超出安全上限，已中止解压");
    }
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) continue;

    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > bytes.length) continue;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    const remaining = maxTotalBytes - totalOut;
    if (remaining <= 0) {
      throw new Error("压缩包总解压体积超出安全上限，已中止解压");
    }
    const cap = Math.min(maxEntryBytes, remaining);

    if (method === 0) {
      if (rawSlice.length > cap) {
        throw new Error("压缩包内文件体积超出安全上限，已中止解压");
      }
      totalOut += rawSlice.length;
      result.set(name, rawSlice);
    } else if (method === 8) {
      const inflated = await inflateBytes(rawSlice, "deflate-raw", cap);
      totalOut += inflated.length;
      if (totalOut > maxTotalBytes) {
        throw new Error("压缩包总解压体积超出安全上限，已中止解压");
      }
      result.set(name, inflated);
    }
  }

  return result;
}
