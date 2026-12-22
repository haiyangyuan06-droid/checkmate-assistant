/**
 * Local, privacy-first document & image reader/processor.
 * - TXT / MD / CSV: direct UTF-8 read
 * - DOCX: unpacks word/document.xml locally via pure-JS ZIP reader
 * - PDF: best-effort local text stream extraction; explicitly warns on scanned / CID-font PDFs (NEVER fakes success!)
 * - Images: reads true naturalWidth x naturalHeight + non-destructive local resize & JPEG compression
 */

import { inflateBytes, readZipEntries } from "./zip.js";

const textDecoder = new TextDecoder("utf-8", { fatal: false });
const latin1Decoder = new TextDecoder("latin1");

export function getExtension(filename = "") {
  const idx = filename.lastIndexOf(".");
  if (idx < 0 || idx === filename.length - 1) return "";
  return filename.slice(idx + 1).toLowerCase();
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

/**
 * Extract readable plain text from a .docx Uint8Array locally.
 */
export async function extractDocxTextFromBytes(bytes) {
  const entries = await readZipEntries(bytes);
  const docXmlBytes = entries.get("word/document.xml");
  if (!docXmlBytes) {
    throw new Error("DOCX 文件内未找到 word/document.xml 正文内容");
  }
  const xml = textDecoder.decode(docXmlBytes);
  // Preserve paragraph, line break, and table cell separation
  const normalized = xml
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<w:br\b[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<\/w:tc>/g, "  ")
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<[^>]+>/g, "");

  return decodeXmlEntities(normalized)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodePdfLiteralString(raw) {
  // Handle UTF-16BE BOM (\xFE\xFF)
  if (raw.length >= 2 && raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < raw.length; i += 2) {
      out += String.fromCharCode((raw.charCodeAt(i) << 8) | raw.charCodeAt(i + 1));
    }
    return out;
  }
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

function extractPdfStringsFromStream(streamText) {
  const pieces = [];
  // Extract Tj / TJ text operator string literals
  const literalRe = /\((?:\\.|[^\\()])*\)/g;
  let m;
  while ((m = literalRe.exec(streamText)) !== null) {
    const inner = m[0].slice(1, -1);
    const decoded = decodePdfLiteralString(inner);
    if (decoded.trim()) pieces.push(decoded);
  }
  // Extract UTF-16BE hex strings <FEFF...>
  const hexRe = /<([0-9A-Fa-f]{8,})>/g;
  while ((m = hexRe.exec(streamText)) !== null) {
    const hex = m[1];
    if (hex.toUpperCase().startsWith("FEFF") && hex.length % 4 === 0) {
      let out = "";
      for (let i = 4; i < hex.length; i += 4) {
        out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
      }
      if (out.trim()) pieces.push(out);
    }
  }
  return pieces.join(" ");
}

/**
 * Best-effort local PDF text extraction.
 * Honestly flags scanned / image-only / CID-subset PDFs rather than silently returning garbled text.
 */
export async function extractPdfTextFromBytes(bytes) {
  const raw = latin1Decoder.decode(bytes);
  if (!raw.startsWith("%PDF-")) {
    return { ok: false, scannedOrUnsupported: true, text: "", warning: "文件不是有效的 PDF 格式" };
  }

  const collected = [];
  let streamPos = 0;
  let streamCount = 0;

  while (streamPos < raw.length && streamCount < 120) {
    const sIdx = raw.indexOf("stream", streamPos);
    if (sIdx < 0) break;
    const eIdx = raw.indexOf("endstream", sIdx + 6);
    if (eIdx < 0) break;
    streamCount++;

    const dictWindow = raw.slice(Math.max(0, sIdx - 320), sIdx);
    const isImage = /\/Subtype\s*\/Image\b/.test(dictWindow);
    const isFlate = /\/FlateDecode\b/.test(dictWindow);

    let dataStart = sIdx + 6;
    if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
    else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;

    let dataEnd = eIdx;
    while (dataEnd > dataStart && (bytes[dataEnd - 1] === 0x0a || bytes[dataEnd - 1] === 0x0d)) {
      dataEnd--;
    }

    if (!isImage && dataEnd > dataStart) {
      const slice = bytes.subarray(dataStart, dataEnd);
      try {
        let decodedBytes = slice;
        if (isFlate) {
          decodedBytes = await inflateBytes(slice, "deflate");
        }
        const streamStr = latin1Decoder.decode(decodedBytes);
        if (streamStr.includes("BT") && streamStr.includes("ET")) {
          const text = extractPdfStringsFromStream(streamStr);
          if (text.trim()) collected.push(text);
        }
      } catch {
        // Ignore streams with unsupported filters (e.g. JBIG2, CCITT, custom encrypted streams)
      }
    }
    streamPos = eIdx + 9;
  }

  const merged = collected.join("\n").replace(/\s{2,}/g, " ").trim();
  // Count meaningful CJK or alphanumeric characters to detect CID-garbled or image-only PDFs
  const meaningful = (merged.match(/[\u4e00-\u9fffA-Za-z0-9]/g) || []).length;
  const garbledRatio = merged.length > 0 ? ((merged.match(/[^\u4e00-\u9fff\x20-\x7e\n\r\t，。！？：；、“”‘’（）【】《》—·]/g) || []).length / merged.length) : 1;

  if (meaningful < 25 || garbledRatio > 0.25) {
    return {
      ok: false,
      scannedOrUnsupported: true,
      text: "",
      warning: "该 PDF 为扫描件、图片型或嵌入自定义字库，纯本地离线无法准确提取正文。请复制通知原文粘贴到下方文本框，或导入 Word (.docx) / TXT 版本（我们绝不假装读懂）。",
    };
  }

  return {
    ok: true,
    scannedOrUnsupported: false,
    text: merged,
    warning: "已从文字型 PDF 本地提取正文，请快速扫一眼下方规则确认无漏字。",
  };
}

/**
 * Read a user-imported notice file locally in the browser.
 */
export async function readNoticeFile(file) {
  const ext = getExtension(file.name);
  if (ext === "txt" || ext === "md" || ext === "csv" || file.type.startsWith("text/")) {
    const text = (await file.text()).trim();
    return { ok: Boolean(text), text, fileName: file.name, kind: "text", warning: text ? "" : "文件内容为空" };
  }

  if (ext === "docx") {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const text = await extractDocxTextFromBytes(buf);
      return {
        ok: Boolean(text),
        text,
        fileName: file.name,
        kind: "docx",
        warning: text ? "" : "未在 DOCX 中提取到文字，可能是纯图片文档，请手动粘贴通知内容。",
      };
    } catch (err) {
      return {
        ok: false,
        text: "",
        fileName: file.name,
        kind: "docx",
        warning: `本地解析 DOCX 失败（${err.message}），请复制通知正文粘贴。`,
      };
    }
  }

  if (ext === "doc") {
    return {
      ok: false,
      text: "",
      fileName: file.name,
      kind: "doc",
      warning: "旧版二进制 .doc 格式暂不支持纯浏览器离线解析，请另存为 .docx 或直接复制文字粘贴进来。",
    };
  }

  if (ext === "pdf") {
    const buf = new Uint8Array(await file.arrayBuffer());
    const res = await extractPdfTextFromBytes(buf);
    return { ...res, fileName: file.name, kind: "pdf" };
  }

  if (["jpg", "jpeg", "png", "webp", "heic", "bmp"].includes(ext) || file.type.startsWith("image/")) {
    return {
      ok: false,
      scannedOrUnsupported: true,
      text: "",
      fileName: file.name,
      kind: "image",
      warning: "你导入的是通知截图：为保证隐私不把图片传到陌生云端，纯离线版暂不内置 OCR 识字。小技巧：在微信或手机相册里长按截图点「提取文字」，复制后粘贴到下方输入框，1 秒就能生成检查清单。",
    };
  }

  return {
    ok: false,
    text: "",
    fileName: file.name,
    kind: "unknown",
    warning: `暂不支持离线解析 .${ext || "未知"} 通知文件，请直接复制通知文字粘贴。`,
  };
}

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif", "bmp"]);

export function isImageFileName(name = "", mime = "") {
  return IMAGE_EXTS.has(getExtension(name)) || String(mime).startsWith("image/");
}

/**
 * Inspect real local file metadata (byte size, extension, and true pixel width x height for images).
 */
export async function inspectLocalFile(file) {
  const ext = getExtension(file.name);
  const isImage = isImageFileName(file.name, file.type);
  let width = null;
  let height = null;
  let previewUrl = null;

  if (isImage && typeof window !== "undefined") {
    try {
      previewUrl = URL.createObjectURL(file);
      const dims = await loadImageDimensions(previewUrl);
      width = dims.width;
      height = dims.height;
    } catch {
      // Non-decodable or corrupted image
    }
  }

  return {
    id: `f_${Math.random().toString(36).slice(2, 10)}`,
    file,
    originalName: file.name,
    ext,
    size: file.size,
    mime: file.type || "",
    isImage,
    width,
    height,
    previewUrl,
    fixedFile: null,      // Non-destructive compressed/resized copy (original file is NEVER overwritten!)
    fixedWidth: null,
    fixedHeight: null,
    fixedSize: null,
    fixedNote: "",
  };
}

function loadImageDimensions(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error("图片读取失败"));
    img.src = url;
  });
}

/**
 * Create a resized / compressed COPY of an image file strictly locally via <canvas>.
 * Original file is preserved untouched!
 */
export async function compressOrResizeImageCopy(fileMeta, opts = {}) {
  const {
    maxWidth = null,
    maxHeight = null,
    minWidth = null,
    minHeight = null,
    maxSizeBytes = null,
    targetMime = "image/jpeg",
  } = opts;

  const url = URL.createObjectURL(fileMeta.file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法解码图片"));
      el.src = url;
    });

    let targetW = img.naturalWidth;
    let targetH = img.naturalHeight;

    // Fit within maxWidth / maxHeight while preserving aspect ratio
    if (maxWidth && targetW > maxWidth) {
      const ratio = maxWidth / targetW;
      targetW = Math.round(targetW * ratio);
      targetH = Math.round(targetH * ratio);
    }
    if (maxHeight && targetH > maxHeight) {
      const ratio = maxHeight / targetH;
      targetW = Math.round(targetW * ratio);
      targetH = Math.round(targetH * ratio);
    }

    // If image only violates maxSizeBytes and is huge (> 2400px), gently scale down while staying >= minWidth/minHeight
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");

    const renderToBlob = (w, h, q) => new Promise((resolve, reject) => {
      canvas.width = Math.max(1, w);
      canvas.height = Math.max(1, h);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (!blob) reject(new Error("图片压缩导出失败"));
        else resolve(blob);
      }, targetMime, q);
    });

    let bestBlob = await renderToBlob(targetW, targetH, 0.88);

    if (maxSizeBytes && bestBlob.size > maxSizeBytes) {
      // Binary search JPEG quality from 0.85 down to 0.35
      let low = 0.35;
      let high = 0.85;
      for (let step = 0; step < 6; step++) {
        const mid = (low + high) / 2;
        const candidate = await renderToBlob(targetW, targetH, mid);
        if (candidate.size <= maxSizeBytes) {
          bestBlob = candidate;
          low = mid;
        } else {
          bestBlob = candidate;
          high = mid;
        }
      }

      // If still larger than maxSizeBytes, downscale step-by-step without violating minWidth/minHeight
      let guard = 0;
      while (bestBlob.size > maxSizeBytes && guard < 4) {
        const nextW = Math.round(targetW * 0.8);
        const nextH = Math.round(targetH * 0.8);
        if ((minWidth && nextW < minWidth) || (minHeight && nextH < minHeight)) break;
        targetW = nextW;
        targetH = nextH;
        bestBlob = await renderToBlob(targetW, targetH, 0.72);
        guard++;
      }
    }

    const newExt = targetMime === "image/png" ? "png" : "jpg";
    const baseName = fileMeta.originalName.replace(/\.[^.]+$/, "");
    const copyFile = new File([bestBlob], `${baseName}.${newExt}`, {
      type: targetMime,
      lastModified: Date.now(),
    });

    return {
      file: copyFile,
      width: targetW,
      height: targetH,
      size: copyFile.size,
      previewUrl: URL.createObjectURL(copyFile),
      note: `已生成副本（${targetW}×${targetH}，${formatBytes(copyFile.size)}，原图已保留）`,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}
