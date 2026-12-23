import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as engine from "../js/rule_engine.js";
import { evaluateMaterials } from "../js/checker.js";
import { inspectLocalFile, extractPdfTextFromBytes } from "../js/doc_reader.js";
const encode = x => Buffer.from(JSON.stringify(x)).toString("base64url");
test("PII scans every emitted free-text field, including built-in edited manual reasons and deadline text", () => {
 const plan=engine.extractRulesFromNotice("通知\n须本人签字。\n申请表1份，PDF格式。");
 const manual=plan.rules.find(r=>!r.autoCheckable),auto=plan.rules.find(r=>r.autoCheckable);
 manual.humanCheckReason="联系内部电话 13800138000";
 auto.folder="private@example.com";
 plan.deadlines=[{label:"联系人 13900139000",isoDate:"2027-03-12",timeStr:"18:00",display:"123456789 学号"}];
 const m=engine.encodeSharePayloadWithMeta(plan);
 assert.ok(m.payloadObj.r.find(x=>x.ac===0).hr.includes("13800138000"));
 for(const key of ["人工核实","文件夹","截止时间"]) assert.ok(m.piiFindings.some(x=>x.includes(key)),key);
 assert.equal(engine.decodeSharePayload(m.encoded).rules.find(r=>!r.autoCheckable).humanCheckReason,manual.humanCheckReason);
 const raw=engine.formatSharePlaintextPreview(m.payloadObj);
 for(const value of ["13800138000","private@example.com","13900139000","123456789"]) assert.ok(raw.includes(value),value);
});
test("explicit count exact, range dash/en dash, lower and upper bounds",()=>{
 assert.deepEqual(engine.parseCountConstraint("照片2张"),{minCount:2,maxCount:2});
 assert.deepEqual(engine.parseCountConstraint("照片8–16张"),{minCount:8,maxCount:16});
 assert.deepEqual(engine.parseCountConstraint("至少2张"),{minCount:2,maxCount:null});
 assert.deepEqual(engine.parseCountConstraint("最多2张"),{minCount:1,maxCount:2});
 const p=engine.extractRulesFromNotice("通知\n活动照片2张，JPG格式。");
 const files=Array.from({length:3},(_,i)=>({id:"f"+i,originalName:"活动照片"+i+".jpg",ext:"jpg",size:300,isImage:true,width:1600,height:900}));
 assert.equal(evaluateMaterials(p.rules,files).summary.overallReady,false);
});
test("dates across lines, historical year, ambiguity and impossible dates",()=>{
 let p=engine.extractRulesFromNotice("2023年度申请通知\n最晚提交时间为10月20日上午11:30。");
 assert.equal(p.deadlines[0].isoDate,"2023-10-20");assert.equal(p.deadlines[0].timeStr,"11:30");
 p=engine.extractRulesFromNotice("通知\n申报时间为2025年11月4\n日至11月13日，请相关学院完成。");
 assert.equal(p.deadlines[0].isoDate,"2025-11-13");assert.equal(p.deadlines[0].needsConfirmation,true);
 assert.equal(p.deadlines[0].timeStr,"");
 p=engine.extractRulesFromNotice("通知\n截止时间：\n2027年2月30日 18:00\n面试时间：2027年2月28日 25:99");
 assert.equal(p.deadlines.length,0); assert.ok(p.warnings.some(x=>/日期|时间/.test(x)));
 p=engine.extractRulesFromNotice("通知\n材料截止：10月20日");
 assert.equal(p.deadlines[0].needsConfirmation,true);assert.equal(p.deadlines[0].timeStr,"");
 assert.ok(!engine.buildIcsCalendar(p.title,p.deadlines).includes("BEGIN:VEVENT"));
});
test("duplicate and contradictory material requirements cannot silently pass",()=>{
 const p=engine.extractRulesFromNotice("通知\n活动照片2张，JPG格式，横版。\n活动照片1张，PNG格式，竖版。");
 const f=[{id:"f",originalName:"活动照片.jpg",ext:"jpg",size:100,isImage:true,width:1600,height:900},{id:"g",originalName:"活动照片2.jpg",ext:"jpg",size:100,isImage:true,width:1600,height:900}];
 assert.ok(p.warnings.some(x=>x.includes("冲突")));
 assert.equal(evaluateMaterials(p.rules,f).summary.overallReady,false);
});
test("legacy wrong field types must not turn into passing unconstrained rules",()=>{
 const p=engine.decodeSharePayload(encode({v:1,t:"材料",r:[{nm:"申请表",ex:"pdf",mx:"1",mw:"1200"}]}));
 const ev=evaluateMaterials(p.rules,[{id:"f",originalName:"申请表.txt",ext:"txt",size:3}]);
 assert.equal(ev.summary.overallReady,false);
 assert.ok(p.warnings.some(x=>/字段|约束/.test(x)));
});
test("actual tiny fake PDF fails format validation", async()=>{
 const p=engine.extractRulesFromNotice("通知\n申请表1份，PDF格式。");
 const f=await inspectLocalFile(new File(["abc"],"申请表.pdf",{type:"application/pdf"}));
 const e=evaluateMaterials(p.rules,[f]);assert.equal(e.summary.overallReady,false);
});
test("mixed scanned page is flagged despite text page reading",async()=>{

 // A synthetic minimal two-page document with explicit page tree and one image-only page.
 const text="BT /F1 12 Tf 10 700 Td (Please submit one application form before Friday) Tj ET";
 const raw="%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >> endobj\n4 0 obj << /Type /Page /Parent 2 0 R /Contents 7 0 R >> endobj\n5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n6 0 obj << /Length "+text.length+" >>\nstream\n"+text+"\nendstream\nendobj\n7 0 obj << /Length 4 >>\nstream\nq Q\nendstream\nendobj\n%%EOF";
 const r=await extractPdfTextFromBytes(new TextEncoder().encode(raw));
 assert.equal(r.ok,true);assert.equal(r.needsManualReview,true);
 assert.ok(r.quality.unreadablePages>=1);
});

test("table rows retain independent project labels; same-date different tasks not collapsed",()=>{
 const p=engine.extractRulesFromNotice("2025年度发展助学金通知\n附录：助学金项目名称及材料提交截止时间\n材料提交截止日\n甲基金 12月8日11:30\n乙基金 12月8日11:30\n丙基金 12月10日17:30");
 assert.equal(p.deadlines.length,3);
 assert.deepEqual(p.deadlines.map(d=>[d.isoDate,d.timeStr]),[["2025-12-08","11:30"],["2025-12-08","11:30"],["2025-12-10","17:30"]]);
 assert.ok(p.deadlines.every(d=>d.needsConfirmation));
 assert.notEqual(p.deadlines[0].label,p.deadlines[1].label);
 assert.equal(engine.buildIcsCalendar(p.title,p.deadlines).includes("BEGIN:VEVENT"),false);
});
test("date and time split across a PDF text line become candidate; moved clock never automatically confirmed",()=>{
 const a=engine.extractRulesFromNotice("通知\n截止时间：2027年3月\n12日\n18:00");
 assert.equal(a.deadlines[0].isoDate,"2027-03-12");
 assert.equal(a.deadlines[0].timeStr,"18:00");
 const b=engine.extractRulesFromNotice("通知\n2022年9月20日(周二) 前发送邮件至 test@example.com 12 : 00");
 assert.equal(b.deadlines[0].isoDate,"2022-09-20");
 assert.equal(b.deadlines[0].timeStr,"12:00");assert.equal(b.deadlines[0].needsConfirmation,true);
});

test("video/word-count obligations preserve manual verification instead of disappearing",()=>{
 const p=engine.extractRulesFromNotice("通知\n活动视频1份，MP4不超过200MB，时长至少3分钟。\n实践报告1000字。");
 assert.ok(p.rules.find(r=>r.catalogKey==="video").allowedExts.includes("mp4"));
 assert.ok(p.rules.some(r=>r.catalogKey==="manual_video_duration"));
 assert.ok(p.rules.some(r=>r.catalogKey==="manual_word_count"));
});

test("contradictory optional versus required flag is not silently accepted",()=>{
 const p=engine.extractRulesFromNotice("通知\n活动照片2张，JPG格式，可选。\n活动照片2张，JPG格式，必须提交。");
 assert.ok(p.rules.some(r=>r.conflicts?.some(x=>x.includes("是否必交"))));
 assert.equal(evaluateMaterials(p.rules,[]).summary.overallReady,false);
});
test("fake PDF header and xref marker do not pass; real PDF fixture remains accepted",async()=>{
 const fake=await inspectLocalFile(new File(["%PDF-1.4\nstartxref\n0\n%%EOF"],"申请表.pdf",{type:"application/pdf"}));
 assert.equal(fake.invalidFormat,true);
 const good=await inspectLocalFile(new File([fs.readFileSync(new URL("./fixtures/pdfs/chromium_one.pdf",import.meta.url))],"申请表.pdf",{type:"application/pdf"}));
 assert.equal(good.invalidFormat,false);
});

test("count labels and diffs distinguish exact, lower bound, upper bound, range and conflict",()=>{
 assert.equal(engine.formatCountConstraint(2,2),"恰好 2 份/张");
 assert.equal(engine.formatCountConstraint(2,null),"至少 2 份/张");
 assert.equal(engine.formatCountConstraint(0,2),"最多 2 份/张");
 assert.equal(engine.formatCountConstraint(1,2),"1–2 份/张");
 assert.match(engine.formatCountConstraint(3,2),/冲突/);
 const diff=engine.compareNotices("活动照片2张，JPG格式。","活动照片至少2张，JPG格式。");
 assert.ok(diff.changes.some(x=>x.id==="diff_maxcnt_photos"&&x.summary.includes("未指定上限")));
 const diff2=engine.compareNotices("活动照片2张，JPG格式。","活动照片3张，JPG格式。");
 assert.ok(diff2.changes.some(x=>x.id==="diff_cnt_photos"&&x.summary.includes("恰好 2")&&x.summary.includes("恰好 3")));
});
