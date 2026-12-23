import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import zlib from "node:zlib";
import { buildZipBytes, crc32, inflateBytes, readZipEntries, sanitizeArchivePath } from "../js/zip.js";
import { extractDocxTextFromBytes, extractPdfTextFromBytes } from "../js/doc_reader.js";
import {
  buildIcsCalendar,
  compareNotices,
  decodeSharePayload,
  encodeSharePayload,
  encodeSharePayloadWithMeta,
  extractRulesFromNotice,
  parseImageConstraints,
} from "../js/rule_engine.js";
import { buildPackagedZip, computeManualRuleSignature, evaluateMaterials } from "../js/checker.js";
import { PRESETS } from "../js/presets.js";

function findPythonBin() {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const cmd of candidates) {
    try {
      execFileSync(cmd, ["--version"], { stdio: "ignore" });
      return cmd;
    } catch { /* try next */ }
  }
  return null;
}

test("1. Extracts deadlines, formats, sizes, pixel dimensions, naming, and manual rules with source quotes", () => {
  const plan = extractRulesFromNotice(PRESETS.scholarship.noticeText);
  assert.ok(plan.deadlines.length >= 1, "Should extract deadline");
  assert.equal(plan.deadlines[0].isoDate, "2026-10-25");
  assert.equal(plan.deadlines[0].timeStr, "17:00");
  assert.equal(plan.needZip, true);

  const appRule = plan.rules.find((r) => r.catalogKey === "application_form");
  assert.ok(appRule, "Should extract application form rule");
  assert.deepEqual(appRule.allowedExts, ["pdf"]);
  assert.equal(appRule.maxSizeBytes, 5 * 1024 * 1024);
  assert.ok(appRule.namingPattern.includes("学号-姓名"), `Unexpected naming: ${appRule.namingPattern}`);
  assert.ok(appRule.sourceQuote.includes("国家奖学金申请表"));

  const photoRule = plan.rules.find((r) => r.catalogKey === "photos");
  assert.ok(photoRule, "Should extract photo rule");
  assert.equal(photoRule.minCount, 2);
  assert.equal(photoRule.maxSizeBytes, 500 * 1024);
  assert.equal(photoRule.minWidth, 1200);
  assert.equal(photoRule.minHeight, 800);
  assert.equal(photoRule.folder, "证书与照片");
  assert.equal(plan.rules.filter((r) => r.autoCheckable).length, 4, "Line 4 '获奖证书或生活照' must produce 1 unified rule, not 2 competing rules");

  const manualRules = plan.rules.filter((r) => !r.autoCheckable);
  assert.ok(manualRules.length >= 2, "Should explicitly flag handwritten signature and content authenticity as manual");
  assert.ok(manualRules.some((r) => r.catalogKey === "manual_signature"));
});

test("2. Reads real DOCX archive locally and honestly flags scanned/image-only PDF", async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>2026 年课程大作业提交通知</w:t></w:r></w:p>
        <w:p><w:r><w:t>请在 2026年12月30日 20:00 前提交实验报告 1 份，PDF 格式，不超过 5MB。</w:t></w:r></w:p>
      </w:body>
    </w:document>`;
  const fakeDocxBytes = buildZipBytes([
    { path: "word/document.xml", data: new TextEncoder().encode(xml) },
  ]);
  const extracted = await extractDocxTextFromBytes(fakeDocxBytes);
  assert.ok(extracted.includes("2026 年课程大作业提交通知"));
  assert.ok(extracted.includes("2026年12月30日 20:00"));

  // Scanned image-only PDF must NEVER falsely report success
  const scannedPdf = new TextEncoder().encode(
    "%PDF-1.4\n1 0 obj\n<< /Type /XObject /Subtype /Image /Width 1000 /Height 1400 >>\nstream\nRAWIMAGEBYTES\nendstream\nendobj\n%%EOF"
  );
  const pdfRes = await extractPdfTextFromBytes(scannedPdf);
  assert.equal(pdfRes.ok, false);
  assert.equal(pdfRes.scannedOrUnsupported, true);
  assert.ok(pdfRes.warning.includes("扫描件"));
});

test("3. Detects missing file, wrong format, oversized image, low resolution, wrong orientation, bad naming & never falsely passes manual checks", () => {
  const plan = extractRulesFromNotice(PRESETS.practice.noticeText);
  const profile = { name: "陈思远", studentId: "20240219", college: "电子信息学院" };

  const files = [
    { id: "f1", originalName: "随便起的名字_报告.docx", ext: "docx", size: 200 * 1024, isImage: false, mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
    { id: "f2", originalName: "合影1.jpg", ext: "jpg", size: 950 * 1024, isImage: true, width: 1920, height: 1080, mime: "image/jpeg" },
    { id: "f3", originalName: "竖图2.jpg", ext: "jpg", size: 150 * 1024, isImage: true, width: 800, height: 1200, mime: "image/jpeg" },
  ];

  const ev = evaluateMaterials(plan.rules, files, profile, {});
  assert.equal(ev.summary.overallReady, false);

  const reportRes = ev.results.find((r) => r.rule.catalogKey === "report");
  assert.equal(reportRes.status, "fail");
  assert.ok(reportRes.issues.some((i) => i.type === "format"), "Must detect .docx instead of .pdf");
  assert.ok(reportRes.issues.some((i) => i.type === "naming"), "Must detect non-compliant filename");

  const photoRes = ev.results.find((r) => r.rule.catalogKey === "photos");
  assert.equal(photoRes.status, "fail");
  assert.ok(photoRes.issues.some((i) => i.type === "count_low"), "Must detect 2 < 3 photos");
  assert.ok(photoRes.issues.some((i) => i.type === "size_max"), "Must detect 950KB > 800KB");
  assert.ok(photoRes.issues.some((i) => i.type === "dimension_low"), "Must detect width 800 < 1280");
  assert.ok(photoRes.issues.some((i) => i.type === "orientation"), "Must detect portrait instead of landscape");
  assert.ok(photoRes.fixActions.some((fx) => fx.fileId === "f2"), "Must offer 1-click compression for oversized photo");

  const sheetRes = ev.results.find((r) => r.rule.catalogKey === "summary_sheet");
  assert.equal(sheetRes.status, "fail");
  assert.ok(sheetRes.issues.some((i) => i.type === "missing"));

  const perfectFiles = [
    { id: "p1", originalName: "电子信息学院-陈思远-社会实践报告.pdf", ext: "pdf", size: 500 * 1024, isImage: false, mime: "application/pdf" },
    { id: "p2", originalName: "电子信息学院-陈思远-汇总表.xlsx", ext: "xlsx", size: 50 * 1024, isImage: false, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
    { id: "p3", originalName: "电子信息学院-陈思远-实践照片_01.jpg", ext: "jpg", size: 300 * 1024, isImage: true, width: 1920, height: 1080, mime: "image/jpeg" },
    { id: "p4", originalName: "电子信息学院-陈思远-实践照片_02.jpg", ext: "jpg", size: 320 * 1024, isImage: true, width: 1920, height: 1080, mime: "image/jpeg" },
    { id: "p5", originalName: "电子信息学院-陈思远-实践照片_03.jpg", ext: "jpg", size: 310 * 1024, isImage: true, width: 1920, height: 1080, mime: "image/jpeg" },
  ];
  const evPendingManual = evaluateMaterials(plan.rules, perfectFiles, profile, {});
  assert.equal(evPendingManual.summary.failed, 0);
  assert.equal(evPendingManual.summary.warnings, 0);
  assert.ok(evPendingManual.summary.manualPending >= 1);
  assert.equal(evPendingManual.summary.overallReady, false, "MUST NOT falsely report ready while manual items are unchecked!");

  const confirmedManual = {};
  for (const r of plan.rules.filter((x) => !x.autoCheckable)) confirmedManual[r.id] = true;
  const evAllReady = evaluateMaterials(plan.rules, perfectFiles, profile, confirmedManual);
  assert.equal(evAllReady.summary.overallReady, true);
});

test("4. Generates valid UTF-8 PKZIP with Chinese folders/filenames verified by Python zipfile.testzip()", async () => {
  const plan = extractRulesFromNotice(PRESETS.scholarship.noticeText);
  const profile = { name: "林晓雨", studentId: "20230108", college: "计算机学院" };
  const origBytes = new TextEncoder().encode("%PDF-1.4\nSample Scholarship Form");
  const compressedPhotoBytes = new TextEncoder().encode("JPEG_COMPRESSED_COPY_DATA");

  const files = [
    { id: "f1", file: origBytes, originalName: "申请表终版2.pdf", ext: "pdf", size: origBytes.length, isImage: false, mime: "application/pdf" },
    { id: "f2", file: new Uint8Array(700 * 1024), fixedFile: compressedPhotoBytes, fixedSize: compressedPhotoBytes.length, originalName: "原图.jpg", ext: "jpg", size: 700 * 1024, isImage: true, width: 1920, height: 1280, mime: "image/jpeg" },
  ];
  const ev = evaluateMaterials(plan.rules, files, profile, {});
  const zipBytes = await buildPackagedZip({
    planTitle: plan.title,
    evaluation: ev,
    filesById: new Map(files.map((f) => [f.id, f])),
    useFolders: true,
    includeReceipt: true,
  });

  const readBack = await readZipEntries(zipBytes);
  assert.ok(readBack.has("00_自查清单回执.txt"));
  assert.ok(readBack.has("01_核心表格/20230108-林晓雨-国家奖学金申请表.pdf"));
  assert.ok(readBack.has("证书与照片/20230108-林晓雨-佐证图片.jpg"));

  const pyBin = findPythonBin();
  if (pyBin) {
    const tmpZip = path.join(os.tmpdir(), `checkmate_test_${Date.now()}.zip`);
    fs.writeFileSync(tmpZip, zipBytes);
    try {
      const pyOut = execFileSync(pyBin, [
        "-c",
        `import zipfile, sys, json
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    bad = zf.testzip()
    assert bad is None, f"Corrupt zip entry: {bad}"
    names = zf.namelist()
    photo = zf.read("证书与照片/20230108-林晓雨-佐证图片.jpg").decode("utf-8")
    assert photo == "JPEG_COMPRESSED_COPY_DATA", f"Expected compressed copy, got {photo}"
    print(json.dumps(names, ensure_ascii=False))`,
        tmpZip,
      ], { encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
      const parsedNames = JSON.parse(pyOut);
      assert.ok(parsedNames.includes("01_核心表格/20230108-林晓雨-国家奖学金申请表.pdf"));
      assert.ok(parsedNames.includes("00_自查清单回执.txt"));
    } finally {
      fs.unlinkSync(tmpZip);
    }
  }
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("5. Compares original notice vs supplementary notice and surfaces deadline shift, paper copy, template update & new requirement", () => {
  const diff = compareNotices(
    PRESETS.scholarship.noticeText,
    PRESETS.scholarship.supplementaryNoticeText
  );
  assert.ok(diff.changes.length >= 4, `Expected >=4 diff items, got ${diff.changes.length}`);
  assert.ok(diff.changes.some((c) => c.id === "diff_deadline" && c.summary.includes("提前")));
  assert.ok(diff.changes.some((c) => c.id === "diff_submission_mode" && c.after.includes("纸质版")));
  assert.ok(diff.changes.some((c) => c.id === "diff_template"));
  assert.ok(diff.changes.every((c) => c.baseQuote && c.suppQuote), "Every diff item must cite both notices");
});

test("6. Shareable link stays compact, encodes ONLY public rules, supports omitting quotes, and NEVER leaks personal data", () => {
  const plan = extractRulesFromNotice(PRESETS.scholarship.noticeText);
  const pollutedPlan = {
    ...plan,
    userProfile: { name: "绝密姓名张三", studentId: "99998888" },
    uploadedFiles: ["绝密成绩单_张三.pdf"],
  };

  const encoded = encodeSharePayload(pollutedPlan, { includeQuotes: true });
  assert.ok(encoded.length < 3000, `Share payload too long for mobile chat: ${encoded.length} chars`);
  const rawDecodedJson = Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");

  assert.equal(rawDecodedJson.includes("绝密姓名张三"), false, "Share link MUST NEVER contain personal name");
  assert.equal(rawDecodedJson.includes("99998888"), false, "Share link MUST NEVER contain student ID");
  assert.equal(rawDecodedJson.includes("绝密成绩单"), false, "Share link MUST NEVER contain uploaded file names");

  // Default behavior MUST omit quotes for privacy
  const encodedDefault = encodeSharePayload(pollutedPlan);
  assert.equal(decodeSharePayload(encodedDefault).rules.every((r) => r.sourceQuote === ""), true);

  const encodedNoQuotes = encodeSharePayload(pollutedPlan, { includeQuotes: false });
  assert.equal(decodeSharePayload(encodedNoQuotes).rules.every((r) => r.sourceQuote === ""), true);

  const decoded = decodeSharePayload(encoded);
  assert.equal(decoded.title, plan.title);
  assert.equal(decoded.rules.length, plan.rules.length);
  assert.equal(decoded.deadlines[0].isoDate, "2026-10-25");
});

test("7. Exports valid RFC 5545 .ics calendar file with 24h and 2h VALARM reminders", () => {
  const plan = extractRulesFromNotice(PRESETS.scholarship.noticeText);
  const ics = buildIcsCalendar(plan.title, plan.deadlines);
  assert.ok(ics.startsWith("BEGIN:VCALENDAR\r\n"));
  assert.ok(ics.includes("DTSTART:20261025T170000"));
  assert.ok(ics.includes("TRIGGER:-P1D"));
  assert.ok(ics.includes("TRIGGER:-PT2H"));
  assert.ok(ics.trimEnd().endsWith("END:VCALENDAR"));
});

test("8. Blocks DOM XSS payloads and type confusion in #check= share links", () => {
  const malicious = {
    v: 1,
    t: 12345,
    r: [
      {
        id: '"><img src=x onerror=alert(1)>',
        nm: "正常材料",
        mw: '<img src=x onerror="window.__xss=1">',
        ex: "pdf",
        or: "diagonal",
        mn: "not-a-num",
      },
      {
        nm: "扩展名测试",
        ex: ["pdf", '<script>alert(1)</script>', "JPG"],
      },
    ],
  };
  const b64 = Buffer.from(JSON.stringify(malicious), "utf-8").toString("base64url");
  const decoded = decodeSharePayload(b64);
  assert.equal(typeof decoded.title, "string");
  assert.equal(decoded.rules[0].id, "sr_1");
  assert.equal(decoded.rules[0].minWidth, null);
  assert.deepEqual(decoded.rules[0].allowedExts, []);
  assert.equal(decoded.rules[0].orientation, null);
  assert.equal(decoded.rules[0].minCount, 1);
  assert.deepEqual(decoded.rules[1].allowedExts, ["pdf", "jpg"]);
});

test("9. Blocks prototype-chain IDs (constructor/__proto__/toString) from bypassing manual verification", () => {
  const payload = {
    v: 1,
    t: "Prototype Bypass Test",
    r: [
      { id: "constructor", nm: "签字核验1", ac: 0 },
      { id: "__proto__", nm: "签字核验2", ac: 0 },
      { id: "toString", nm: "签字核验3", ac: 0 },
      { id: "hasOwnProperty", nm: "签字核验4", ac: 0 },
    ],
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const decoded = decodeSharePayload(b64);
  assert.ok(decoded.rules.every((r) => /^sr_\d+$/.test(r.id)));

  // Even calling evaluateMaterials directly with un-sanitized rule IDs must NEVER auto-pass!
  const directRules = ["constructor", "__proto__", "toString", "hasOwnProperty"].map((id) => ({
    id,
    name: id,
    autoCheckable: false,
    required: true,
    humanCheckReason: "需手动勾选",
  }));
  const ev = evaluateMaterials(directRules, [], {}, {});
  assert.equal(ev.summary.manualPending, 4);
  assert.equal(ev.summary.overallReady, false);
});

test("10. Prevents CRLF and delimiter injection in .ics calendar export", () => {
  const ics = buildIcsCalendar("正常标题\r\nLOCATION:EVIL", [
    {
      label: "截止\r\nBEGIN:VEVENT\r\nUID:evil@x\r\nSUMMARY:钓鱼\r\nEND:VEVENT;DESC:x",
      isoDate: "2026-12-30",
      timeStr: "17:00",
      sourceQuote: "原文",
    },
    {
      label: "非法日期",
      isoDate: "2026-99-99\r\nINJECTED:1",
      timeStr: "17:00",
      sourceQuote: "",
    },
  ]);
  const lines = ics.split("\r\n");
  const beginEvents = lines.filter((l) => l === "BEGIN:VEVENT");
  assert.equal(beginEvents.length, 1, "Must NEVER inject a second VEVENT line");
  assert.equal(lines.some((l) => l.startsWith("UID:evil@x")), false);
  assert.equal(lines.some((l) => l.startsWith("LOCATION:EVIL")), false);
  assert.equal(lines.some((l) => l.includes("INJECTED:1")), false);
  assert.equal(ics.replace(/\r\n/g, "").includes("\n"), false, "Must not contain bare LF");
  assert.equal(ics.replace(/\r\n/g, "").includes("\r"), false, "Must not contain bare CR");
});

test("11. Contains decompression bombs, invalid XML entities, and Windows reserved archive paths", async () => {
  // 1) Decompression bomb cap in inflateBytes
  const huge = new Uint8Array(2 * 1024 * 1024); // 2MB zeros compresses tiny
  const deflatedRaw = zlib.deflateRawSync(huge);
  await assert.rejects(
    () => inflateBytes(new Uint8Array(deflatedRaw), "deflate-raw", 256 * 1024),
    /超出安全上限/
  );

  // 2) Invalid numeric XML entity must NOT crash DOCX extraction
  const badXml = `<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>安全正文&#99999999999999999999;&#xD800;末尾</w:t></w:r></w:p></w:body></w:document>`;
  const docxBytes = buildZipBytes([{ path: "word/document.xml", data: new TextEncoder().encode(badXml) }]);
  const txt = await extractDocxTextFromBytes(docxBytes);
  assert.equal(txt, "安全正文末尾");

  // 3) PDF stream bomb cap
  const bigPdfFlate = zlib.deflateSync(new Uint8Array(5 * 1024 * 1024));
  const pdfHead = new TextEncoder().encode(`%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n`);
  const pdfTail = new TextEncoder().encode(`\nendstream\nendobj\n%%EOF`);
  const pdfBytes = new Uint8Array(pdfHead.length + bigPdfFlate.length + pdfTail.length);
  pdfBytes.set(pdfHead, 0);
  pdfBytes.set(bigPdfFlate, pdfHead.length);
  pdfBytes.set(pdfTail, pdfHead.length + bigPdfFlate.length);
  const pdfRes = await extractPdfTextFromBytes(pdfBytes);
  assert.equal(pdfRes.ok, false);
  assert.ok(pdfRes.warning.includes("超出本地安全上限"));

  // 4) Windows reserved names, Zip-Slip & overlong path segments
  assert.equal(sanitizeArchivePath("../../evil/CON.txt"), "evil/_CON.txt");
  assert.equal(sanitizeArchivePath("NUL"), "_NUL");
  const longName = "a".repeat(200) + ".pdf";
  const sanitizedLong = sanitizeArchivePath(longName);
  assert.ok(sanitizedLong.length <= 120 && sanitizedLong.endsWith(".pdf"));
});

test("12. Recognizes 竖版/横版 orientation, suppresses diff noise, and decodes ToUnicode CMap Chinese PDFs", async () => {
  assert.equal(parseImageConstraints("一寸免冠照，竖版 JPG").orientation, "portrait");
  assert.equal(parseImageConstraints("团队合影，横版构图").orientation, "landscape");

  const base = "通知\n1. 活动照片 2 张，JPG 格式，1200×1600，请于 2026年12月30日 17:00 前发送电子版。";
  const supp = "补充通知\n1. 截止时间调整至 2026年12月25日 17:00 前。\n2. 须同时提交纸质版 1 份交至办公室。\n3. 活动照片分辨率调整为 1500×2000。";
  const diff = compareNotices(base, supp);
  assert.equal(diff.changes.some((c) => c.id === "diff_ext_photos"), false, "Should not emit false JPG->JPG/PNG conflict");
  assert.equal(diff.changes.some((c) => c.id === "diff_add_manual_paper_copy"), false, "Should not duplicate paper-copy warning");

  // Minimal ToUnicode CMap Chinese PDF (e.g., Chromium/Word CID subset style)
  const textTarget = "2026年寒假社会实践优秀团队评优材料提交通知要求PDF格式不超过5MB";
  const hexCodes = [];
  const bfChars = [];
  const seen = new Map();
  let gid = 1;
  for (const ch of textTarget) {
    if (!seen.has(ch)) {
      seen.set(ch, gid++);
      const gHex = seen.get(ch).toString(16).padStart(4, "0");
      const uHex = ch.charCodeAt(0).toString(16).padStart(4, "0");
      bfChars.push(`<${gHex}> <${uHex}>`);
    }
    hexCodes.push(seen.get(ch).toString(16).padStart(4, "0"));
  }
  const cmapStream = `beginbfchar\n${bfChars.join("\n")}\nendbfchar`;
  const pageStream = `BT /F1 12 Tf <${hexCodes.join("")}> Tj ET`;
  const cmapPdf = `%PDF-1.4\n1 0 obj << /Length ${cmapStream.length} >>\nstream\n${cmapStream}\nendstream\nendobj\n2 0 obj << /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream\nendobj\n%%EOF`;
  const pdfOut = await extractPdfTextFromBytes(new TextEncoder().encode(cmapPdf));
  assert.equal(pdfOut.ok, true, `Expected CMap PDF extraction to succeed, got: ${JSON.stringify(pdfOut)}`);
  assert.ok(pdfOut.text.includes("寒假社会实践"));
});

test("13. [P0-1/P0-2] Preserves rule constraints across manual signature checks and invalidates stale confirmations", () => {
  const manualRule = {
    id: "r_sig",
    catalogKey: "manual_signature",
    name: "签字与盖章核验",
    required: true,
    autoCheckable: false,
    humanCheckReason: "须确认已签字盖章",
  };
  const confirmedMap = { r_sig: { checked: true, sig: computeManualRuleSignature(manualRule) } };
  const ev1 = evaluateMaterials([manualRule], [], {}, confirmedMap);
  assert.equal(ev1.results[0].status, "manual_confirmed");
  assert.equal(ev1.summary.overallReady, true);

  // Changing manual rule text invalidates old confirmation automatically!
  const editedRule = { ...manualRule, name: "另行检查纸质原件" };
  const ev2 = evaluateMaterials([editedRule], [], {}, confirmedMap);
  assert.equal(ev2.results[0].status, "manual_pending");
  assert.equal(ev2.summary.manualPending, 1);
  assert.equal(ev2.summary.overallReady, false);
});

test("14. [P0-3/P1-6/P1-7] Detects share PII, flags truncation, rejects string booleans & inverted ranges, and preserves minCount=0", async () => {
  const basePlan = extractRulesFromNotice("学号 20230108 材料通知\n1. 申请表 1 份，PDF，联系邮箱 test@example.com。");
  const metaPii = encodeSharePayloadWithMeta(basePlan, { includeQuotes: true });
  assert.ok(metaPii.piiFindings.length >= 2, `Expected PII findings, got ${JSON.stringify(metaPii.piiFindings)}`);

  const manyRules = Array.from({ length: 21 }, (_, i) => ({
    ...basePlan.rules[0],
    id: `id_${i}`,
    name: `材料${i}`,
    minCount: i === 0 ? 0 : 1,
  }));
  const manyDeadlines = Array.from({ length: 4 }, (_, i) => ({
    isoDate: `2027-01-0${i + 1}`,
    timeStr: "16:00",
    label: `截止${i + 1}`,
    display: `2027-01-0${i + 1} 16:00`,
  }));
  const metaTrunc = encodeSharePayloadWithMeta({ title: "超限测试", rules: manyRules, deadlines: manyDeadlines });
  assert.equal(metaTrunc.truncatedRules, 1);
  assert.equal(metaTrunc.truncatedDeadlines, 1);
  const reDecoded = decodeSharePayload(metaTrunc.encoded);
  assert.equal(reDecoded.rules.length, 20);
  assert.equal(reDecoded.rules[0].minCount, 0, "Explicit minCount=0 must survive round-trip");

  // Strict boolean & inverted range rejection
  const badBool = Buffer.from(JSON.stringify({ v: 1, r: [{ nm: "签字", ac: "false" }] })).toString("base64url");
  assert.throws(() => decodeSharePayload(badBool), /布尔/);
  const inverted = Buffer.from(JSON.stringify({ v: 1, r: [{ nm: "照片", mn: 100, mx: 1 }] })).toString("base64url");
  assert.throws(() => decodeSharePayload(inverted), /数量范围无效/);

  // Extended FORBIDDEN_IDS (__defineGetter__ etc.)
  const getterPayload = Buffer.from(JSON.stringify({ v: 1, r: [{ id: "__defineGetter__", nm: "核验", ac: 0 }] })).toString("base64url");
  assert.equal(decodeSharePayload(getterPayload).rules[0].id, "sr_1");

  // ZIP reader marks truncated=true when entry count > maxEntries
  const entries257 = Array.from({ length: 257 }, (_, i) => ({ path: `f_${i}.txt`, data: new Uint8Array([i & 0xff]) }));
  const z257 = buildZipBytes(entries257);
  const read257 = await readZipEntries(z257, { maxEntries: 256 });
  assert.equal(read257.size, 256);
  assert.equal(read257.truncated, true);
  assert.equal(read257.totalEntries, 257);
});

test("15. [P1-1] Handles orientation negations, either-way wording, negated manual rules, and rejects square photos on strict orientation", () => {
  assert.equal(parseImageConstraints("活动照片 1 张，横版或竖版均可").orientation, null);
  assert.equal(parseImageConstraints("活动照片 1 张，横竖版均可").orientation, null);
  assert.equal(parseImageConstraints("不要横版，请提交竖版").orientation, "portrait");
  assert.equal(parseImageConstraints("请勿横屏拍摄，须竖屏").orientation, "portrait");
  assert.equal(parseImageConstraints("不要竖版，请提交横版").orientation, "landscape");

  const negPlan = extractRulesFromNotice("春季社团活动报名\n1. 活动照片 1 张，横版或竖版均可，JPG 格式。\n2. 仅线上提交，无需签字，无需纸质版。");
  assert.equal(negPlan.submissionMode, "electronic");
  assert.equal(negPlan.rules.filter((r) => !r.autoCheckable).length, 0);

  // Mixed clause: negated signature, affirmative paper copy
  const mixedPlan = extractRulesFromNotice("报名通知\n1. 无需签字，须交纸质版 1 份至办公室。");
  assert.equal(mixedPlan.rules.some((r) => r.catalogKey === "manual_signature"), false);
  assert.equal(mixedPlan.rules.some((r) => r.catalogKey === "manual_paper_copy"), true);

  // Square photo must FAIL both portrait and landscape requirements
  const portraitRule = extractRulesFromNotice("活动照片 1 张，竖版 JPG。").rules;
  const sqEvP = evaluateMaterials(portraitRule, [{ id: "sq", originalName: "活动照片.jpg", ext: "jpg", isImage: true, size: 65000, width: 800, height: 800 }], {});
  assert.equal(sqEvP.summary.failed, 1);
  assert.ok(sqEvP.results[0].issues.some((i) => i.message.includes("正方形")));

  const landscapeRule = extractRulesFromNotice("活动照片 1 张，横版 JPG。").rules;
  const sqEvL = evaluateMaterials(landscapeRule, [{ id: "sq2", originalName: "活动照片.jpg", ext: "jpg", isImage: true, size: 65000, width: 800, height: 800 }], {});
  assert.equal(sqEvL.summary.failed, 1);
});

test("16. [P1-2] compareNotices catches orientation flip, 2->1 count decrease, and naming quote matches supplementary notice", () => {
  const dOri = compareNotices("活动照片 2 张，横版 JPG。", "活动照片 2 张，竖版 JPG。");
  assert.ok(dOri.changes.some((c) => c.id === "diff_ori_photos"));

  const dCnt = compareNotices("活动照片 2 张，JPG。", "活动照片改为 1 张，JPG。");
  assert.ok(dCnt.changes.some((c) => c.id === "diff_cnt_photos" && c.before === "2" && c.after === "1"));

  const dName = compareNotices(
    "通知\n文件命名格式：学号-姓名-材料名称",
    "补充通知\n文件命名格式：学院-学号-姓名-材料名称"
  );
  const nameChange = dName.changes.find((c) => c.id === "diff_naming");
  assert.ok(nameChange && nameChange.suppQuote.includes("学院-学号-姓名"));
});

test("17. [P1-3] HEIC/HEIF photos auto-assign to photo rule with explicit JPG export guidance", () => {
  const photoRule = extractRulesFromNotice("活动照片 1 张，JPG 格式。").rules;
  for (const name of ["IMG_0001.HEIC", "活动照片.heic"]) {
    const ev = evaluateMaterials(photoRule, [{ id: "h", originalName: name, ext: "heic", isImage: false, isHeic: true, size: 200000 }], {});
    assert.equal(ev.unmatchedFiles.length, 0, `${name} should auto-match photo rule`);
    assert.equal(ev.results[0].status, "fail");
    assert.ok(ev.results[0].issues.some((i) => i.message.includes("HEIC") && i.message.includes("JPG")));
  }
});

test("18. [P1-4] Sanitizes Windows reserved names (con .txt, CONIN$, COM0, BiDi), deduplicates AFTER sanitization, and avoids XML double-decoding", async () => {
  assert.equal(sanitizeArchivePath("con .txt"), "_con.txt");
  assert.equal(sanitizeArchivePath("CONIN$.txt"), "_CONIN$.txt");
  assert.equal(sanitizeArchivePath("COM0.pdf"), "_COM0.pdf");
  assert.equal(sanitizeArchivePath("COM¹.txt"), "_COM¹.txt");
  assert.equal(sanitizeArchivePath("a\u202eb.txt"), "ab.txt");

  const colliding = [
    { id: "f1", originalName: "CON.txt", file: new Uint8Array([1]) },
    { id: "f2", originalName: "_CON.txt", file: new Uint8Array([2]) },
    { id: "f3", originalName: "con .txt", file: new Uint8Array([3]) },
    { id: "f4", originalName: "成绩单.pdf", file: new Uint8Array([4]) },
    { id: "f5", originalName: "成绩单.pdf.", file: new Uint8Array([5]) },
    { id: "f6", originalName: "CONIN$.txt", file: new Uint8Array([6]) },
  ];
  const zip = await buildPackagedZip({
    planTitle: "冲突去重测试",
    evaluation: {
      results: [],
      summary: { passed: 0, failed: 0, warnings: 0, manualPending: 0 },
      renamePlan: colliding.map((f) => ({ fileId: f.id, targetName: f.originalName, targetFolder: "" })),
    },
    filesById: new Map(colliding.map((f) => [f.id, f])),
    useFolders: false,
    includeReceipt: true,
  });
  const back = await readZipEntries(zip);
  // 6 unique files + 1 receipt = 7 entries
  assert.equal(back.size, 7, `Expected 7 unique entries in ZIP, got ${Array.from(back.keys()).join(", ")}`);
  const receipt = new TextDecoder().decode(back.get("00_自查清单回执.txt"));
  assert.ok(receipt.includes("压缩包文件清单（共 6 份）"));

  // XML entity &amp;lt; must decode to literal &lt;, NOT <
  const xml = `<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>字面 &amp;lt;标签&amp;gt; 保留&#x0B;末尾</w:t></w:r></w:p></w:body></w:document>`;
  const docx = buildZipBytes([{ path: "word/document.xml", data: new TextEncoder().encode(xml) }]);
  const txt = await extractDocxTextFromBytes(docx);
  assert.equal(txt, "字面 &lt;标签&gt; 保留末尾");
});

test("19. [P1-5] RFC 5545 .ics rejects impossible dates, rolls 23:59 past midnight, strips ctrl chars, folds lines <=75 bytes, and scopes UIDs", () => {
  const icsBad = buildIcsCalendar("无效日期测试", [
    { isoDate: "2027-02-29", timeStr: "12:00", label: "非闰年", sourceQuote: "" },
    { isoDate: "2026-02-30", timeStr: "12:00", label: "不存在", sourceQuote: "" },
  ]);
  assert.equal(icsBad.includes("BEGIN:VEVENT"), false);

  const icsA = buildIcsCalendar("超长中文标题用于验证RFC5545七十五字节折行规则A", [
    { isoDate: "2027-01-02", timeStr: "23:59", label: "报名截止", sourceQuote: "原文\x00\x07末尾" },
  ]);
  const icsB = buildIcsCalendar("超长中文标题用于验证RFC5545七十五字节折行规则B", [
    { isoDate: "2027-01-02", timeStr: "23:59", label: "报名截止", sourceQuote: "原文" },
  ]);
  const linesA = icsA.split("\r\n");
  assert.ok(linesA.includes("DTSTART:20270102T235900"));
  assert.ok(linesA.includes("DTEND:20270103T002900"), "23:59 must roll over to next day 00:29:00");
  assert.equal(/[\x00\x07]/.test(icsA), false, "Control chars must be stripped");
  for (const ln of linesA) {
    assert.ok(Buffer.byteLength(ln, "utf8") <= 75, `Line exceeded 75 UTF-8 octets (${Buffer.byteLength(ln, "utf8")}B): ${ln}`);
  }
  const uidA = linesA.find((l) => l.startsWith("UID:"));
  const uidB = icsB.split("\r\n").find((l) => l.startsWith("UID:"));
  assert.notEqual(uidA, uidB, "Different tasks must emit distinct UIDs");
});
