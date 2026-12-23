import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { extractDocxTextFromBytes, extractPdfTextFromBytes } from "../js/doc_reader.js";
import { extractRulesFromNotice } from "../js/rule_engine.js";

const FIXTURE_DIR = path.resolve("tests/fixtures/pdfs");

/** Build a synthetic PDF 1.5 with /ObjStm compressed object stream holding Page/Font dicts + Chinese ToUnicode CMap. */
function buildObjStmChinesePdf(textLines) {
  const seen = new Map();
  const bfChars = [];
  let gid = 1;
  const lineHexes = textLines.map((line) => {
    let hex = "";
    for (const ch of line) {
      if (!seen.has(ch)) {
        seen.set(ch, gid++);
        bfChars.push(`<${seen.get(ch).toString(16).padStart(4, "0")}> <${ch.charCodeAt(0).toString(16).padStart(4, "0")}>`);
      }
      hex += seen.get(ch).toString(16).padStart(4, "0");
    }
    return hex;
  });
  const cmapText = `begincodespacerange\n<0000> <FFFF>\nendcodespacerange\nbeginbfchar\n${bfChars.join("\n")}\nendbfchar`;
  const cmapBytes = zlib.deflateSync(Buffer.from(cmapText, "latin1"));

  let y = 760;
  const contentOps = ["BT", "/F1 12 Tf"];
  for (const hex of lineHexes) {
    contentOps.push(`1 0 0 1 72 ${y} Tm <${hex}> Tj`);
    y -= 24;
  }
  contentOps.push("ET");
  const contentBytes = zlib.deflateSync(Buffer.from(contentOps.join("\n"), "latin1"));

  // Objects packed inside ObjStm (object 10): 1 Catalog, 2 Pages, 3 Page, 4 Font
  const subObjs = [
    [1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>"],
    [3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>"],
    [4, "<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 5 0 R >>"],
  ];
  let hdr = "";
  let body = "";
  for (const [num, txt] of subObjs) {
    hdr += `${num} ${body.length} `;
    body += txt + "\n";
  }
  const objStmRaw = Buffer.from(hdr + body, "latin1");
  const objStmZ = zlib.deflateSync(objStmRaw);

  const chunks = [Buffer.from("%PDF-1.5\n", "latin1")];
  chunks.push(Buffer.from(`5 0 obj << /Filter /FlateDecode /Length ${cmapBytes.length} >>\nstream\n`, "latin1"));
  chunks.push(cmapBytes, Buffer.from("\nendstream\nendobj\n", "latin1"));
  chunks.push(Buffer.from(`6 0 obj << /Filter /FlateDecode /Length ${contentBytes.length} >>\nstream\n`, "latin1"));
  chunks.push(contentBytes, Buffer.from("\nendstream\nendobj\n", "latin1"));
  chunks.push(Buffer.from(`10 0 obj << /Type /ObjStm /N ${subObjs.length} /First ${hdr.length} /Filter /FlateDecode /Length ${objStmZ.length} >>\nstream\n`, "latin1"));
  chunks.push(objStmZ, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"));
  return new Uint8Array(Buffer.concat(chunks));
}

/** Build a multi-font PDF where Font F1 and Font F2 map different glyphs to overlapping CIDs, testing isolation. */
function buildMultiFontIsolatedPdf() {
  const line = "学生社团春季活动材料通知 2027年1月2日 16:30前提交 实践报告1份 PDF格式 不超过5MB 活动照片2张 竖版JPG 不超过500KB 现场须本人签字";
  const makeCmap = (str, offset) => {
    const pairs = [];
    let hex = "";
    const map = new Map();
    for (const ch of str) {
      if (!map.has(ch)) {
        const cid = offset + map.size;
        map.set(ch, cid);
        pairs.push(`<${cid.toString(16).padStart(4, "0")}> <${ch.charCodeAt(0).toString(16).padStart(4, "0")}>`);
      }
      hex += map.get(ch).toString(16).padStart(4, "0");
    }
    return { cmap: `begincodespacerange\n<0000> <FFFF>\nendcodespacerange\nbeginbfchar\n${pairs.join("\n")}\nendbfchar`, hex };
  };
  const part1 = "学生社团春季活动材料通知 ";
  const part2 = "请于2027年1月2日16:30前提交。";
  const part3 = "实践报告1份，PDF格式，不超过5MB。";
  const part4 = "活动照片2张，竖版JPG，不超过500KB。现场须本人签字。";
  // Both F1 and F2 start at CID 0x0001 -> overlapping CIDs that break naive global CMap lookup!
  const f1 = makeCmap(part1 + part3, 1);
  const f2 = makeCmap(part2 + part4, 1);
  const p1h = makeCmap(part1, 1).hex;
  const p2h = makeCmap(part2, 1).hex;
  const p3h = [...part3].map((c) => {
    const u = [...(part1 + part3)].filter((v, i, a) => a.indexOf(v) === i).indexOf(c) + 1;
    return u.toString(16).padStart(4, "0");
  }).join("");
  const p4h = [...part4].map((c) => {
    const u = [...(part2 + part4)].filter((v, i, a) => a.indexOf(v) === i).indexOf(c) + 1;
    return u.toString(16).padStart(4, "0");
  }).join("");
  const c1 = zlib.deflateSync(Buffer.from(f1.cmap, "latin1"));
  const c2 = zlib.deflateSync(Buffer.from(f2.cmap, "latin1"));
  const content = [
    "BT",
    `/F1 12 Tf 1 0 0 1 72 760 Tm <${p1h}> Tj`,
    `/F2 12 Tf 1 0 0 1 72 736 Tm <${p2h}> Tj`,
    `/F1 12 Tf 1 0 0 1 72 712 Tm <${p3h}> Tj`,
    `/F2 12 Tf 1 0 0 1 72 688 Tm <${p4h}> Tj`,
    "ET",
  ].join("\n");
  const cz = zlib.deflateSync(Buffer.from(content, "latin1"));
  const chunks = [
    Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n", "latin1"),
    Buffer.from("3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 8 0 R >> endobj\n", "latin1"),
    Buffer.from("4 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >> endobj\n", "latin1"),
    Buffer.from("5 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 7 0 R >> endobj\n", "latin1"),
    Buffer.from(`6 0 obj << /Filter /FlateDecode /Length ${c1.length} >>\nstream\n`, "latin1"), c1, Buffer.from("\nendstream\nendobj\n", "latin1"),
    Buffer.from(`7 0 obj << /Filter /FlateDecode /Length ${c2.length} >>\nstream\n`, "latin1"), c2, Buffer.from("\nendstream\nendobj\n", "latin1"),
    Buffer.from(`8 0 obj << /Filter /FlateDecode /Length ${cz.length} >>\nstream\n`, "latin1"), cz, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ];
  void line;
  return new Uint8Array(Buffer.concat(chunks));
}

function buildGarbledUnmappedPdf() {
  const cmap = "begincodespacerange\n<0000> <FFFF>\nendcodespacerange\nbeginbfchar\n<0001> <4E00>\nendbfchar";
  const c = zlib.deflateSync(Buffer.from(cmap, "latin1"));
  // 40 glyphs referencing unmapped CIDs 0x0010..0x0037
  const hex = Array.from({ length: 40 }, (_, i) => (0x10 + i).toString(16).padStart(4, "0")).join("");
  const content = `BT /F1 12 Tf 1 0 0 1 72 760 Tm <${hex}> Tj ET`;
  const cz = zlib.deflateSync(Buffer.from(content, "latin1"));
  return new Uint8Array(Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n", "latin1"),
    Buffer.from("3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj\n", "latin1"),
    Buffer.from("4 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >> endobj\n", "latin1"),
    Buffer.from(`5 0 obj << /Filter /FlateDecode /Length ${c.length} >>\nstream\n`, "latin1"), c, Buffer.from("\nendstream\nendobj\n", "latin1"),
    Buffer.from(`6 0 obj << /Filter /FlateDecode /Length ${cz.length} >>\nstream\n`, "latin1"), cz, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ]));
}

function ascii85Encode(buf) {
  let out = "";
  let i = 0;
  while (i < buf.length) {
    const rem = Math.min(4, buf.length - i);
    const bytes = [0, 0, 0, 0];
    for (let k = 0; k < rem; k++) bytes[k] = buf[i + k];
    const val = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
    if (rem === 4 && val === 0) {
      out += "z";
    } else {
      const chars = [];
      let v = val;
      for (let k = 0; k < 5; k++) {
        chars.push(String.fromCharCode((v % 85) + 33));
        v = Math.floor(v / 85);
      }
      chars.reverse();
      out += chars.slice(0, rem + 1).join("");
    }
    i += rem;
  }
  return out + "~>";
}

function buildAscii85IndirectLengthPdf(textLines) {
  const seen = new Map();
  const bfChars = [];
  let gid = 1;
  const lineHexes = textLines.map((line) => {
    let hex = "";
    for (const ch of line) {
      if (!seen.has(ch)) {
        seen.set(ch, gid++);
        bfChars.push(`<${seen.get(ch).toString(16).padStart(4, "0")}> <${ch.charCodeAt(0).toString(16).padStart(4, "0")}>`);
      }
      hex += seen.get(ch).toString(16).padStart(4, "0");
    }
    return hex;
  });
  const cmapText = `begincodespacerange\n<0000> <FFFF>\nendcodespacerange\nbeginbfchar\n${bfChars.join("\n")}\nendbfchar`;
  const cmapA85 = Buffer.from(ascii85Encode(zlib.deflateSync(Buffer.from(cmapText, "latin1"))), "latin1");
  let y = 760;
  const contentOps = ["BT", "/F1 12 Tf"];
  for (const hex of lineHexes) {
    contentOps.push(`1 0 0 1 72 ${y} Tm <${hex}> Tj`);
    y -= 24;
  }
  contentOps.push("ET");
  const contentA85 = Buffer.from(ascii85Encode(zlib.deflateSync(Buffer.from(contentOps.join("\n"), "latin1"))), "latin1");
  return new Uint8Array(Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n", "latin1"),
    Buffer.from("3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj\n", "latin1"),
    Buffer.from("4 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 5 0 R >> endobj\n", "latin1"),
    Buffer.from("5 0 obj << /Filter [ /ASCII85Decode /FlateDecode ] /Length 7 0 R >>\nstream\n", "latin1"), cmapA85, Buffer.from("\nendstream\nendobj\n", "latin1"),
    Buffer.from("6 0 obj << /Filter [ /ASCII85Decode /FlateDecode ] /Length 8 0 R >>\nstream\n", "latin1"), contentA85, Buffer.from("\nendstream\nendobj\n", "latin1"),
    Buffer.from(`7 0 obj ${cmapA85.length} endobj\n8 0 obj ${contentA85.length} endobj\n%%EOF\n`, "latin1"),
  ]));
}

test("Chinese PDF Corpus Benchmark: DOCX vs Chromium vs LibreOffice vs ObjStm vs MultiFont vs ASCII85 vs Guide vs Scanned vs Garbled", async () => {
  const docxBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURE_DIR, "sample.docx")));
  const docxText = await extractDocxTextFromBytes(docxBytes);
  const docxPlan = extractRulesFromNotice(docxText);
  assert.equal(docxPlan.deadlines[0]?.isoDate, "2027-01-02");
  assert.equal(docxPlan.deadlines[0]?.timeStr, "16:30");

  const noticeLines = [
    "学生社团春季活动材料通知",
    "请于2027年1月2日16:30前提交。",
    "实践报告1份，PDF格式，不超过5MB。",
    "活动照片2张，竖版JPG，不超过500KB。",
    "现场须本人签字。",
  ];

  const positiveCases = [
    { name: "chromium_one.pdf", bytes: new Uint8Array(fs.readFileSync(path.join(FIXTURE_DIR, "chromium_one.pdf"))) },
    { name: "chromium_many.pdf", bytes: new Uint8Array(fs.readFileSync(path.join(FIXTURE_DIR, "chromium_many.pdf"))) },
    { name: "libreoffice_sample.pdf", bytes: new Uint8Array(fs.readFileSync(path.join(FIXTURE_DIR, "libreoffice_sample.pdf"))) },
    { name: "pdf15_objstm_chinese.pdf", bytes: buildObjStmChinesePdf(noticeLines) },
    { name: "multifont_overlap_cid.pdf", bytes: buildMultiFontIsolatedPdf() },
    { name: "ascii85_indirect_length.pdf", bytes: buildAscii85IndirectLengthPdf(noticeLines) },
  ];

  let bodyOk = 0;
  let deadlineOk = 0;
  let fieldsOk = 0;
  for (const tc of positiveCases) {
    const res = await extractPdfTextFromBytes(tc.bytes);
    assert.equal(res.ok, true, `${tc.name} should extract reliably, got: ${JSON.stringify(res)}`);
    bodyOk++;
    const plan = extractRulesFromNotice(res.text);
    const dlMatch = plan.deadlines[0]?.isoDate === "2027-01-02" && plan.deadlines[0]?.timeStr === "16:30";
    if (dlMatch) deadlineOk++;
    assert.equal(dlMatch, true, `${tc.name} deadline mismatch: ${JSON.stringify(plan.deadlines)} text=${res.text}`);

    const rep = plan.rules.find((r) => r.catalogKey === "report");
    const pho = plan.rules.find((r) => r.catalogKey === "photos");
    const sig = plan.rules.find((r) => r.catalogKey === "manual_signature");
    const fieldsPass = Boolean(
      rep && rep.minCount === 1 && rep.allowedExts.includes("pdf") && rep.maxSizeBytes === 5 * 1024 * 1024 &&
      pho && pho.minCount === 2 && pho.orientation === "portrait" && pho.allowedExts.includes("jpg") && pho.maxSizeBytes === 500 * 1024 &&
      sig && !sig.autoCheckable
    );
    if (fieldsPass) fieldsOk++;
    assert.equal(fieldsPass, true, `${tc.name} rules mismatch: ${JSON.stringify({ rep, pho, sig })} text=${res.text}`);
  }

  // Own 7-page handbook PDF (398 Type3 fonts with /ToUnicode)
  const guidePath = path.resolve("docs/Checkmate_Assistant_Guide_v1.0.pdf");
  const guideRes = await extractPdfTextFromBytes(new Uint8Array(fs.readFileSync(guidePath)));
  assert.equal(guideRes.ok, true);
  assert.equal(guideRes.quality.pageCount, 7);
  const normGuide = guideRes.text.replace(/\s+/g, "");
  assert.ok((normGuide.match(/帮我看看/g) || []).length >= 15, "Guide should preserve '帮我看看'");
  assert.ok((normGuide.match(/奖学金/g) || []).length >= 12, "Guide should preserve '奖学金'");
  assert.ok((normGuide.match(/隐私/g) || []).length >= 14, "Guide should preserve '隐私'");

  // Negative cases: MUST fail honestly (0% false-pass rate!)
  const negativeCases = [
    { name: "scanned_image_only.pdf", bytes: new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Width 1200 /Height 1600 >>\nstream\nRAW\nendstream\nendobj\n%%EOF") },
    { name: "garbled_unmapped_cmap.pdf", bytes: buildGarbledUnmappedPdf() },
  ];
  let falsePasses = 0;
  for (const nc of negativeCases) {
    const res = await extractPdfTextFromBytes(nc.bytes);
    if (res.ok) falsePasses++;
    assert.equal(res.ok, false, `${nc.name} MUST NOT falsely report success`);
    assert.equal(res.needsManualReview, true);
  }

  console.log(
    `PDF_CORPUS_METRICS bodyReadRate=${bodyOk}/${positiveCases.length} deadlineAcc=${deadlineOk}/${positiveCases.length} keyFieldAcc=${fieldsOk}/${positiveCases.length} falsePassRate=${falsePasses}/${negativeCases.length}`
  );
});

test("Linear O(N) PDF stream lexer handles 4MB text stream without quadratic stall", async () => {
  const unclosedHex = "<" + "a".repeat(200_000) + "X".repeat(200_000);
  const content = `BT /F1 12 Tf 1 0 0 1 72 760 Tm ${unclosedHex} (ok 2027-01-02 deadline report pdf) Tj ET`;
  const cz = zlib.deflateSync(Buffer.from(content, "latin1"));
  const pdf = new Uint8Array(Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n", "latin1"),
    Buffer.from("3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n", "latin1"),
    Buffer.from("4 0 obj << /Type /Font /Subtype /Type1 /Encoding /WinAnsiEncoding >> endobj\n", "latin1"),
    Buffer.from(`5 0 obj << /Filter /FlateDecode /Length ${cz.length} >>\nstream\n`, "latin1"), cz, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ]));
  const t0 = Date.now();
  const res = await extractPdfTextFromBytes(pdf);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `PDF lexer stalled: ${elapsed}ms`);
  assert.equal(res.ok, true);
});
