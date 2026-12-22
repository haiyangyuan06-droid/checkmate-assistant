import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildZipBytes, crc32, readZipEntries } from "../js/zip.js";
import { extractDocxTextFromBytes, extractPdfTextFromBytes } from "../js/doc_reader.js";
import {
  buildIcsCalendar,
  compareNotices,
  decodeSharePayload,
  encodeSharePayload,
  extractRulesFromNotice,
} from "../js/rule_engine.js";
import { buildPackagedZip, evaluateMaterials } from "../js/checker.js";
import { PRESETS } from "../js/presets.js";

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
    // Missing Excel 汇总表 & only 2 photos instead of 3-5!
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

  // Now test ALL auto rules passing, while manual rule remains unchecked -> overallReady MUST stay false!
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

  // Verify using our own reader
  const readBack = await readZipEntries(zipBytes);
  assert.ok(readBack.has("00_自查清单回执.txt"));
  assert.ok(readBack.has("01_核心表格/20230108-林晓雨-国家奖学金申请表.pdf"));
  assert.ok(readBack.has("证书与照片/20230108-林晓雨-佐证图片.jpg"));

  // Independently verify CRC32, structure, and UTF-8 Chinese paths with Python's stdlib zipfile!
  const tmpZip = path.join(os.tmpdir(), `checkmate_test_${Date.now()}.zip`);
  fs.writeFileSync(tmpZip, zipBytes);
  try {
    const pyOut = execFileSync("python3", [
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
    ], { encoding: "utf-8" });
    const parsedNames = JSON.parse(pyOut);
    assert.ok(parsedNames.includes("01_核心表格/20230108-林晓雨-国家奖学金申请表.pdf"));
    assert.ok(parsedNames.includes("00_自查清单回执.txt"));
  } finally {
    fs.unlinkSync(tmpZip);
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

test("6. Shareable link stays compact, encodes ONLY public rules, and NEVER leaks personal profile or uploaded filenames", () => {
  const plan = extractRulesFromNotice(PRESETS.scholarship.noticeText);
  // Attach sensitive personal data to simulate accidental pollution on plan object
  const pollutedPlan = {
    ...plan,
    userProfile: { name: "绝密姓名张三", studentId: "99998888" },
    uploadedFiles: ["绝密成绩单_张三.pdf"],
  };

  const encoded = encodeSharePayload(pollutedPlan);
  assert.ok(encoded.length < 3000, `Share payload too long for mobile chat: ${encoded.length} chars`);
  const rawDecodedJson = Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");

  assert.equal(rawDecodedJson.includes("绝密姓名张三"), false, "Share link MUST NEVER contain personal name");
  assert.equal(rawDecodedJson.includes("99998888"), false, "Share link MUST NEVER contain student ID");
  assert.equal(rawDecodedJson.includes("绝密成绩单"), false, "Share link MUST NEVER contain uploaded file names");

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
