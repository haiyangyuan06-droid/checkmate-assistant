/**
 * Realistic built-in scenarios with real browser-generated synthetic files (including
 * true Canvas JPEG images with controllable pixel sizes & byte weights) so any new user
 * can experience end-to-end checking, image compression, batch renaming, and real ZIP
 * download within 15 seconds — without needing to prepare personal files first.
 */

export const PRESETS = {
  scholarship: {
    id: "scholarship",
    badge: "最热门",
    title: "2026 年度国家奖学金申请材料自查",
    subtitle: "故意埋了错命名、超大照片、漏交成绩单和手写签字项，点一下马上看效果",
    defaultProfile: { name: "林晓雨", studentId: "20230108", college: "计算机学院", role: "", school: "" },
    noticeText: `关于开展 2026 年度国家奖学金评审材料提交的通知

一、提交时间
请各位同学于 2026年10月25日 17:00 前将整理好的电子版压缩包（ZIP）发送至学院评奖邮箱。

二、需提交材料清单
1. 国家奖学金申请表 1 份，必须为 PDF 格式，单文件不超过 5MB，命名格式：「学号-姓名-国家奖学金申请表」。申请表须由本人手写签字并由辅导员审核签字。
2. 教务系统成绩单 1 份，PDF 格式，单文件不超过 3MB，命名格式：「学号-姓名-成绩单」。
3. 个人事迹材料 1 份，Word（.docx）格式，不超过 5MB，命名格式：「学号-姓名-个人事迹材料」，要求原创真实、内容详实。
4. 获奖证书或生活照 2 张，JPG 或 PNG 格式，单张大小不超过 500KB，分辨率不低于 1200×800，放入「证书与照片」文件夹，命名格式：「学号-姓名-佐证图片」。

三、打包要求
所有材料请按要求分类命名后统一打包为 ZIP 提交，切勿直接发送散乱文件。`,
    supplementaryNoticeText: `【计算机学院补充通知】2026 年度国家奖学金学院初评要求

1. 截止时间调整：为预留学院汇总与公示时间，本院提交截止时间现调整至 2026年10月22日 17:00 前（比学校总通知提前 3 天）。
2. 提交形式变更：除电子版 ZIP 外，所有申请人须同时提交 A4 双面打印的纸质版申请表 1 份，于 10月23日 12:00 前交至电信群楼 3-102 办公室。
3. 附件模板更新：学校已发布 2026新版国家奖学金申请表模板，旧版作废，请务必核对表头版本号。
4. 新增材料：请补充提交《年级成绩排名证明》1 份（PDF 格式），命名格式：「学院-学号-姓名-排名证明」。`,
  },

  practice: {
    id: "practice",
    badge: "照片规格",
    title: "2026 寒假社会实践评优材料自查",
    subtitle: "真实还原高校实践评优痛点：3 张横屏高清实拍图 + 大小限制 + 配文核实",
    defaultProfile: { name: "陈思远", studentId: "20240219", college: "电子信息学院", role: "", school: "" },
    noticeText: `2026 年寒假社会实践优秀团队评优材料提交通知

请各实践团负责人于 2026年3月15日 18:00 前提交以下电子材料（统一打包为 ZIP）：
1. 社会实践总结报告 1 份，PDF 格式，不超过 10MB，命名格式：「学院-姓名-社会实践报告」。
2. 实践活动照片 3-5 张，JPG 格式，单张不超过 800KB，分辨率不低于 1280×720，要求横屏拍摄，放入「活动照片」文件夹，命名格式：「学院-姓名-实践照片」。
3. 实践信息汇总表 1 份，Excel（.xlsx）格式，命名格式：「学院-姓名-汇总表」。
4. 每张照片须确保画面清晰、图文对应并附对应文字说明，严禁使用网络盗图。`,
    supplementaryNoticeText: `【实践团补充要求】
1. 实践活动照片数量调整为至少 4 张，单张不超过 500KB。
2. 须额外增加指导教师签字确认的《社会实践安全承诺书》1 份（PDF 格式）。`,
  },

  job: {
    id: "job",
    badge: "求职投递",
    title: "2027 秋招 AI 应用研发岗投递材料包",
    subtitle: "防投错 Word 版简历、防作品集超限、一键规范命名打包",
    defaultProfile: { name: "周明轩", studentId: "", college: "", role: "AI应用研发", school: "复旦大学" },
    noticeText: `2027 届校园招聘（AI 应用研发岗）材料投递说明

请在 2026年9月20日 23:59 前完成材料准备与投递：
1. 个人简历 1 份，仅接受 PDF 格式，不超过 2MB，命名格式：「岗位-姓名-学校-简历」。
2. 作品集或项目展示文档 1 份（可选），PDF 格式，不超过 10MB，命名格式：「岗位-姓名-学校-作品集」。
3. 请确认简历内联系方式无错别字、GitHub 与演示链接均可正常打开。`,
    supplementaryNoticeText: "",
  },
};

/**
 * Create a genuine Canvas-rendered JPEG File in browser with exact target dimensions and real byte payload.
 * Optionally pads EXIF/comment tail if testing oversized-file detection so demo compression shrinks it dramatically!
 */
async function makeDemoJpeg(filename, width, height, label, colorA, colorB, minBytes = 0) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");

  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, colorA);
  grad.addColorStop(1, colorB);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Draw crisp realistic visual grid + noisy textures so real JPEG size is substantial
  ctx.fillStyle = "rgba(255,255,255,0.14)";
  for (let i = 0; i < 40; i++) {
    ctx.fillRect((i * 97) % width, (i * 53) % height, 120, 18);
  }
  ctx.fillStyle = "#ffffff";
  ctx.font = `bold ${Math.round(width * 0.045)}px sans-serif`;
  ctx.fillText(label, Math.round(width * 0.08), Math.round(height * 0.45));
  ctx.font = `${Math.round(width * 0.028)}px sans-serif`;
  ctx.fillText(`样例实测图片 · ${width}×${height} px`, Math.round(width * 0.08), Math.round(height * 0.56));

  let blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.96));
  if (minBytes > 0 && blob.size < minBytes) {
    // Append a valid JPEG COM (comment) padding block before EOI (0xFF 0xD9) so it remains a 100% valid JPEG
    // AND compressing via canvas immediately strips the bloat and shrinks size below limit!
    const orig = new Uint8Array(await blob.arrayBuffer());
    const padLen = minBytes - orig.length;
    const out = new Uint8Array(orig.length + padLen);
    out.set(orig.subarray(0, orig.length - 2), 0);
    // Write 60KB COM chunks (0xFF 0xFE)
    let pos = orig.length - 2;
    let remaining = padLen;
    while (remaining > 4) {
      const chunkLen = Math.min(remaining - 2, 60000);
      out[pos++] = 0xff;
      out[pos++] = 0xfe;
      out[pos++] = (chunkLen >> 8) & 0xff;
      out[pos++] = chunkLen & 0xff;
      pos += chunkLen - 2;
      remaining -= chunkLen + 2;
    }
    out[out.length - 2] = 0xff;
    out[out.length - 1] = 0xd9;
    blob = new Blob([out], { type: "image/jpeg" });
  }
  return new File([blob], filename, { type: "image/jpeg", lastModified: Date.now() });
}

function makeDemoTextFile(filename, content, mime = "application/octet-stream") {
  return new File([new TextEncoder().encode(content)], filename, { type: mime, lastModified: Date.now() });
}

function makeDemoPdf(filename, label) {
  const txt="BT /F1 14 Tf 50 740 Td ("+label.replace(/[()\\]/g," ")+") Tj ET";
  const objects=[
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length "+txt.length+" >>\nstream\n"+txt+"\nendstream",
  ];
  let raw="%PDF-1.4\n";const offsets=[];
  for(const [i,obj] of objects.entries()){offsets.push(raw.length);raw+=(i+1)+" 0 obj\n"+obj+"\nendobj\n";}
  const xref=raw.length;
  raw+="xref\n0 "+(objects.length+1)+"\n0000000000 65535 f \n"+offsets.map(o=>String(o).padStart(10,"0")+" 00000 n \n").join("")+"trailer\n<< /Size "+(objects.length+1)+" /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n";
  return makeDemoTextFile(filename,raw,"application/pdf");
}
/**
 * Generate real synthetic local File objects for each preset so the user can test
 * real error detection, real image compression, real batch rename, and real ZIP download!
 */
export async function createDemoFilesForPreset(presetId) {
  if (presetId === "scholarship") {
    const bigPhoto = await makeDemoJpeg(
      "IMG_20261020_获奖证书原图.jpg",
      1920,
      1280,
      "2026 蓝桥杯一等奖证书（样例）",
      "#1e3a5f",
      "#2d6a4f",
      760 * 1024 // 760 KB (> 500 KB limit!) -> user can test 1-click real compression!
    );
    const smallPhoto = await makeDemoJpeg(
      "校园志愿活动照片.jpg",
      1440,
      960,
      "校园志愿服务现场（样例）",
      "#3d405b",
      "#81b29a",
      180 * 1024
    );
    return [
      // Wrong naming ("申请表终版2.pdf" -> needs rename to 20230108-林晓雨-国家奖学金申请表.pdf)
      makeDemoPdf("申请表终版2.pdf","Demo scholarship application form"),
      // Valid docx but wrong naming
      makeDemoTextFile("个人事迹草稿.docx", "林晓雨 2026 年度个人事迹样例文档", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
      // Intentionally omit 成绩单 so user immediately sees missing-file red alert!
      bigPhoto,
      smallPhoto,
    ];
  }

  if (presetId === "practice") {
    const p1 = await makeDemoJpeg("现场合影1.jpg", 1920, 1080, "实践团队合影（横屏高清）", "#0f4c5c", "#5f0f40", 980 * 1024); // > 800KB!
    const p2 = await makeDemoJpeg("竖拍采访图.jpg", 800, 1200, "竖屏低宽图（触发尺寸与方向提示）", "#6b2737", "#e08e45", 160 * 1024); // Portrait + width < 1280!
    // Only 2 photos (needs 3-5!) -> triggers count_low!
    return [
      makeDemoPdf("寒假社会实践报告_终版.pdf","Demo volunteer practice report"),
      makeDemoTextFile("汇总表.xlsx", "样例汇总表", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
      p1,
      p2,
    ];
  }

  if (presetId === "job") {
    return [
      // Wrong format (.docx instead of .pdf!) + wrong filename!
      makeDemoTextFile("我的简历最终版.docx", "周明轩简历样例", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
      makeDemoPdf("AI作品集.pdf","Demo portfolio"),
    ];
  }

  return [];
}
