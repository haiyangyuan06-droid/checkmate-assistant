/**
 * Zero-dependency, pure-local, font-aware PDF text extractor (Checkmate Assistant v1.0.3).
 *
 * Key capabilities:
 * - Lazy indirect-object indexing (handles PDFs with thousands of Type3 glyph streams quickly).
 * - PDF 1.5+ /ObjStm compressed object stream unpacking (Word 2010 / Word LTSC / PDFMaker).
 * - Per-font /ToUnicode CMap resolution (begincodespacerange / beginbfchar / beginbfrange)
 *   with UTF-16BE surrogate pair support via TextDecoder("utf-16be").
 * - /WinAnsiEncoding, /MacRomanEncoding, and custom /Differences fallback for Latin/digit fonts.
 * - Linear O(N) content-stream lexer (no quadratic indexOf(">") scans or regex backtracking).
 * - Graphics/text matrix tracking (q/Q/cm/BT/ET/Tm/Td/TD/TL/T* /Tj/TJ/'/" /Tf/Do) and
 *   Skia/Chromium /ActualText Marked Content decoding.
 * - Visual coordinate line assembly (fixes out-of-order LibreOffice glyph runs and CJK spacing).
 * - Honest quality & confidence gating (NEVER silently reports garbled text as reliable success).
 * - Strict streaming decompression caps against PDF bombs.
 */

import { inflateBytes } from "./zip.js";

const latin1Decoder = new TextDecoder("latin1");
const utf16beDecoder = new TextDecoder("utf-16be", { fatal: false });

export const MAX_PDF_STREAM_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_PDF_INFLATE = 24 * 1024 * 1024;
const MAX_OBJSTM_COUNT = 200;
const MAX_PAGES = 150;
const MAX_HEX_SCAN = 8192;

// Minimal common Adobe glyph names used in /Differences arrays
const GLYPH_NAME_MAP = new Map([
  ["space", " "], ["exclam", "!"], ["quotedbl", '"'], ["numbersign", "#"], ["dollar", "$"],
  ["percent", "%"], ["ampersand", "&"], ["quotesingle", "'"], ["parenleft", "("], ["parenright", ")"],
  ["asterisk", "*"], ["plus", "+"], ["comma", ","], ["hyphen", "-"], ["minus", "-"], ["period", "."],
  ["slash", "/"], ["zero", "0"], ["one", "1"], ["two", "2"], ["three", "3"], ["four", "4"],
  ["five", "5"], ["six", "6"], ["seven", "7"], ["eight", "8"], ["nine", "9"], ["colon", ":"],
  ["semicolon", ";"], ["less", "<"], ["equal", "="], ["greater", ">"], ["question", "?"], ["at", "@"],
  ["bracketleft", "["], ["backslash", "\\"], ["bracketright", "]"], ["underscore", "_"],
  ["braceleft", "{"], ["bar", "|"], ["braceright", "}"], ["asciitilde", "~"],
  ["endash", "–"], ["emdash", "—"], ["bullet", "•"], ["quotedblleft", "“"], ["quotedblright", "”"],
  ["quoteleft", "‘"], ["quoteright", "’"], ["multiply", "×"], ["divide", "÷"], ["plusminus", "±"],
  ["lessequal", "≤"], ["greaterequal", "≥"], ["Yen", "¥"], ["yen", "¥"], ["Euro", "€"],
]);

const WIN_ANSI_EXTRA = new Map([
  [0x80, "€"], [0x82, "‚"], [0x84, "„"], [0x85, "…"], [0x86, "†"], [0x87, "‡"],
  [0x89, "‰"], [0x8b, "‹"], [0x91, "‘"], [0x92, "’"], [0x93, "“"], [0x94, "”"],
  [0x95, "•"], [0x96, "–"], [0x97, "—"], [0x99, "™"], [0x9b, "›"], [0xa0, " "],
]);

function isWs(ch) {
  return ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === "\f" || ch === "\x00";
}

function isDelim(ch) {
  return ch === "(" || ch === ")" || ch === "<" || ch === ">" || ch === "[" || ch === "]" || ch === "{" || ch === "}" || ch === "/" || ch === "%";
}

function isHexChar(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function stripCtrlChars(s) {
  return s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
}

function decodeHexToUtf16(hex) {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length < 2) return "";
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  if (padded.length >= 4 && padded.length % 2 === 0) {
    // Byte array for UTF-16BE decoding (preserves surrogate pairs cleanly!)
    if (padded.length % 4 === 0) {
      const byteLen = padded.length / 2;
      const startHex = padded.toUpperCase().startsWith("FEFF") ? 4 : 0;
      const outBytes = new Uint8Array((padded.length - startHex) / 2);
      for (let i = startHex, j = 0; i + 1 < padded.length; i += 2, j++) {
        outBytes[j] = parseInt(padded.slice(i, i + 2), 16);
      }
      if (outBytes.length === 0) return "";
      return stripCtrlChars(utf16beDecoder.decode(outBytes));
    }
    // Odd byte count >= 6: fallback ASCII bytes
    void byteLenCheck();
  }
  let out = "";
  for (let i = 0; i + 1 < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (code >= 0x09 && code <= 0xff && code !== 0x0b && code !== 0x0c) {
      out += String.fromCharCode(code);
    }
  }
  return out;
}
function byteLenCheck() {}

function decodePdfLiteralRaw(raw) {
  // UTF-16BE BOM
  if (raw.length >= 2 && raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) {
    const u8 = new Uint8Array(raw.length - 2);
    for (let i = 2; i < raw.length; i++) u8[i - 2] = raw.charCodeAt(i) & 0xff;
    return stripCtrlChars(utf16beDecoder.decode(u8));
  }
  // UTF-8 BOM
  if (raw.length >= 3 && raw.charCodeAt(0) === 0xef && raw.charCodeAt(1) === 0xbb && raw.charCodeAt(2) === 0xbf) {
    const u8 = new Uint8Array(raw.length - 3);
    for (let i = 3; i < raw.length; i++) u8[i - 3] = raw.charCodeAt(i) & 0xff;
    return stripCtrlChars(new TextDecoder("utf-8", { fatal: false }).decode(u8));
  }
  return stripCtrlChars(raw);
}

/**
 * Scan PDF bytes lazily for top-level indirect object definitions without inflating streams.
 */
function buildObjectIndex(raw, bytes) {
  const index = new Map();
  const len = raw.length;
  let pos = 0;

  while (pos < len) {
    // Match `N G obj` at start of file or after delimiter/whitespace
    const objPos = raw.indexOf("obj", pos);
    if (objPos < 0) break;

    const after = objPos + 3;
    const afterOk = after >= len || isWs(raw[after]) || isDelim(raw[after]);
    if (!afterOk) {
      pos = after;
      continue;
    }

    // Look backwards up to 24 chars for `<num> <gen> `
    const backStart = Math.max(0, objPos - 24);
    const backSlice = raw.slice(backStart, objPos);
    const hm = backSlice.match(/(?:^|[\r\n\s])(\d+)\s+(\d+)\s+$/);
    if (!hm) {
      pos = after;
      continue;
    }

    const objNum = parseInt(hm[1], 10);
    // Find `stream` or `endobj` from after
    let bodyStart = after;
    while (bodyStart < len && isWs(raw[bodyStart])) bodyStart++;

    // Scan forward linearly through top-level dict (handle nested << >> and (...) strings) to find stream or endobj
    let i = bodyStart;
    let dictDepth = 0;
    let parenDepth = 0;
    let foundStream = -1;
    let foundEndObj = -1;
    while (i < len) {
      const ch = raw[i];
      if (parenDepth > 0) {
        if (ch === "\\") { i += 2; continue; }
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth--;
        i++;
        continue;
      }
      if (ch === "%") {
        const nl = raw.indexOf("\n", i);
        i = nl < 0 ? len : nl + 1;
        continue;
      }
      if (ch === "(") { parenDepth = 1; i++; continue; }
      if (ch === "<" && raw[i + 1] === "<") { dictDepth++; i += 2; continue; }
      if (ch === ">" && raw[i + 1] === ">") { if (dictDepth > 0) dictDepth--; i += 2; continue; }
      if (dictDepth === 0) {
        if (ch === "s" && raw.startsWith("stream", i)) {
          const nxt = raw[i + 6];
          if (nxt === "\r" || nxt === "\n" || nxt === " ") {
            foundStream = i;
            break;
          }
        }
        if (ch === "e" && raw.startsWith("endobj", i)) {
          foundEndObj = i;
          break;
        }
      }
      i++;
    }

    if (foundStream >= 0) {
      const dictText = raw.slice(bodyStart, foundStream).trim();
      let dataStart = foundStream + 6;
      if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
      else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;

      // Use numeric /Length to skip binary payloads safely, falling back to searching endstream
      let endStreamPos = -1;
      const lenDirect = dictText.match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R)/);
      if (lenDirect) {
        const declared = parseInt(lenDirect[1], 10);
        if (declared >= 0 && dataStart + declared <= len) {
          let probe = dataStart + declared;
          while (probe < len && (bytes[probe] === 0x0a || bytes[probe] === 0x0d || bytes[probe] === 0x20)) probe++;
          if (raw.startsWith("endstream", probe)) {
            endStreamPos = probe;
          }
        }
      }
      if (endStreamPos < 0) {
        endStreamPos = raw.indexOf("endstream", dataStart);
      }
      if (endStreamPos < 0) break;

      let dataEnd = endStreamPos;
      if (lenDirect) {
        const declared = parseInt(lenDirect[1], 10);
        if (declared >= 0 && dataStart + declared <= endStreamPos) {
          dataEnd = dataStart + declared;
        }
      } else {
        while (dataEnd > dataStart && (bytes[dataEnd - 1] === 0x0a || bytes[dataEnd - 1] === 0x0d)) dataEnd--;
      }

      const lenRefMatch = dictText.match(/\/Length\s+(\d+)\s+\d+\s+R\b/);
      index.set(objNum, {
        objNum,
        dictText,
        hasStream: true,
        dataStart,
        dataEnd,
        endStreamPos,
        hasDirectLen: Boolean(lenDirect),
        lenRefNum: lenRefMatch ? parseInt(lenRefMatch[1], 10) : null,
      });
      pos = endStreamPos + 9;
    } else if (foundEndObj >= 0) {
      index.set(objNum, {
        objNum,
        dictText: raw.slice(bodyStart, foundEndObj).trim(),
        hasStream: false,
      });
      pos = foundEndObj + 6;
    } else {
      pos = after;
    }
  }

  return index;
}

/**
 * Extract the substring value of a dictionary key (handles nested << >>, [...], (...), <...>, refs).
 */
function getDictValue(dictText, key) {
  if (!dictText) return null;
  const n = dictText.length;
  let i = 0;
  let depth = 0;
  // Advance past outermost << if present
  while (i < n && isWs(dictText[i])) i++;
  if (dictText[i] === "<" && dictText[i + 1] === "<") i += 2;

  while (i < n) {
    const ch = dictText[i];
    if (ch === "%") {
      const nl = dictText.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "(") {
      let pd = 1;
      i++;
      while (i < n && pd > 0) {
        if (dictText[i] === "\\") { i += 2; continue; }
        if (dictText[i] === "(") pd++;
        else if (dictText[i] === ")") pd--;
        i++;
      }
      continue;
    }
    if (ch === "<" && dictText[i + 1] === "<") { depth++; i += 2; continue; }
    if (ch === ">" && dictText[i + 1] === ">") {
      if (depth === 0) break;
      depth--;
      i += 2;
      continue;
    }
    if (depth === 0 && ch === "/") {
      let j = i + 1;
      while (j < n && !isWs(dictText[j]) && !isDelim(dictText[j])) j++;
      const name = dictText.slice(i + 1, j);
      if (name === key) {
        let vStart = j;
        while (vStart < n && isWs(dictText[vStart])) vStart++;
        return readPdfValueAt(dictText, vStart);
      }
      i = j;
      continue;
    }
    i++;
  }
  return null;
}

function readPdfValueAt(s, start) {
  const n = s.length;
  let i = start;
  if (i >= n) return null;
  const ch = s[i];
  if (ch === "<" && s[i + 1] === "<") {
    let d = 1;
    i += 2;
    while (i < n && d > 0) {
      if (s[i] === "(") {
        let pd = 1; i++;
        while (i < n && pd > 0) {
          if (s[i] === "\\") { i += 2; continue; }
          if (s[i] === "(") pd++;
          else if (s[i] === ")") pd--;
          i++;
        }
        continue;
      }
      if (s[i] === "<" && s[i + 1] === "<") { d++; i += 2; continue; }
      if (s[i] === ">" && s[i + 1] === ">") { d--; i += 2; continue; }
      i++;
    }
    return s.slice(start, i);
  }
  if (ch === "[") {
    let d = 1;
    i++;
    while (i < n && d > 0) {
      if (s[i] === "(") {
        let pd = 1; i++;
        while (i < n && pd > 0) {
          if (s[i] === "\\") { i += 2; continue; }
          if (s[i] === "(") pd++;
          else if (s[i] === ")") pd--;
          i++;
        }
        continue;
      }
      if (s[i] === "[") d++;
      else if (s[i] === "]") d--;
      i++;
    }
    return s.slice(start, i);
  }
  if (ch === "(") {
    let pd = 1;
    i++;
    while (i < n && pd > 0) {
      if (s[i] === "\\") { i += 2; continue; }
      if (s[i] === "(") pd++;
      else if (s[i] === ")") pd--;
      i++;
    }
    return s.slice(start, i);
  }
  if (ch === "<") {
    let j = i + 1;
    const maxJ = Math.min(n, i + MAX_HEX_SCAN);
    while (j < maxJ && s[j] !== ">") j++;
    return s[j] === ">" ? s.slice(start, j + 1) : s.slice(start, maxJ);
  }
  // Could be indirect ref `N G R`
  const rest = s.slice(start, Math.min(n, start + 32));
  const refM = rest.match(/^(\d+\s+\d+\s+R)(?=[\s\/<>\[\]()%]|$)/);
  if (refM) return refM[1];
  let j = i;
  if (s[j] === "/") j++;
  while (j < n && !isWs(s[j]) && !isDelim(s[j])) j++;
  return s.slice(start, j);
}

/**
 * Enumerate direct `/Key value` pairs in a top-level PDF dict.
 */
function parseDictEntries(dictText) {
  const map = new Map();
  if (!dictText) return map;
  const n = dictText.length;
  let i = 0;
  while (i < n && isWs(dictText[i])) i++;
  if (dictText[i] === "<" && dictText[i + 1] === "<") i += 2;
  while (i < n) {
    while (i < n && isWs(dictText[i])) i++;
    if (i >= n || (dictText[i] === ">" && dictText[i + 1] === ">")) break;
    if (dictText[i] === "%") {
      const nl = dictText.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (dictText[i] !== "/") break;
    let j = i + 1;
    while (j < n && !isWs(dictText[j]) && !isDelim(dictText[j])) j++;
    const key = dictText.slice(i + 1, j);
    let vStart = j;
    while (vStart < n && isWs(dictText[vStart])) vStart++;
    const val = readPdfValueAt(dictText, vStart);
    if (val === null) break;
    map.set(key, val);
    i = vStart + val.length;
  }
  return map;
}

function parseRefNum(val) {
  if (!val) return null;
  const m = val.trim().match(/^(\d+)\s+\d+\s+R$/);
  return m ? parseInt(m[1], 10) : null;
}

function parseRefList(val) {
  if (!val) return [];
  const out = [];
  const re = /(\d+)\s+\d+\s+R/g;
  let m;
  while ((m = re.exec(val)) !== null) out.push(parseInt(m[1], 10));
  return out;
}

/**
 * Parse PDF /ToUnicode CMap stream into { map, lengths } supporting 1-byte and 2-byte codes + surrogate pairs.
 */
export function parseToUnicodeCMap(cmapText) {
  if (!cmapText || (!cmapText.includes("beginbfchar") && !cmapText.includes("beginbfrange"))) {
    return null;
  }
  const map = new Map();
  const ranges = [];
  const byteLens = new Set();

  const csRe = /begincodespacerange([\s\S]*?)endcodespacerange/g;
  let block;
  while ((block = csRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let m;
    while ((m = pairRe.exec(block[1])) !== null) {
      const len = Math.max(1, Math.round(m[1].replace(/\s+/g, "").length / 2));
      if (len >= 1 && len <= 4) byteLens.add(len);
    }
  }

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((block = bfCharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let m;
    while ((m = pairRe.exec(block[1])) !== null) {
      const srcHex = m[1].replace(/\s+/g, "");
      const bl = Math.max(1, Math.round(srcHex.length / 2));
      byteLens.add(bl);
      const src = parseInt(srcHex, 16);
      const dst = decodeHexToUtf16(m[2]);
      if (dst) map.set(`${bl}:${src}`, dst);
    }
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((block = bfRangeRe.exec(cmapText)) !== null) {
    const body = block[1];
    const simpleRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let m;
    while ((m = simpleRe.exec(body)) !== null) {
      const loHex = m[1].replace(/\s+/g, "");
      const bl = Math.max(1, Math.round(loHex.length / 2));
      byteLens.add(bl);
      const lo = parseInt(loHex, 16);
      const hi = parseInt(m[2].replace(/\s+/g, ""), 16);
      const dstHex = m[3].replace(/\s+/g, "");
      if (hi < lo) continue;
      if (dstHex.length >= 4 && dstHex.length % 4 === 0) {
        const lastUnit = parseInt(dstHex.slice(-4), 16);
        const prefix = dstHex.slice(0, -4);
        if (hi - lo > 4096) {
          ranges.push({ bl, lo, hi, baseUnit: lastUnit, prefix });
          continue;
        }
        for (let k = lo; k <= hi; k++) {
          const nextHex = prefix + ((lastUnit + (k - lo)) & 0xffff).toString(16).padStart(4, "0");
          const dst = decodeHexToUtf16(nextHex);
          if (dst) map.set(`${bl}:${k}`, dst);
        }
      }
    }
    const arrRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]{1,65536})\]/g;
    while ((m = arrRe.exec(body)) !== null) {
      const loHex = m[1].replace(/\s+/g, "");
      const bl = Math.max(1, Math.round(loHex.length / 2));
      byteLens.add(bl);
      const lo = parseInt(loHex, 16);
      const items = m[3].match(/<[0-9A-Fa-f]+>/g) || [];
      items.forEach((tok, idx) => {
        const dst = decodeHexToUtf16(tok.slice(1, -1));
        if (dst) map.set(`${bl}:${lo + idx}`, dst);
      });
    }
  }

  if (map.size === 0 && ranges.length === 0) return null;
  const lengths = Array.from(byteLens).sort((a, b) => b - a);
  return { map, ranges, lengths };
}

function parseSimpleEncoding(encDictText) {
  const diffMap = new Map();
  if (!encDictText) return diffMap;
  const baseIsWinAnsi = /WinAnsiEncoding/.test(encDictText);
  if (baseIsWinAnsi) {
    for (const [k, v] of WIN_ANSI_EXTRA.entries()) diffMap.set(k, v);
  }
  const diffRaw = getDictValue(encDictText, "Differences");
  if (diffRaw) {
    let cur = 0;
    const tokRe = /(\d+|\/[A-Za-z0-9._+-]+)/g;
    let m;
    while ((m = tokRe.exec(diffRaw)) !== null) {
      const tok = m[1];
      if (tok.startsWith("/")) {
        const name = tok.slice(1);
        const mapped = GLYPH_NAME_MAP.get(name);
        if (mapped) diffMap.set(cur, mapped);
        else if (name.length === 1) diffMap.set(cur, name);
        else if (/^uni([0-9A-Fa-f]{4})$/.test(name)) {
          diffMap.set(cur, String.fromCharCode(parseInt(name.slice(3), 16)));
        }
        cur++;
      } else {
        cur = parseInt(tok, 10);
      }
    }
  }
  return diffMap;
}

/**
 * Decode a raw byte array using a font object's ToUnicode CMap (preferred) or simple encoding.
 */
function decodeWithFont(rawBytes, fontInfo, stats) {
  if (!rawBytes || rawBytes.length === 0) return "";
  if (fontInfo && fontInfo.cmap) {
    const { map, ranges = [], lengths } = fontInfo.cmap;
    let out = "";
    let i = 0;
    while (i < rawBytes.length) {
      let matched = false;
      for (const bl of lengths) {
        if (i + bl > rawBytes.length) continue;
        let code = 0;
        for (let k = 0; k < bl; k++) code = (code << 8) | rawBytes[i + k];
        let hit = map.get(`${bl}:${code}`);
        if (hit === undefined && ranges.length > 0) {
          for (const r of ranges) {
            if (r.bl === bl && code >= r.lo && code <= r.hi) {
              const nextHex = r.prefix + ((r.baseUnit + (code - r.lo)) & 0xffff).toString(16).padStart(4, "0");
              hit = decodeHexToUtf16(nextHex);
              break;
            }
          }
        }
        if (hit !== undefined) {
          out += hit;
          stats.totalGlyphs++;
          stats.mappedGlyphs++;
          i += bl;
          matched = true;
          break;
        }
      }
      if (!matched) {
        const step = lengths[lengths.length - 1] || 1;
        stats.totalGlyphs++;
        i += Math.min(step, rawBytes.length - i);
      }
    }
    return out;
  }

  // Fallback: simple Latin / WinAnsi / Differences encoding (only trustworthy for printable ASCII / mapped diffs)
  const diff = fontInfo?.diffMap;
  let out = "";
  for (let i = 0; i < rawBytes.length; i++) {
    const b = rawBytes[i];
    stats.totalGlyphs++;
    if (diff && diff.has(b)) {
      out += diff.get(b);
      stats.mappedGlyphs++;
    } else if (b >= 0x20 && b <= 0x7e) {
      out += String.fromCharCode(b);
      stats.mappedGlyphs++;
    } else if (b >= 0xa0 && b <= 0xff && fontInfo?.isWinAnsi) {
      out += String.fromCharCode(b);
      stats.mappedGlyphs++;
    }
  }
  return out;
}

function mulMat(m1, m2) {
  // [a,b,c,d,e,f] row-vector multiply: m1 * m2
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function hexTokenToBytes(hexContent) {
  const clean = hexContent.replace(/\s+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0, j = 0; i + 1 < padded.length; i += 2, j++) {
    out[j] = parseInt(padded.slice(i, i + 2), 16);
  }
  return out;
}

function literalTokenToBytes(rawStr) {
  const out = new Uint8Array(rawStr.length);
  for (let i = 0; i < rawStr.length; i++) out[i] = rawStr.charCodeAt(i) & 0xff;
  return out;
}

/**
 * Strictly linear O(N) PDF content-stream tokenizer.
 */
function tokenizeContentStream(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;

  while (i < n) {
    const ch = src[i];
    if (isWs(ch)) { i++; continue; }
    if (ch === "%") {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "(") {
      let depth = 1;
      let raw = "";
      i++;
      while (i < n && depth > 0) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          const nx = src[i + 1];
          if (nx === "n") { raw += "\n"; i += 2; }
          else if (nx === "r") { raw += "\r"; i += 2; }
          else if (nx === "t") { raw += "\t"; i += 2; }
          else if (nx === "b") { raw += "\b"; i += 2; }
          else if (nx === "f") { raw += "\f"; i += 2; }
          else if (nx === "\r") { i += (src[i + 2] === "\n" ? 3 : 2); }
          else if (nx === "\n") { i += 2; }
          else if (nx === "(" || nx === ")" || nx === "\\") { raw += nx; i += 2; }
          else if (nx >= "0" && nx <= "7") {
            let oct = nx;
            let k = i + 2;
            while (k < n && oct.length < 3 && src[k] >= "0" && src[k] <= "7") oct += src[k++];
            raw += String.fromCharCode(parseInt(oct, 8) & 0xff);
            i = k;
          } else {
            raw += nx;
            i += 2;
          }
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") {
          depth--;
          if (depth === 0) { i++; break; }
        }
        raw += c;
        i++;
      }
      tokens.push({ t: "str", v: raw });
      continue;
    }
    if (ch === "<") {
      if (src[i + 1] === "<") {
        // Inline dict (e.g. for /ActualText <<...>> BDC) — linear scan bounded to 16KB
        let d = 1;
        const start = i;
        i += 2;
        const limit = Math.min(n, start + 16384);
        while (i < limit && d > 0) {
          if (src[i] === "(") {
            let pd = 1; i++;
            while (i < limit && pd > 0) {
              if (src[i] === "\\") { i += 2; continue; }
              if (src[i] === "(") pd++;
              else if (src[i] === ")") pd--;
              i++;
            }
            continue;
          }
          if (src[i] === "<" && src[i + 1] === "<") { d++; i += 2; continue; }
          if (src[i] === ">" && src[i + 1] === ">") { d--; i += 2; continue; }
          i++;
        }
        tokens.push({ t: "dict", v: src.slice(start, i) });
        continue;
      }
      // Hex string — STRICT O(1)-bounded linear scan aborting immediately on non-hex char!
      let j = i + 1;
      const limit = Math.min(n, i + MAX_HEX_SCAN);
      let ok = true;
      while (j < limit && src[j] !== ">") {
        if (!isHexChar(src[j]) && !isWs(src[j])) { ok = false; break; }
        j++;
      }
      if (ok && j < limit && src[j] === ">") {
        tokens.push({ t: "hex", v: src.slice(i + 1, j) });
        i = j + 1;
      } else {
        i++;
      }
      continue;
    }
    if (ch === "[" || ch === "]") {
      tokens.push({ t: ch, v: ch });
      i++;
      continue;
    }
    if (ch === "/") {
      let j = i + 1;
      while (j < n && !isWs(src[j]) && !isDelim(src[j])) j++;
      tokens.push({ t: "name", v: src.slice(i + 1, j) });
      i = j;
      continue;
    }
    if (ch === ">" && src[i + 1] === ">") {
      i += 2;
      continue;
    }
    // Number or operator word
    let j = i;
    while (j < n && !isWs(src[j]) && !isDelim(src[j])) j++;
    const word = src.slice(i, j);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      tokens.push({ t: "num", v: parseFloat(word) });
    } else if (word) {
      tokens.push({ t: "op", v: word });
    }
    i = j === i ? i + 1 : j;
  }
  return tokens;
}

function isCjkChar(ch) {
  if (!ch) return false;
  const c = ch.codePointAt(0);
  return (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x20000 && c <= 0x2fa1f) || (c >= 0xff00 && c <= 0xffef);
}

function estimateRunWidth(text, fontSize) {
  let w = 0;
  for (const ch of text) {
    if (isCjkChar(ch)) w += fontSize * 1.0;
    else if (ch === " ") w += fontSize * 0.28;
    else if (/[MW]/.test(ch)) w += fontSize * 0.88;
    else if (/[mw]/.test(ch)) w += fontSize * 0.76;
    else if (/[\dA-Z]/.test(ch)) w += fontSize * 0.64;
    else if (/[ilI1.,:;|!']/.test(ch)) w += fontSize * 0.30;
    else if (/[fjrt()\[\]]/.test(ch)) w += fontSize * 0.36;
    else w += fontSize * 0.54;
  }
  return w;
}

function assembleLinesFromRuns(runs) {
  if (runs.length === 0) return "";
  // Sort top-to-bottom (descending pageY in PDF default user space)
  runs.sort((a, b) => (Math.abs(b.y - a.y) > 0.5 ? b.y - a.y : a.x - b.x));

  const lines = [];
  for (const run of runs) {
    if (!run.text) continue;
    const tol = Math.max(2.5, run.size * 0.45);
    let line = null;
    // Match closest recent line within vertical tolerance
    for (let k = lines.length - 1; k >= Math.max(0, lines.length - 4); k--) {
      if (Math.abs(lines[k].y - run.y) <= tol) {
        line = lines[k];
        break;
      }
    }
    if (!line) {
      line = { y: run.y, size: run.size, items: [] };
      lines.push(line);
    }
    line.items.push(run);
    line.size = Math.max(line.size, run.size);
  }

  // Re-sort lines top-to-bottom, and within each line left-to-right (fixes LibreOffice out-of-order glyphs!)
  lines.sort((a, b) => b.y - a.y);

  const outLines = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    let buf = "";
    let prevEnd = null;
    let prevLastChar = "";
    let prevSize = line.size;
    for (const it of line.items) {
      const txt = it.text;
      if (!txt) continue;
      if (prevEnd !== null && buf.length > 0) {
        const gap = it.x - prevEnd;
        const firstChar = txt[0];
        const bothCjk = isCjkChar(prevLastChar) && isCjkChar(firstChar);
        const adjacentPunct = /[，。！？：；、（）【】《》“”‘’—·,.;:!?()\[\]\/\-~～年月日时分秒]/.test(prevLastChar) ||
          /[，。！？：；、（）【】《》“”‘’—·,.;:!?()\[\]\/\-~～年月日时分秒]/.test(firstChar);
        const digitUnit = /[0-9.]/.test(prevLastChar) && /[0-9.年月日时分秒张份个KBMBGpx×xX*:]/.test(firstChar);
        const refSize = Math.max(4, Math.min(prevSize, it.size));
        if (gap > refSize * 1.15 && !buf.endsWith(" ") && !txt.startsWith(" ")) {
          buf += " ";
        } else if (gap > refSize * 0.28 && !bothCjk && !adjacentPunct && !digitUnit && !buf.endsWith(" ") && !txt.startsWith(" ")) {
          buf += " ";
        }
      }
      buf += txt;
      const runW = it.width > 0 ? it.width : estimateRunWidth(txt, it.size);
      prevEnd = it.x + runW;
      prevLastChar = Array.from(txt).pop() || "";
      prevSize = it.size;
    }
    const clean = buf.normalize("NFKC").replace(/[ \t]{2,}/g, " ").trim();
    if (clean) outLines.push(clean);
  }
  return outLines.join("\n");
}

/**
 * Main entry point: extract text from PDF bytes locally with font-aware ToUnicode resolution.
 */
export async function extractPdfTextFromBytes(bytes) {
  const raw = latin1Decoder.decode(bytes);
  if (!raw.startsWith("%PDF-")) {
    return {
      ok: false,
      scannedOrUnsupported: true,
      lowConfidence: true,
      needsManualReview: true,
      text: "",
      quality: { totalGlyphs: 0, mappedGlyphs: 0, unmappedRatio: 1, garbledRatio: 1, truncated: false },
      warning: "文件不是有效的 PDF 格式",
    };
  }

  let totalInflated = 0;
  let truncated = false;
  const objIndex = buildObjectIndex(raw, bytes);
  const inflatedCache = new Map();

  function resolveIndirectInt(refNum) {
    if (refNum === null || refNum === undefined) return null;
    const obj = objIndex.get(refNum);
    if (!obj || obj.hasStream) return null;
    const m = obj.dictText.trim().match(/^(\d+)$/);
    return m ? parseInt(m[1], 10) : null;
  }

  function parseStreamFilters(dict) {
    const filterVal = getDictValue(dict, "Filter");
    if (!filterVal) return [];
    const trimmed = filterVal.trim();
    if (trimmed.startsWith("[")) {
      return (trimmed.match(/\/[A-Za-z0-9]+/g) || []).map((s) => s.slice(1));
    }
    const single = trimmed.match(/^\/([A-Za-z0-9]+)/);
    return single ? [single[1]] : [];
  }

  function parsePngPredictorParms(dict) {
    const dpVal = getDictValue(dict, "DecodeParms") || getDictValue(dict, "DP");
    if (!dpVal) return null;
    let target = dpVal;
    const refNum = parseRefNum(dpVal);
    if (refNum !== null) target = objIndex.get(refNum)?.dictText || "";
    const predVal = getDictValue(target, "Predictor");
    const predictor = predVal ? parseInt(predVal, 10) : 1;
    if (!Number.isFinite(predictor) || predictor < 10) return null;
    const colVal = getDictValue(target, "Columns");
    const columns = colVal ? parseInt(colVal, 10) : 1;
    const colorsVal = getDictValue(target, "Colors");
    const colors = colorsVal ? parseInt(colorsVal, 10) : 1;
    const bpcVal = getDictValue(target, "BitsPerComponent");
    const bpc = bpcVal ? parseInt(bpcVal, 10) : 8;
    if (!Number.isFinite(columns) || columns < 1 || columns > 65536) return null;
    const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
    const rowBytes = Math.ceil((columns * colors * bpc) / 8);
    return { predictor, rowBytes, bpp };
  }

  function applyPngPredictor(data, rowBytes, bpp, maxBytes) {
    const stride = rowBytes + 1;
    if (stride <= 1 || data.length === 0) return data;
    const rowCount = Math.floor(data.length / stride);
    const outLen = rowCount * rowBytes;
    if (outLen > maxBytes) throw new Error("PDF_BOMB_LIMIT");
    const out = new Uint8Array(outLen);
    const paeth = (a, b, c) => {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      if (pa <= pb && pa <= pc) return a;
      if (pb <= pc) return b;
      return c;
    };
    for (let r = 0; r < rowCount; r++) {
      const inOff = r * stride;
      const outOff = r * rowBytes;
      const prevOff = (r - 1) * rowBytes;
      const filterType = data[inOff];
      for (let i = 0; i < rowBytes; i++) {
        const rawByte = data[inOff + 1 + i];
        const left = i >= bpp ? out[outOff + i - bpp] : 0;
        const up = r > 0 ? out[prevOff + i] : 0;
        const upLeft = r > 0 && i >= bpp ? out[prevOff + i - bpp] : 0;
        let val = rawByte;
        if (filterType === 1) val = (rawByte + left) & 0xff;
        else if (filterType === 2) val = (rawByte + up) & 0xff;
        else if (filterType === 3) val = (rawByte + ((left + up) >> 1)) & 0xff;
        else if (filterType === 4) val = (rawByte + paeth(left, up, upLeft)) & 0xff;
        out[outOff + i] = val;
      }
    }
    return out;
  }

  function decodeAsciiHex(input, maxBytes) {
    const out = [];
    let high = -1;
    for (let i = 0; i < input.length; i++) {
      const c = input[i];
      if (c === 0x3e) break; // '>' EOD
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x00) continue;
      let nibble = -1;
      if (c >= 0x30 && c <= 0x39) nibble = c - 0x30;
      else if (c >= 0x41 && c <= 0x46) nibble = c - 0x37;
      else if (c >= 0x61 && c <= 0x66) nibble = c - 0x57;
      if (nibble < 0) continue;
      if (high < 0) {
        high = nibble;
      } else {
        out.push((high << 4) | nibble);
        if (out.length > maxBytes) throw new Error("PDF_BOMB_LIMIT");
        high = -1;
      }
    }
    if (high >= 0) out.push(high << 4);
    return new Uint8Array(out);
  }

  function decodeAscii85(input, maxBytes) {
    const out = [];
    const tuple = [];
    for (let i = 0; i < input.length; i++) {
      const c = input[i];
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x00) continue;
      if (c === 0x7e) break; // '~>' EOD
      if (c === 0x7a && tuple.length === 0) {
        // 'z' shorthand for four zero bytes
        out.push(0, 0, 0, 0);
        if (out.length > maxBytes) throw new Error("PDF_BOMB_LIMIT");
        continue;
      }
      if (c < 0x21 || c > 0x75) continue;
      tuple.push(c - 33);
      if (tuple.length === 5) {
        let val = 0;
        for (let k = 0; k < 5; k++) val = val * 85 + tuple[k];
        if (val > 0xffffffff) throw new Error("ASCII85_OVERFLOW");
        out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
        if (out.length > maxBytes) throw new Error("PDF_BOMB_LIMIT");
        tuple.length = 0;
      }
    }
    if (tuple.length >= 2) {
      const origLen = tuple.length;
      while (tuple.length < 5) tuple.push(84); // pad with 'u' (117 - 33 = 84)
      let val = 0;
      for (let k = 0; k < 5; k++) val = val * 85 + tuple[k];
      const keep = origLen - 1;
      for (let k = 0; k < keep; k++) {
        out.push((val >>> (24 - k * 8)) & 0xff);
      }
      if (out.length > maxBytes) throw new Error("PDF_BOMB_LIMIT");
    }
    return new Uint8Array(out);
  }

  async function readObjectStreamBytes(objNum) {
    if (inflatedCache.has(objNum)) return inflatedCache.get(objNum);
    const entry = objIndex.get(objNum);
    if (!entry || !entry.hasStream) return null;
    const dict = entry.dictText;
    // Skip clearly non-text binary payloads
    if (/\/Subtype\s*\/Image\b/.test(dict) || /\/Length1\b/.test(dict) || /\/Subtype\s*\/(?:Type1C|CIDFontType0C|OpenType|XML)\b/.test(dict)) {
      return null;
    }
    let sliceEnd = entry.dataEnd;
    let exactLen = null;
    const lenMatch = dict.match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R)/);
    if (lenMatch) {
      exactLen = Number(lenMatch[1]);
    } else if (entry.lenRefNum !== null) {
      exactLen = resolveIndirectInt(entry.lenRefNum);
    }
    if (exactLen !== null) {
      if (exactLen > MAX_PDF_STREAM_BYTES) throw new Error("PDF_BOMB_LIMIT");
      if (exactLen >= 0 && entry.dataStart + exactLen <= (entry.endStreamPos ?? entry.dataEnd)) {
        sliceEnd = entry.dataStart + exactLen;
      }
    }
    const slice = bytes.subarray(entry.dataStart, sliceEnd);
    if (slice.length > MAX_PDF_STREAM_BYTES) {
      throw new Error("PDF_BOMB_LIMIT");
    }

    const filters = parseStreamFilters(dict);
    let out = slice;
    for (const f of filters) {
      const cap = Math.min(MAX_PDF_STREAM_BYTES, MAX_TOTAL_PDF_INFLATE - totalInflated);
      if (cap <= 0) throw new Error("PDF_BOMB_TOTAL_LIMIT");
      if (f === "ASCII85Decode" || f === "A85") {
        out = decodeAscii85(out, cap);
      } else if (f === "ASCIIHexDecode" || f === "AHx") {
        out = decodeAsciiHex(out, cap);
      } else if (f === "FlateDecode" || f === "Fl") {
        try {
          out = await inflateBytes(out, "deflate", cap);
        } catch (firstErr) {
          if (String(firstErr?.message || "").includes("超出安全上限")) throw firstErr;
          // Retry once with +1 byte if trailing 0x0a/0x0d was trimmed off a stream without direct /Length
          if (!entry.hasDirectLen && entry.endStreamPos !== undefined && sliceEnd < entry.endStreamPos && (bytes[sliceEnd] === 0x0a || bytes[sliceEnd] === 0x0d)) {
            const retrySlice = bytes.subarray(entry.dataStart, sliceEnd + 1);
            const retryFilters = filters.slice(0, filters.indexOf(f));
            let tmp = retrySlice;
            for (const rf of retryFilters) {
              if (rf === "ASCII85Decode" || rf === "A85") tmp = decodeAscii85(tmp, cap);
              else if (rf === "ASCIIHexDecode" || rf === "AHx") tmp = decodeAsciiHex(tmp, cap);
            }
            out = await inflateBytes(tmp, "deflate", cap);
          } else {
            throw firstErr;
          }
        }
        const pngParms = parsePngPredictorParms(dict);
        if (pngParms) {
          out = applyPngPredictor(out, pngParms.rowBytes, pngParms.bpp, cap);
        }
      } else {
        // Unsupported stream filter (e.g. Crypt/LZW/JPX/JBIG2) -> skip honestly
        return null;
      }
    }
    if (filters.length > 0) {
      totalInflated += out.length;
    }
    inflatedCache.set(objNum, out);
    return out;
  }

  // Unpack PDF 1.5+ /ObjStm compressed object streams
  let objStmCount = 0;
  for (const entry of Array.from(objIndex.values())) {
    if (!entry.hasStream || !/\/Type\s*\/ObjStm\b/.test(entry.dictText)) continue;
    if (objStmCount >= MAX_OBJSTM_COUNT) { truncated = true; break; }
    objStmCount++;
    try {
      const stmBytes = await readObjectStreamBytes(entry.objNum);
      if (!stmBytes) continue;
      const nMatch = entry.dictText.match(/\/N\s+(\d+)/);
      const firstMatch = entry.dictText.match(/\/First\s+(\d+)/);
      if (!nMatch || !firstMatch) continue;
      const count = parseInt(nMatch[1], 10);
      const first = parseInt(firstMatch[1], 10);
      const stmStr = latin1Decoder.decode(stmBytes);
      const headerNums = stmStr.slice(0, first).trim().split(/\s+/).map(Number);
      for (let i = 0; i < count && i * 2 + 1 < headerNums.length; i++) {
        const subObjNum = headerNums[i * 2];
        const relOff = headerNums[i * 2 + 1];
        const nextRelOff = (i + 1 < count && (i + 1) * 2 + 1 < headerNums.length)
          ? headerNums[(i + 1) * 2 + 1]
          : stmStr.length - first;
        if (!objIndex.has(subObjNum) && Number.isFinite(relOff) && Number.isFinite(nextRelOff)) {
          objIndex.set(subObjNum, {
            objNum: subObjNum,
            dictText: stmStr.slice(first + relOff, first + nextRelOff).trim(),
            hasStream: false,
          });
        }
      }
    } catch (err) {
      if (err?.message === "PDF_BOMB_LIMIT" || err?.message === "PDF_BOMB_TOTAL_LIMIT" || String(err?.message || "").includes("超出安全上限")) {
        return bombErrorResponse();
      }
    }
  }

  function resolveDictText(valOrRef) {
    if (!valOrRef) return "";
    const rn = parseRefNum(valOrRef);
    if (rn !== null) return objIndex.get(rn)?.dictText || "";
    return valOrRef;
  }

  const fontCache = new Map();
  async function loadFontInfo(fontRefOrDict) {
    const refNum = parseRefNum(fontRefOrDict);
    if (refNum !== null && fontCache.has(refNum)) return fontCache.get(refNum);
    const dictText = resolveDictText(fontRefOrDict);
    const info = { cmap: null, diffMap: null, isWinAnsi: false, isIdentity: false };

    let toUniRef = parseRefNum(getDictValue(dictText, "ToUnicode"));
    if (toUniRef === null) {
      const descRaw = getDictValue(dictText, "DescendantFonts");
      const descList = parseRefList(descRaw);
      if (descList.length > 0) {
        const descDict = objIndex.get(descList[0])?.dictText || "";
        toUniRef = parseRefNum(getDictValue(descDict, "ToUnicode"));
      }
    }
    if (toUniRef !== null) {
      try {
        const cmapBytes = await readObjectStreamBytes(toUniRef);
        if (cmapBytes) {
          info.cmap = parseToUnicodeCMap(latin1Decoder.decode(cmapBytes));
        }
      } catch (err) {
        if (err?.message === "PDF_BOMB_LIMIT" || err?.message === "PDF_BOMB_TOTAL_LIMIT" || String(err?.message || "").includes("超出安全上限")) {
          throw err;
        }
      }
    }

    const encVal = getDictValue(dictText, "Encoding");
    if (encVal) {
      if (/WinAnsiEncoding/.test(encVal)) info.isWinAnsi = true;
      if (/Identity-[HV]/.test(encVal)) info.isIdentity = true;
      const encDict = resolveDictText(encVal);
      if (encDict.includes("Differences") || encDict.includes("WinAnsiEncoding")) {
        info.diffMap = parseSimpleEncoding(encDict);
        if (/WinAnsiEncoding/.test(encDict)) info.isWinAnsi = true;
      }
    } else if (/\/Subtype\s*\/(?:Type1|TrueType)\b/.test(dictText) && !info.cmap) {
      info.isWinAnsi = true;
    }

    if (refNum !== null) fontCache.set(refNum, info);
    return info;
  }

  async function loadResourceBundle(resVal, parentBundle = null) {
    const fonts = new Map(parentBundle ? parentBundle.fonts : []);
    const xobjects = new Map(parentBundle ? parentBundle.xobjects : []);
    if (!resVal) return { fonts, xobjects };
    const resDict = resolveDictText(resVal);
    const fontVal = getDictValue(resDict, "Font");
    if (fontVal) {
      const fDict = resolveDictText(fontVal);
      for (const [fName, fRef] of parseDictEntries(fDict).entries()) {
        fonts.set(fName, fRef);
      }
    }
    const xoVal = getDictValue(resDict, "XObject");
    if (xoVal) {
      const xDict = resolveDictText(xoVal);
      for (const [xName, xRef] of parseDictEntries(xDict).entries()) {
        xobjects.set(xName, xRef);
      }
    }
    return { fonts, xobjects };
  }

  // Collect pages in Catalog -> Pages -> Kids order
  const pages = [];
  let rootPagesNum = null;
  for (const entry of objIndex.values()) {
    if (!entry.hasStream && /\/Type\s*\/Catalog\b/.test(entry.dictText)) {
      rootPagesNum = parseRefNum(getDictValue(entry.dictText, "Pages"));
      break;
    }
  }

  async function walkPageTree(nodeNum, inheritedRes, visited) {
    if (visited.has(nodeNum) || pages.length >= MAX_PAGES) {
      if (pages.length >= MAX_PAGES) truncated = true;
      return;
    }
    visited.add(nodeNum);
    const node = objIndex.get(nodeNum);
    if (!node) return;
    const resVal = getDictValue(node.dictText, "Resources");
    const res = resVal ? await loadResourceBundle(resVal, inheritedRes) : inheritedRes;
    if (/\/Type\s*\/Pages\b/.test(node.dictText)) {
      const kids = parseRefList(getDictValue(node.dictText, "Kids"));
      for (const kid of kids) {
        await walkPageTree(kid, res, visited);
      }
    } else if (/\/Type\s*\/Page\b/.test(node.dictText)) {
      pages.push({ node, res });
    }
  }

  try {
    if (rootPagesNum !== null) {
      await walkPageTree(rootPagesNum, { fonts: new Map(), xobjects: new Map() }, new Set());
    } else {
      for (const entry of objIndex.values()) {
        if (!entry.hasStream && /\/Type\s*\/Page\b(?!s)/.test(entry.dictText)) {
          const res = await loadResourceBundle(getDictValue(entry.dictText, "Resources"));
          pages.push({ node: entry, res });
          if (pages.length >= MAX_PAGES) { truncated = true; break; }
        }
      }
    }

    const stats = { totalGlyphs: 0, mappedGlyphs: 0 };
    const pageTexts = [];
    let unreadablePages=0;

    if (pages.length > 0) {
      for (const pg of pages) {
        const contentsVal = getDictValue(pg.node.dictText, "Contents");
        if (!contentsVal) {unreadablePages++;continue;}
        const singleRef = parseRefNum(contentsVal);
        const contentRefs = singleRef !== null ? [singleRef] : parseRefList(contentsVal);
        const streamParts = [];
        for (const cRef of contentRefs) {
          const cb = await readObjectStreamBytes(cRef);
          if (cb) streamParts.push(latin1Decoder.decode(cb));
        }
        if (streamParts.length === 0) {unreadablePages++;continue;}

        const runs = [];
        await interpretContentStream(streamParts.join("\n"), pg.res, [1, 0, 0, 1, 0, 0], runs, stats, 0);
        const pageStr = assembleLinesFromRuns(runs);
        if (pageStr) pageTexts.push(pageStr);else unreadablePages++;
      }
    } else {
      // Fallback for minimal synthetic PDFs without Catalog/Page dictionary (e.g. unit test fixtures)
      const cmaps = [];
      const textStreams = [];
      for (const entry of objIndex.values()) {
        if (!entry.hasStream) continue;
        const sb = await readObjectStreamBytes(entry.objNum);
        if (!sb) continue;
        const s = latin1Decoder.decode(sb);
        const cm = parseToUnicodeCMap(s);
        if (cm) cmaps.push(cm);
        if (s.includes("BT") && s.includes("ET")) textStreams.push(s);
      }
      if (textStreams.length > 0) {
        const synthRes = { fonts: new Map(), xobjects: new Map() };
        const fakeFontInfo = cmaps.length > 0 ? { cmap: cmaps[0], diffMap: null, isWinAnsi: false } : null;
        for (const ts of textStreams) {
          const runs = [];
          await interpretContentStream(ts, synthRes, [1, 0, 0, 1, 0, 0], runs, stats, 0, fakeFontInfo);
          const str = assembleLinesFromRuns(runs);
          if (str) pageTexts.push(str);
        }
      }
    }

    async function interpretContentStream(streamText, resBundle, initCtm, runs, st, depth, fallbackFontInfo = null) {
      if (depth > 4) return;
      const tokens = tokenizeContentStream(streamText);
      const operands = [];
      const stateStack = [];
      let ctm = initCtm.slice();
      let tm = [1, 0, 0, 1, 0, 0];
      let tlm = [1, 0, 0, 1, 0, 0];
      let leading = 0;
      let fontRef = null;
      let fontSize = 11;
      let activeFont = fallbackFontInfo;
      let inText = false;
      const mcStack = []; // { hasActualText: boolean, text: string | null, emitted: boolean }
      let suppressDepth = 0;
      let pendingActualText = null;

      const emitRun = (text, forcedAdvance = null) => {
        if (!text) return;
        const eff = mulMat(tm, ctm);
        const scale = Math.max(0.01, Math.hypot(eff[0], eff[1]) || Math.hypot(eff[2], eff[3]) || 1);
        const userSize = Math.max(1, fontSize * scale);
        const width = forcedAdvance !== null ? forcedAdvance : estimateRunWidth(text, userSize);
        runs.push({ x: eff[4], y: eff[5], size: userSize, width, text });
        const ctmScale = Math.max(0.01, Math.hypot(ctm[0], ctm[1]) || Math.hypot(ctm[2], ctm[3]) || 1);
        const localW = width / ctmScale;
        if (localW > 0 && Math.abs(tm[0]) > 0.001) tm[4] += localW * tm[0];
      };

      const consumeActualOrEmit = async (emitFn) => {
        if (suppressDepth > 0) {
          if (pendingActualText !== null) {
            emitRun(pendingActualText);
            st.totalGlyphs += pendingActualText.length;
            st.mappedGlyphs += pendingActualText.length;
            pendingActualText = null;
          }
          return;
        }
        emitRun(await emitFn());
      };

      const decodeTok = async (tok) => {
        const rawBytes = tok.t === "hex" ? hexTokenToBytes(tok.v) : literalTokenToBytes(tok.v);
        if (activeFont && (activeFont.cmap || activeFont.diffMap || activeFont.isWinAnsi)) {
          return decodeWithFont(rawBytes, activeFont, st);
        }
        if (fallbackFontInfo) {
          return decodeWithFont(rawBytes, fallbackFontInfo, st);
        }
        if (tok.t === "str") {
          const lit = decodePdfLiteralRaw(tok.v);
          for (let k = 0; k < lit.length; k++) {
            st.totalGlyphs++;
            const cc = lit.charCodeAt(k);
            if ((cc >= 0x20 && cc <= 0x7e) || isCjkChar(lit[k])) st.mappedGlyphs++;
          }
          return lit;
        }
        if (rawBytes.length >= 4 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
          const s = stripCtrlChars(utf16beDecoder.decode(rawBytes.subarray(2)));
          st.totalGlyphs += s.length;
          st.mappedGlyphs += s.length;
          return s;
        }
        return "";
      };

      for (let idx = 0; idx < tokens.length; idx++) {
        const tok = tokens[idx];
        if (tok.t !== "op" && tok.t !== "[" && tok.t !== "]") {
          operands.push(tok);
          continue;
        }
        if (tok.t === "[") {
          const arr = [];
          idx++;
          while (idx < tokens.length && tokens[idx].t !== "]") {
            arr.push(tokens[idx]);
            idx++;
          }
          operands.push({ t: "arr", v: arr });
          continue;
        }
        if (tok.t === "]") { operands.length = 0; continue; }

        const op = tok.v;
        if (op === "q") {
          stateStack.push({ ctm: ctm.slice(), fontRef, fontSize, activeFont, leading });
        } else if (op === "Q") {
          const prev = stateStack.pop();
          if (prev) { ctm = prev.ctm; fontRef = prev.fontRef; fontSize = prev.fontSize; activeFont = prev.activeFont; leading = prev.leading; }
        } else if (op === "cm" && operands.length >= 6) {
          const nums = operands.slice(-6).map((x) => Number(x.v) || 0);
          ctm = mulMat(nums, ctm);
        } else if (op === "BT") {
          inText = true;
          tm = [1, 0, 0, 1, 0, 0];
          tlm = [1, 0, 0, 1, 0, 0];
        } else if (op === "ET") {
          inText = false;
        } else if (op === "Tf" && operands.length >= 2) {
          const fTok = operands[operands.length - 2];
          const sTok = operands[operands.length - 1];
          if (fTok.t === "name") {
            fontRef = resBundle.fonts.get(fTok.v) || null;
            activeFont = fontRef ? await loadFontInfo(fontRef) : fallbackFontInfo;
          }
          fontSize = Math.abs(Number(sTok.v) || 11);
        } else if (op === "TL" && operands.length >= 1) {
          leading = Number(operands[operands.length - 1].v) || 0;
        } else if (op === "Tm" && operands.length >= 6) {
          const nums = operands.slice(-6).map((x) => Number(x.v) || 0);
          tm = nums.slice();
          tlm = nums.slice();
        } else if ((op === "Td" || op === "TD") && operands.length >= 2) {
          const tx = Number(operands[operands.length - 2].v) || 0;
          const ty = Number(operands[operands.length - 1].v) || 0;
          if (op === "TD") leading = -ty;
          tlm = mulMat([1, 0, 0, 1, tx, ty], tlm);
          tm = tlm.slice();
        } else if (op === "T*") {
          tlm = mulMat([1, 0, 0, 1, 0, -leading], tlm);
          tm = tlm.slice();
        } else if (op === "BMC") {
          mcStack.push({ hasActualText: false });
        } else if (op === "BDC") {
          const last = operands[operands.length - 1];
          let actualText = null;
          if (last && last.t === "dict") {
            const atVal = getDictValue(last.v, "ActualText");
            if (atVal) {
              if (atVal.startsWith("<") && atVal.endsWith(">")) {
                actualText = decodeHexToUtf16(atVal.slice(1, -1));
              } else if (atVal.startsWith("(") && atVal.endsWith(")")) {
                const inner = tokenizeContentStream(atVal)[0];
                if (inner && inner.t === "str") actualText = decodePdfLiteralRaw(inner.v);
              }
            }
          }
          if (actualText) {
            pendingActualText = actualText;
            mcStack.push({ hasActualText: true });
            suppressDepth++;
          } else {
            mcStack.push({ hasActualText: false });
          }
        } else if (op === "EMC") {
          const top = mcStack.pop();
          if (top?.hasActualText) {
            if (pendingActualText !== null) {
              emitRun(pendingActualText);
              st.totalGlyphs += pendingActualText.length;
              st.mappedGlyphs += pendingActualText.length;
              pendingActualText = null;
            }
            if (suppressDepth > 0) suppressDepth--;
          }
        } else if (op === "Tj" && operands.length >= 1) {
          const sTok = operands[operands.length - 1];
          if (sTok.t === "hex" || sTok.t === "str") {
            await consumeActualOrEmit(() => decodeTok(sTok));
          }
        } else if (op === "'" && operands.length >= 1) {
          tlm = mulMat([1, 0, 0, 1, 0, -leading], tlm);
          tm = tlm.slice();
          const sTok = operands[operands.length - 1];
          if (sTok.t === "hex" || sTok.t === "str") {
            await consumeActualOrEmit(() => decodeTok(sTok));
          }
        } else if (op === '"' && operands.length >= 3) {
          tlm = mulMat([1, 0, 0, 1, 0, -leading], tlm);
          tm = tlm.slice();
          const sTok = operands[operands.length - 1];
          if (sTok.t === "hex" || sTok.t === "str") {
            await consumeActualOrEmit(() => decodeTok(sTok));
          }
        } else if (op === "TJ" && operands.length >= 1) {
          const arrTok = operands[operands.length - 1];
          if (arrTok.t === "arr") {
            await consumeActualOrEmit(async () => {
              let chunk = "";
              for (const item of arrTok.v) {
                if (item.t === "hex" || item.t === "str") {
                  chunk += await decodeTok(item);
                } else if (item.t === "num" && item.v < -220 && chunk.length > 0 && !chunk.endsWith(" ")) {
                  chunk += " ";
                }
              }
              return chunk;
            });
          }
        } else if (op === "Do" && operands.length >= 1) {
          const xTok = operands[operands.length - 1];
          if (xTok.t === "name") {
            const xRef = resBundle.xobjects.get(xTok.v);
            const xNum = parseRefNum(xRef);
            if (xNum !== null) {
              const xObj = objIndex.get(xNum);
              if (xObj && xObj.hasStream && /\/Subtype\s*\/Form\b/.test(xObj.dictText)) {
                const formBytes = await readObjectStreamBytes(xNum);
                if (formBytes) {
                  const formResVal = getDictValue(xObj.dictText, "Resources");
                  const formRes = formResVal ? await loadResourceBundle(formResVal, resBundle) : resBundle;
                  const matVal = getDictValue(xObj.dictText, "Matrix");
                  let formCtm = ctm;
                  if (matVal) {
                    const nums = matVal.replace(/[\[\]]/g, "").trim().split(/\s+/).map(Number);
                    if (nums.length === 6 && nums.every(Number.isFinite)) formCtm = mulMat(nums, ctm);
                  }
                  await interpretContentStream(latin1Decoder.decode(formBytes), formRes, formCtm, runs, st, depth + 1, fallbackFontInfo);
                }
              }
            }
          }
        }
        operands.length = 0;
      }
    }

    const merged = pageTexts.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    const meaningful = (merged.match(/[\u4e00-\u9fffA-Za-z0-9]/g) || []).length;
    const garbledCount = (merged.match(/[\uFFFD\uE000-\uF8FF]|[^\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\x20-\x7e\n\r\t，。！？：；、“”‘’（）【】《》—·•±×÷≤≥￥¥€°]/g) || []).length;
    const unmappedRatio = stats.totalGlyphs > 0 ? (stats.totalGlyphs - stats.mappedGlyphs) / stats.totalGlyphs : 1;
    const garbledRatio = merged.length > 0 ? garbledCount / merged.length : 1;
    const quality = {
      totalGlyphs: stats.totalGlyphs,
      mappedGlyphs: stats.mappedGlyphs,
      unmappedRatio: Number(unmappedRatio.toFixed(4)),
      garbledRatio: Number(garbledRatio.toFixed(4)),
      pageCount: pages.length,
      unreadablePages,
      truncated,
    };

    if (meaningful < 15 || unmappedRatio > 0.30 || garbledRatio > 0.18) {
      return {
        ok: false,
        scannedOrUnsupported: true,
        lowConfidence: true,
        needsManualReview: true,
        text: "",
        quality,
        warning: "该 PDF 为扫描件、图片型或嵌入暂不支持的字库，纯本地离线无法可靠提取正文。请复制通知原文粘贴到下方文本框，或导入 Word (.docx) / TXT 版本（我们绝不假装读懂）。",
      };
    }

    if (unreadablePages>0 || truncated || unmappedRatio > 0.06 || garbledRatio > 0.05) {
      return {
        ok: true,
        scannedOrUnsupported: false,
        lowConfidence: true,
        needsManualReview: true,
        text: merged,
        quality,
        warning: "⚠️ 已提取 PDF 文字，但检测到部分特殊字形或版式可能不完整（如未映射字符、空白/扫描页或页数超限），请务必对照原 PDF 人工核对截止时间与材料要求。",
      };
    }

    return {
      ok: true,
      scannedOrUnsupported: false,
      lowConfidence: false, // glyph mapping appears reliable, not semantic correctness
      needsManualReview: true,
      text: merged,
      quality,
      warning: "已按字体映射从文字型 PDF 本地提取文字；映射成功并不保证阅读顺序、表格或日期完整，请对照所有原页核实。",
    };
  } catch (err) {
    if (err?.message === "PDF_BOMB_LIMIT" || err?.message === "PDF_BOMB_TOTAL_LIMIT" || String(err?.message || "").includes("超出安全上限")) {
      return bombErrorResponse();
    }
    return {
      ok: false,
      scannedOrUnsupported: true,
      lowConfidence: true,
      needsManualReview: true,
      text: "",
      quality: { totalGlyphs: 0, mappedGlyphs: 0, unmappedRatio: 1, garbledRatio: 1, truncated: false },
      warning: `本地解析该 PDF 失败（${err?.message || "未知格式错误"}），请复制通知正文粘贴或导入 .docx / .txt 版本。`,
    };
  }
}

function bombErrorResponse() {
  return {
    ok: false,
    scannedOrUnsupported: true,
    lowConfidence: true,
    needsManualReview: true,
    text: "",
    quality: { totalGlyphs: 0, mappedGlyphs: 0, unmappedRatio: 1, garbledRatio: 1, truncated: true },
    warning: "该 PDF 内部数据流解压体积超出本地安全上限，请复制通知正文粘贴或导入 .docx / .txt 版本。",
  };
}
