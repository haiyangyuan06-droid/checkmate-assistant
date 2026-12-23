/**
 * Local, privacy-first document & image reader/processor.
 * - TXT / MD / CSV: direct UTF-8 read
 * - DOCX: unpacks word/document.xml locally via pure-JS ZIP reader
 * - PDF: best-effort local text stream extraction; explicitly warns on scanned / CID-font PDFs (NEVER fakes success!)
 * - Images: reads true naturalWidth x naturalHeight + non-destructive local resize & JPEG compression
 */

import { inflateBytes, readZipEntries } from "./zip.js";
import { extractPdfTextFromBytes } from "./pdf_reader.js";

export { extractPdfTextFromBytes };

const textDecoder = new TextDecoder("utf-8", { fatal: false });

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
  const safeCodePoint = (cp) => {
    if (!Number.isInteger(cp) || cp < 0x09 || cp > 0x10ffff) return "";
    if (cp === 0x0b || cp === 0x0c) return "";
    if (cp >= 0xd800 && cp <= 0xdfff) return "";
    return String.fromCodePoint(cp);
  };
  // Decode specific entities and numeric entities FIRST, and &amp; LAST so &amp;lt; never double-decodes to <
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => safeCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

/**
 * Extract readable plain text from a .docx Uint8Array locally (selectively inflates ONLY word/document.xml).
 */
export async function extractDocxTextFromBytes(bytes) {
  const entries = await readZipEntries(bytes, {
    onlyPaths: new Set(["word/document.xml"]),
    maxEntries: 512,
    maxEntryBytes: 12 * 1024 * 1024,
    maxTotalBytes: 12 * 1024 * 1024,
  });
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

/**
 * Read a user-imported notice file locally in the browser.
 */
export async function readNoticeFile(file) {
  if (file && Number.isFinite(file.size) && file.size > 25 * 1024 * 1024) {
    return {
      ok: false,
      text: "",
      fileName: file.name,
      kind: "oversize",
      warning: "文件超过 25MB 本地安全解析上限，请直接复制通知正文粘贴。",
    };
  }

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

  if (["jpg", "jpeg", "png", "webp", "heic", "heif", "bmp"].includes(ext) || file.type.startsWith("image/")) {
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
  const isHeic = ext === "heic" || ext === "heif" || /image\/hei[cf]/i.test(file.type || "");
  const isImage = !isHeic && isImageFileName(file.name, file.type);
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

  let invalidFormat=false;
  if(ext==="pdf") {
    const head=textDecoder.decode(await file.slice(0,1024).arrayBuffer());
    const tail=textDecoder.decode(await file.slice(Math.max(0,file.size-65536)).arrayBuffer());
    const xrefs=[...tail.matchAll(/startxref\s+(\d+)\s*%%EOF/g)];
    const pos=xrefs.length?Number(xrefs.at(-1)[1]):-1;
    invalidFormat=!/^%PDF-\d\.\d/.test(head)||!(/%%EOF\s*$/.test(tail)&&Number.isSafeInteger(pos)&&pos>=0&&pos<file.size);
    if(!invalidFormat){
      const section=textDecoder.decode(await file.slice(pos,Math.min(file.size,pos+2048)).arrayBuffer()).trimStart();
      invalidFormat=!(section.startsWith("xref")||(/^\d+\s+\d+\s+obj\b/.test(section)&&/\/Type\s*\/XRef\b/.test(section)));
    }
  }
  return {
    invalidFormat,
    id: `f_${Math.random().toString(36).slice(2, 10)}`,
    file,
    originalName: file.name,
    ext,
    size: file.size,
    mime: file.type || "",
    isImage,
    isHeic,
    width,
    height,
    previewUrl,
    fixedFile: null,      // Non-destructive compressed/resized copy (original file is NEVER overwritten!)
    fixedPreviewUrl: null,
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
      // Binary search JPEG quality from 0.85 down to 0.35 without overwriting a valid fit!
      let bestValidBlob = null;
      let smallestBlob = bestBlob;
      let low = 0.35;
      let high = 0.85;
      for (let step = 0; step < 6; step++) {
        const mid = (low + high) / 2;
        const candidate = await renderToBlob(targetW, targetH, mid);
        if (candidate.size <= maxSizeBytes) {
          if (!bestValidBlob || mid >= bestValidBlob.q) {
            bestValidBlob = candidate;
            bestValidBlob.q = mid;
          }
          low = mid;
        } else {
          if (candidate.size < smallestBlob.size) smallestBlob = candidate;
          high = mid;
        }
      }
      bestBlob = bestValidBlob || smallestBlob;

      // If still larger than maxSizeBytes, downscale step-by-step without violating minWidth/minHeight
      let guard = 0;
      while (bestBlob.size > maxSizeBytes && guard < 4) {
        const nextW = Math.round(targetW * 0.8);
        const nextH = Math.round(targetH * 0.8);
        if ((minWidth && nextW < minWidth) || (minHeight && nextH < minHeight)) break;
        targetW = nextW;
        targetH = nextH;
        const scaled = await renderToBlob(targetW, targetH, 0.72);
        if (scaled.size < bestBlob.size) bestBlob = scaled;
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
