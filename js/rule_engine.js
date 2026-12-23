/**
 * Deterministic, source-traceable Notice Rule Extractor, Notice Conflict Comparator,
 * RFC 5545 .ics Calendar Exporter, and Privacy-Locked Public Share Link Codec.
 *
 * Zero external dependencies — runs 100% offline in browser & Node.js.
 */

const CN_NUM_MAP = {
  "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
  "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
};

function parseChineseOrArabicInt(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (CN_NUM_MAP[s] != null) return CN_NUM_MAP[s];
  if (s.startsWith("十") && s.length === 2 && CN_NUM_MAP[s[1]]) return 10 + CN_NUM_MAP[s[1]];
  return null;
}

/**
 * Split messy notice text into clean logical lines/clauses preserving exact source quotes.
 */
export function splitNoticeLines(text = "") {
  return String(text)
    .replace(/\r\n/g, "\n")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Parse size expressions like "不超过 2MB", "小于500KB", "2M以内", "不少于 100KB".
 */
export function parseSizeConstraints(line) {
  let maxSizeBytes = null;
  let minSizeBytes = null;

  const toBytes = (numStr, unitStr) => {
    const val = parseFloat(numStr);
    if (!Number.isFinite(val)) return null;
    const u = unitStr.toUpperCase();
    if (u.startsWith("G")) return Math.round(val * 1024 * 1024 * 1024);
    if (u.startsWith("M")) return Math.round(val * 1024 * 1024);
    return Math.round(val * 1024);
  };

  // Range: 200KB-2MB / 500KB~5MB
  const rangeMatch = line.match(/(\d+(?:\.\d+)?)\s*(KB|K|MB|M)\s*[-~～至到]\s*(\d+(?:\.\d+)?)\s*(KB|K|MB|M)/i);
  if (rangeMatch) {
    minSizeBytes = toBytes(rangeMatch[1], rangeMatch[2]);
    maxSizeBytes = toBytes(rangeMatch[3], rangeMatch[4]);
    return { minSizeBytes, maxSizeBytes };
  }

  const maxPatterns = [
    /(?:不超过|不超|小于|低于|≤|<=|以内|最大|上限(?:为)?|控制在)\s*(\d+(?:\.\d+)?)\s*(GB|MB|KB|M|K)\b/i,
    /(\d+(?:\.\d+)?)\s*(GB|MB|KB|M|K)\s*(?:以内|以下)/i,
  ];
  for (const re of maxPatterns) {
    const m = line.match(re);
    if (m) {
      maxSizeBytes = toBytes(m[1], m[2]);
      break;
    }
  }

  const minPatterns = [
    /(?:不低于|不少于|大于|高于|≥|>=|至少)\s*(\d+(?:\.\d+)?)\s*(GB|MB|KB|M|K)\b/i,
    /(\d+(?:\.\d+)?)\s*(GB|MB|KB|M|K)\s*(?:以上)/i,
  ];
  for (const re of minPatterns) {
    const m = line.match(re);
    if (m) {
      minSizeBytes = toBytes(m[1], m[2]);
      break;
    }
  }

  return { minSizeBytes, maxSizeBytes };
}

/**
 * Parse pixel dimension / orientation requirements like "不低于 1920×1080", "宽度≥1200px", "横屏拍摄".
 */
export function parseImageConstraints(line) {
  let minWidth = null;
  let minHeight = null;
  let maxWidth = null;
  let maxHeight = null;
  let orientation = null; // "landscape" | "portrait" | null

  const dimPair = line.match(/(不超过|小于|≤|<=|不低于|不少于|至少|≥|>=|建议|要求|分辨率(?:为)?|尺寸(?:为)?)?\s*(\d{3,4})\s*[×xX*＊]\s*(\d{3,4})(?:\s*(?:px|像素))?\s*(以上|以下|以内)?/i);
  if (dimPair) {
    const prefix = (dimPair[1] || "").trim();
    const w = parseInt(dimPair[2], 10);
    const h = parseInt(dimPair[3], 10);
    const suffix = (dimPair[4] || "").trim();
    if (/不超过|小于|≤|<=/.test(prefix) || /以下|以内/.test(suffix)) {
      maxWidth = w;
      maxHeight = h;
    } else {
      minWidth = w;
      minHeight = h;
    }
  } else {
    const minW = line.match(/(?:宽|宽度|长边)\s*(?:不低于|不少于|≥|>=|至少|大于)?\s*(\d{3,4})\s*(?:px|像素)/i);
    if (minW) minWidth = parseInt(minW[1], 10);
    const minH = line.match(/(?:高|高度|短边)\s*(?:不低于|不少于|≥|>=|至少|大于)?\s*(\d{3,4})\s*(?:px|像素)/i);
    if (minH) minHeight = parseInt(minH[1], 10);
  }

  // Check "横竖版均可" / "横版或竖版均可" / "方向不限" first
  const eitherWay = /(?:横版|横屏|横构图|横向)\s*(?:或|或者|与|和|\/|、)?\s*(?:竖版|竖屏|竖构图|纵向)\s*(?:均可|皆可|都可|不限|任意|都可以|都行)|(?:横竖|竖横)(?:版|屏|构图)?\s*(?:均可|皆可|都可|不限|任意|都可以|都行)|(?:方向|构图|横竖)(?:不限|均可|任意)/.test(line);
  if (eitherWay) {
    orientation = null;
  } else {
    // Remove negated orientation clauses (e.g. "不要横版，请提交竖版", "请勿横屏拍摄") before matching positive requirements
    const cleaned = line.replace(/(?:请勿|切勿|不要|不得|禁止|严禁|不可|不能|勿用|无需|不需要|非|不是)\s*(?:使用|采用|提交|上传|拍摄)?\s*(?:横屏|横版|横构图|横向(?:拍摄|照片|构图)?|竖屏|竖版|竖构图|纵向(?:拍摄|照片|构图)?)/g, " ");
    const wantsLandscape = /(?:横屏|横版|横构图|横向(?:拍摄|照片|构图)?)/.test(cleaned);
    const wantsPortrait = /(?:竖屏|竖版|竖构图|纵向(?:拍摄|照片|构图)?)/.test(cleaned);
    if (wantsLandscape && wantsPortrait) orientation = null;
    else if (wantsLandscape) orientation = "landscape";
    else if (wantsPortrait) orientation = "portrait";
  }

  return { minWidth, minHeight, maxWidth, maxHeight, orientation };
}

/**
 * Parse allowed file extensions mentioned in a clause, indicating whether they were explicit or inferred.
 */
export function parseAllowedExtensionsWithMeta(line) {
  const low = line.toLowerCase();
  const exts = new Set();

  if (/\bpdf\b/.test(low)) exts.add("pdf");
  if (/\bdocx\b/.test(low)) exts.add("docx");
  if (/\bdoc\b/.test(low) && !/\bdocx\b/.test(low)) exts.add("doc");
  if (/\bword\b/.test(low) && !exts.has("docx") && !exts.has("doc")) {
    exts.add("docx");
    exts.add("doc");
  }
  if (/\bxlsx\b/.test(low)) exts.add("xlsx");
  if (/\bxls\b/.test(low) && !/\bxlsx\b/.test(low)) exts.add("xls");
  if (/\bexcel\b/.test(low) && !exts.has("xlsx")) {
    exts.add("xlsx");
    exts.add("xls");
  }
  if (/\bpptx?\b/.test(low)) {
    exts.add("pptx");
    if (/\bppt\b/.test(low)) exts.add("ppt");
  }
  if (/\b(?:jpg|jpeg)\b/.test(low)) {
    exts.add("jpg");
    exts.add("jpeg");
  }
  if (/\bpng\b/.test(low)) exts.add("png");
  if (/\bwebp\b/.test(low)) exts.add("webp");
  if (/\bmp4\b/.test(low)) exts.add("mp4");
  if (/\bmov\b/.test(low)) exts.add("mov");
  if (/\b(?:txt|markdown|md)\b/.test(low)) {
    if (/\btxt\b/.test(low)) exts.add("txt");
    if (/\b(?:md|markdown)\b/.test(low)) exts.add("md");
  }

  let explicitExts = exts.size > 0;
  if (!explicitExts && /(?:照片|图片|截图|证件照|合影|实拍)/.test(line)) {
    exts.add("jpg");
    exts.add("jpeg");
    exts.add("png");
  }

  return { exts: Array.from(exts), explicitExts };
}

/**
 * Parse allowed file extensions mentioned in a clause.
 */
export function parseAllowedExtensions(line) {
  return parseAllowedExtensionsWithMeta(line).exts;
}

/**
 * Parse quantity requirement like "3-5张", "至少3张", "不少于2份", "1份".
 */
export function parseCountConstraint(line) {
  line = String(line).normalize("NFKC");
  const n = "[0-9]{1,3}|[一二两三四五六七八九十]{1,3}";
  const unit = "(?:张|份|篇|个|页|幅)";
  const range = line.match(new RegExp("(" + n + ")\\s*(?:" + unit + ")?\\s*[-–—~～至到]\\s*(" + n + ")\\s*" + unit));
  if (range) {
    const lo = parseChineseOrArabicInt(range[1]), hi = parseChineseOrArabicInt(range[2]);
    if (lo != null && hi != null) return { minCount: lo, maxCount: hi };
  }
  const lower = line.match(new RegExp("(?:至少|不少于|不低于|≥|>=)\\s*(" + n + ")\\s*" + unit));
  const upper = line.match(new RegExp("(?:不超过|最多|至多|≤|<=)\\s*(" + n + ")\\s*" + unit));
  if (lower || upper) return { minCount: lower ? parseChineseOrArabicInt(lower[1]) : 1, maxCount: upper ? parseChineseOrArabicInt(upper[1]) : null };
  const exact = line.match(new RegExp("(" + n + ")\\s*" + unit));
  if (exact) {
    const v = parseChineseOrArabicInt(exact[1]);
    if (v != null) return { minCount: v, maxCount: v };
  }
  return { minCount: 1, maxCount: null };
}

/** Describe the actual lower and upper bounds without implying an exact count is open-ended. */
export function formatCountConstraint(minCount, maxCount) {
  const min = Number(minCount), max = maxCount == null ? null : Number(maxCount);
  const hasMin = minCount != null && Number.isFinite(min) && min >= 0;
  const hasMax = max != null && Number.isFinite(max) && max >= 0;
  if (hasMin && hasMax) {
    if (min > max) return `冲突（至少 ${min}、最多 ${max} 份/张）`;
    if (min === max) return `恰好 ${min} 份/张`;
    if (min === 0) return `最多 ${max} 份/张`;
    return `${min}–${max} 份/张`;
  }
  if (hasMax) return `最多 ${max} 份/张`;
  if (hasMin && min > 0) return `至少 ${min} 份/张`;
  return "未限制";
}

/**
 * Extract explicit naming pattern like "学号-姓名-奖学金申请表" or "岗位-姓名-学校-简历.pdf".
 */
export function extractNamingPattern(line) {
  const quoteMatch = line.match(/(?:命名(?:格式|规范|规则|为)?|文件名为?|统一命名为)[：:\s]*[「“"'`《]?([^{}「」“”"'`\n。；;，,]{4,48})[」”"'`》]?/);
  if (quoteMatch) {
    const pat = quoteMatch[1].trim().replace(/[。；;，,]+$/, "");
    if (/(?:学号|姓名|学院|班级|专业|岗位|学校|材料|序号|编号)/.test(pat) && /[-_—]/.test(pat)) {
      return pat.replace(/—/g, "-");
    }
  }
  const direct = line.match(/[「“"'`]((?:学号|姓名|学院|班级|岗位|学校|团队)[-_](?:[^「」“”"'`\n。；;]{2,36}))[」”"'`]/);
  if (direct) return direct[1].trim();
  return "";
}

/**
 * Extract deadlines from notice lines into structured objects suitable for diffing & .ics export.
 */
// Do not guess a year or a time silently. A plausible candidate is not an exportable deadline.
export function isExportableDeadline(dl) {
  if (!dl || dl.needsConfirmation || !/^\d{4}-\d{2}-\d{2}$/.test(dl.isoDate || "") || !/^\d{2}:\d{2}$/.test(dl.timeStr || "")) return false;
  const [y,m,d]=dl.isoDate.split("-").map(Number), [h,min]=dl.timeStr.split(":").map(Number);
  return isValidCalendarDate(y,m,d) && h>=0 && h<=23 && min>=0 && min<=59;
}

export function extractDeadlinesDetailed(rawLines) {
  const lines=(Array.isArray(rawLines)?rawLines:splitNoticeLines(rawLines)).map(l=>String(l).normalize("NFKC"));
  const deadlines=[], warnings=[], seen=new Set();
  const context=/(?:截止|截至|之前|前将|前完成|前提交|前发送|前报送|前上传|前交|前填|最晚|答辩|面试|讲座|考试|(?:申报|报名|提交|报送|申请)\s*(?:时间|日期|期间)|时间\s*[:：]|[日号]\s*(?:\d{1,2}[:：]\d{2}|[上下中晚]午?\s*\d{1,2}点)?\s*前)/;
  const dateSource="(?<!\\d)(?<!\\d:)(?:(20\\d{2})\\s*(?:年|[-/.])\\s*)?(\\d{1,2})\\s*(?:月|[-/.])\\s*(\\d{1,2})\\s*(?:[日号])?";
  const timeSource="(?:\\s*(?:\\([^)]*\\))?\\s*(上午|下午|晚上|中午|凌晨)?\\s*(\\d{1,2})(?:\\s*[:：]\\s*(\\d{1,2})|\\s*点(?:\\s*(\\d{1,2})\\s*分)?)?)?";
  const contextualYears=[...new Set(lines.join("\n").match(/20\d{2}(?=\s*年)/g)||[])].map(Number);
  const headingYears=[...new Set((lines[0]||"").match(/20\d{2}(?=\s*年)/g)||[])].map(Number);
  const inferYear=contextualYears.length===1?contextualYears[0]:headingYears.length===1?headingYears[0]:null;
  const logical=[];
  for(const l of lines){
    const prev=logical.at(-1);
    if(prev && ((/\d$/.test(prev)&&/^\s*[日号]/.test(l)) || (/年$/.test(prev)&&/^\s*\d{1,2}\s*月/.test(l)) || (/月$/.test(prev)&&/^\s*\d{1,2}\s*[日号]/.test(l)) || (context.test(prev)&&!new RegExp(dateSource).test(prev)&&new RegExp(dateSource).test(l)) || (new RegExp(dateSource).test(prev)&&/^\s*(?:\([^)]*\)\s*)?(?:上午|下午|晚上|中午)?\s*\d{1,2}[:：]\d{2}/.test(l)))) logical[logical.length-1]=prev+" "+l;
    else logical.push(l);
  }
  function labelFor(line) {
    if(/面试/.test(line))return "面试时间";
    if(/答辩/.test(line))return "答辩时间";
    if(/考试/.test(line))return "考试时间";
    if(/讲座/.test(line))return "讲座时间";
    if(/纸质版/.test(line))return "纸质版材料提交截止";
    if(/电子版/.test(line))return "电子版材料提交截止";
    if(/报名/.test(line))return "报名截止";
    if(/申报/.test(line))return "申报截止";
    return "材料提交截止";
  }
  let tableRows=0;
  for(const line of logical) {
    // A date-column heading may be followed by project rows with no repeated
    // 'deadline' keyword. Preserve each row's source/label as an unconfirmed candidate.
    if(/(?:附录|表格|项目列表).*(?:截止时间|截止日)|(?:材料|申报|报名)(?:提交)?截止日(?:期)?$/.test(line))tableRows=45;
    const inTable=tableRows>0;
    if(tableRows>0)tableRows--;
    if(!context.test(line)&&!(inTable&&new RegExp(dateSource).test(line)))continue;
    const matches=[...line.matchAll(new RegExp(dateSource+timeSource,"g"))];
    if(!matches.length){ if(/截止|截至|申报时间|报名时间|提交时间/.test(line)) warnings.push("未可靠提取日期或时刻，请核对原文："+line);continue;}
    // Date interval is a submission window: its end is a candidate, not two deadlines.
    const isRange=matches.length===2&&/^\s*(?:至|到|[-–—~～])\s*$/.test(line.slice(matches[0].index+matches[0][0].length,matches[1].index));
    const candidates=isRange?[matches[1]]:matches;
    for(const m of candidates){
      const explicitYear=m[1]?Number(m[1]):null, inheritedYear=isRange&&matches[0][1]?Number(matches[0][1]):null;
      const year=explicitYear||inheritedYear||inferYear, month=Number(m[2]),day=Number(m[3]);
      const h0=m[5];let hasTime=h0!==undefined,hour=hasTime?Number(h0):null,minute=hasTime?Number(m[6]??m[7]??0):null;
      let displacedTime=false;
      if(!hasTime&&!isRange&&matches.length===1) {
        const clocks=[...line.matchAll(/(?<!\d)(\d{1,2})\s*:\s*(\d{2})(?!\d)/g)];
        if(clocks.length===1){hour=Number(clocks[0][1]);minute=Number(clocks[0][2]);hasTime=true;displacedTime=true;}
      }
      let hh=hour;
      if(hasTime&&["下午","晚上"].includes(m[4])&&hh<12)hh+=12;
      if(hasTime&&m[4]==="凌晨"&&hh===12)hh=0;
      // Validate Gregorian day even without an explicit year; Feb29 requires year confirmation.
      if(!isValidCalendarDate(year||2000,month,day)|| (hasTime&&(hh<0||hh>23||minute<0||minute>59))){
        warnings.push("发现非法日期或时刻，未加入日历："+line);continue;
      }
      const isoDate=year?year+"-"+String(month).padStart(2,"0")+"-"+String(day).padStart(2,"0"):"";
      const timeStr=hasTime?String(hh).padStart(2,"0")+":"+String(minute).padStart(2,"0"):"";
      const reasons=[];
      if(!explicitYear) reasons.push(year?"年份由同一通知推断":"年份缺失");
      if(!hasTime) reasons.push("时刻未明确");
      if(displacedTime) reasons.push("时刻与日期位置异常，可能是 PDF 排序错乱");
      if(isRange)reasons.push("申报区间结束日期");
      if(!isRange&&matches.length>1)reasons.push("同一段含多个日期");
      if(inTable||/\||\t/.test(line))reasons.push("表格项目截止时间，须核对所属项目");
      // A reordered PDF year, e.g. 年20229月20日, is demonstrably ambiguous.
      if(/年\s*20\d{2}\d{1,2}\s*月|\d{5,}\s*月/.test(line))reasons.push("疑似年份与月份错序");
      const label=inTable?"表格截止时间："+(line.slice(0,m.index).trim().slice(0,28)||"项目归属待核对"):labelFor(line);
      const key=[label,isoDate||month+"-"+day,timeStr].join("|");
      if(seen.has(key))continue;seen.add(key);
      const display=(year?year+"年":"")+month+"月"+day+"日"+(hasTime?" "+timeStr:"（具体时刻待核对）");
      deadlines.push({label,isoDate,timeStr,month,day,hasExplicitTime:hasTime,needsConfirmation:reasons.length>0,reviewReason:reasons.join("、"),display,sourceQuote:line});
      if(reasons.length)warnings.push("截止时间待核对（"+reasons.join("、")+"）："+line);
    }
  }
  return {deadlines,warnings:[...new Set(warnings)]};
}
export function extractDeadlines(lines) { return extractDeadlinesDetailed(lines).deadlines; }


const DELIVERABLE_CATALOG = [
  { key: "application_form", name: "申请表 / 报名表", match: /(?:申请表|报名表|推荐表|申报表|登记表|评优表)/, defaultFolder: "01_核心表格", keywords: ["申请表", "报名表", "推荐表", "申报表", "登记表", "评优表", "application", "form"] },
  { key: "transcript", name: "成绩单 / 排名证明", match: /(?:成绩单|排名证明|绩点证明|教务系统成绩)/, defaultFolder: "02_证明材料", keywords: ["成绩", "绩点", "排名", "transcript", "gpa"] },
  { key: "photos", name: "活动照片 / 图片材料", match: /(?:照片|实拍图|活动图|现场图|合影|证件照|图片材料)/, defaultFolder: "03_活动照片", keywords: ["照片", "合影", "现场", "活动", "实拍", "photo", "img", "pic", "image"] },
  { key:"video", name:"视频材料", match:/(?:视频材料|活动视频|实践视频|视频|录像)/, defaultFolder:"04_视频", keywords:["视频","录像","video","mp4","mov"] },
  { key: "report", name: "个人事迹 / 实践报告 / 总结", match: /(?:事迹材料|实践报告|总结报告|调研报告|自荐信|个人陈述|心得体会|论文|作业报告)/, defaultFolder: "01_核心材料", keywords: ["事迹", "报告", "总结", "调研", "自荐", "陈述", "心得", "作业", "report", "essay"] },
  { key: "resume", name: "个人简历", match: /(?:个人简历|中文简历|英文简历|简历)/, defaultFolder: "01_简历", keywords: ["简历", "resume", "cv"] },
  { key: "portfolio", name: "作品集 / 项目附件", match: /(?:作品集|项目展示|demo|作品附件|代码压缩包)/i, defaultFolder: "02_作品与附件", keywords: ["作品集", "作品", "portfolio", "项目", "demo"] },
  { key: "certificate", name: "获奖证书 / 佐证材料", match: /(?:获奖证书|证书扫描|佐证材料|证明材料|承诺书|推荐信|在读证明|实习证明|发票|报销凭证)/, defaultFolder: "02_证明材料", keywords: ["证书", "获奖", "佐证", "证明", "承诺书", "推荐信", "发票", "凭证", "cert", "award"] },
  { key: "summary_sheet", name: "信息汇总表", match: /(?:汇总表|统计表|一览表|明细表)/, defaultFolder: "01_核心表格", keywords: ["汇总", "统计", "一览", "明细", "sheet", "summary"] },
];

const MANUAL_CHECK_TRIGGERS = [
  { key: "signature", name: "签字与盖章核验", re: /(?:手写签字|本人签字|签字|盖章|公章|院章|辅导员审核|导师签字|班主任签字)/, reason: "是否已手写签字或加盖有效公章，无法通过程序自动识别，必须由你本人核对原件/扫描件。" },
  { key: "paper_copy", name: "纸质版打印与装订", re: /(?:纸质版|纸质材料|A4\s*打印|双面打印|装订|交至.*办公室|现场提交)/i, reason: "纸质版打印质量、装订顺序及线下递交状态无法由本地文件校验代替，请提交前逐项核对。" },
  { key:"word_count",name:"核实文字字数",re:/(?:\d{2,}\s*字|字数|\d{2,}\s*词)/,reason:"请按原通知核对正文字数。本工具不能可靠自动验证正文长度。" },
  { key:"video_duration",name:"核实视频时长",re:/(?:视频|录像).*(?:\d+\s*(?:分钟|秒|小时)|时长)/,reason:"请按原通知手动核对视频时长，本工具不自动判断视频时长。" },
  { key: "content_quality", name: "内容真实性与图文对应", re: /(?:文字说明|图文对应|真实反映|原创|严禁抄袭|内容详实|无错别字|清晰可辨|正面免冠)/, reason: "文字内容质量、真实性、清晰度与照片配文是否一一对应，属于主观/语义要求，必须人工目视确认。" },
];

const NEGATION_PREFIX_RE = /(?:无需|无须|不需要|不用|不必|免去|免除|不收|不交|勿交|取消|暂不(?:需要|提交)|非必需|非强制)\s*$/;

/** True only if pattern has at least one match in text NOT preceded by a negation phrase. */
function hasAffirmativeMatch(text, re) {
  const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
  const gRe = new RegExp(re.source, flags);
  let m;
  while ((m = gRe.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    // Split at clause punctuation inside the lookbehind window so "无需签字，须交纸质版" still catches 纸质版!
    const clauseBefore = before.split(/[，,。；;！!]/).pop() || "";
    if (!NEGATION_PREFIX_RE.test(clauseBefore)) return true;
  }
  return false;
}

/**
 * Extract structured, source-traceable check rules from raw notice text.
 */
export function extractRulesFromNotice(noticeText = "") {
  const lines = splitNoticeLines(noticeText);
  if (lines.length === 0) {
    return {
      title: "未命名检查清单",
      deadlines: [],
      globalNamingPattern: "",
      needZip: false,
      submissionMode: "electronic",
      rules: [],
      warnings: ["通知内容为空，请粘贴通知或导入文档。"],
    };
  }

  // Infer clean title from first non-bullet line
  const rawTitle = lines[0].replace(/^[#*\-、.\s]+/, "").replace(/^关于/, "").trim();
  const title = rawTitle.length > 36 ? rawTitle.slice(0, 36) + "…" : (rawTitle || "材料提交自查清单");

  const dateResult = extractDeadlinesDetailed(lines);
  const deadlines = dateResult.deadlines;
  let globalNamingPattern = "";
  let globalMaxSize = null;
  let needZip = false;
  let hasPaper = false;
  let hasElectronic = false;

  for (const line of lines) {
    if (!globalNamingPattern) {
      const p = extractNamingPattern(line);
      if (p && !/(?:照片|图片|附件\d)/.test(p)) globalNamingPattern = p;
    }
    if (/(?:打包|压缩包|zip|rar)/i.test(line)) needZip = true;
    if (hasAffirmativeMatch(line, /(?:纸质版|纸质材料|A4打印|交至.*室)/i)) hasPaper = true;
    if (/(?:电子版|发送至|邮箱|系统上传|线上提交|网盘|压缩包|PDF|Word)/i.test(line)) hasElectronic = true;
    if (/(?:总大小|压缩包.*不超过|单文件.*不超过|所有文件.*不超过)/.test(line)) {
      const s = parseSizeConstraints(line);
      if (s.maxSizeBytes) globalMaxSize = s.maxSizeBytes;
    }
  }

  const conflictWarnings = [];
  const rules = [];
  const addedKeys = new Set();
  let ruleSeq = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Skip pure title line unless notice is only 1-2 lines long
    if (i === 0 && lines.length >= 3 && !/(?:需提交|提交以下|材料如下|PDF|Word|照片|申请表|简历)/i.test(line)) {
      continue;
    }

    // Check deliverables in catalog (for numbered 'A或B' lines like '4. 获奖证书或生活照 2 张', merge into one unified rule!)
    const matchedCatalogItems = DELIVERABLE_CATALOG.filter((item) => item.match.test(line));
    const isNumberedOrClause = /^(?:\d+|[一二三四五六七八九十]+)[.、)）\s]/.test(line) && /或|\/|以及|及/.test(line);
    const itemsToProcess = (matchedCatalogItems.length > 1 && isNumberedOrClause)
      ? [
          matchedCatalogItems.find((x) => x.key === "photos" && /(?:张|分辨率|横屏|竖屏|横版|竖版|jpg|png)/i.test(line)) ||
          matchedCatalogItems[0],
        ]
      : matchedCatalogItems;
    const mergedExtraKeywords = (matchedCatalogItems.length > 1 && isNumberedOrClause)
      ? matchedCatalogItems.flatMap((x) => x.keywords)
      : [];

    for (const item of itemsToProcess) {
      // Avoid duplicate generic entries unless a distinct specific name appears
      const exactLabelMatch = line.match(new RegExp(`([\\u4e00-\\u9fffA-Za-z0-9]{0,8}${item.match.source.replace(/^\(\?:/, "(?:")})`));
      const specificName = exactLabelMatch && exactLabelMatch[1].length >= 2 && exactLabelMatch[1].length <= 16
        ? exactLabelMatch[1]
        : item.name;
      const dedupKey = `${item.key}:${specificName}`;
      // Repeated deliverables must be examined; skipping them can hide contradictory requirements.
      // If same broad category already added on an earlier line, merge extra constraints into existing rule instead of duplicating
      const existing = rules.find((r) => r.catalogKey === item.key && r.autoCheckable);
      const extMeta = parseAllowedExtensionsWithMeta(line);
      const exts = extMeta.exts;
      const { minSizeBytes, maxSizeBytes } = parseSizeConstraints(line);
      const { minWidth, minHeight, maxWidth, maxHeight, orientation } = parseImageConstraints(line);
      const { minCount, maxCount } = parseCountConstraint(line);
      const lineNaming = extractNamingPattern(line);
      const folderMatch = line.match(/(?:放入|归类至|存放在|建立)[「“"'`]?([\u4e00-\u9fffA-Za-z0-9_\-]{2,16})[」”"'`]?\s*文件夹/);

      if (existing) {
        const conflict = (field, a, b) => {
          const detail = field + "（" + a + " vs " + b + "）";
          existing.conflicts = [...new Set([...(existing.conflicts || []), detail])];
          conflictWarnings.push("规则「" + existing.name + "」存在冲突：" + detail + "，须核对原文。");
        };
        if (extMeta.explicitExts && existing.allowedExts.length && !existing.inferredExts && exts.length && [...existing.allowedExts].sort().join("/") !== [...exts].sort().join("/")) conflict("文件格式",existing.allowedExts.join("/"),exts.join("/"));
        if (exts.length && (!existing.allowedExts.length || (existing.inferredExts && extMeta.explicitExts))) { existing.allowedExts = exts;existing.inferredExts = !extMeta.explicitExts; }
        for (const [key,value,label] of [["maxSizeBytes",maxSizeBytes,"大小上限"],["minSizeBytes",minSizeBytes,"大小下限"],["minWidth",minWidth,"最小宽度"],["minHeight",minHeight,"最小高度"],["maxWidth",maxWidth,"最大宽度"],["maxHeight",maxHeight,"最大高度"],["orientation",orientation,"方向"],["namingPattern",lineNaming,"命名模板"]]) {
          if(value!=null&&value!=="") {
            if(existing[key]!=null&&existing[key]!==""&&existing[key]!==value) conflict(label,existing[key],value);
            else existing[key]=value;
          }
        }
        const explicitOptional=/(?:如有|可选|非必需|自愿提交|获奖者提供)/.test(line);
        const explicitRequired=/(?:必须提交|必交|必需材料|须提交)/.test(line);
        if(explicitOptional&&existing.required)conflict("是否必交","必需","可选");
        if(explicitRequired&&!existing.required)conflict("是否必交","可选","必需");
        const explicitCount=/(?:\d+|[一二两三四五六七八九十]+)\s*(?:张|份|篇|个|幅)/.test(line);
        if(explicitCount) {
          if(existing.countExplicit&&(existing.minCount!==minCount||existing.maxCount!==maxCount)) conflict("数量",existing.minCount+"–"+(existing.maxCount??"不限"),minCount+"–"+(maxCount??"不限"));
          else {existing.minCount=minCount;existing.maxCount=maxCount;existing.countExplicit=true;}
        }
        if(folderMatch) {
          if(existing.folder&&existing.folder!==folderMatch[1]) conflict("文件夹",existing.folder,folderMatch[1]);
          else existing.folder=folderMatch[1];
        }
        if (!existing.sourceQuote.includes(line)) {
          existing.sourceQuote = `${existing.sourceQuote}\n${line}`;
        }
        continue;
      }

      addedKeys.add(item.key);
      addedKeys.add(dedupKey);
      const optional = /(?:如有|可选|非必需|自愿提交|获奖者提供)/.test(line);

      rules.push({
        id: `r_${ruleSeq++}`,
        catalogKey: item.key,
        name: specificName,
        required: !optional,
        minCount,
        maxCount,
        countExplicit: /(?:\d+|[一二两三四五六七八九十]+)\s*(?:张|份|篇|个|幅)/.test(line),
        allowedExts: exts,
        inferredExts: !extMeta.explicitExts,
        maxSizeBytes: maxSizeBytes || null,
        minSizeBytes,
        minWidth,
        minHeight,
        maxWidth,
        maxHeight,
        orientation,
        namingPattern: lineNaming || "",
        folder: folderMatch ? folderMatch[1] : (needZip ? item.defaultFolder : ""),
        keywords: Array.from(new Set([specificName, ...item.keywords, ...mergedExtraKeywords])),
        autoCheckable: true,
        humanCheckReason: "",
        sourceQuote: line,
        sourceLineIndex: i,
      });
    }

    // Check explicit manual / unverifiable requirements (skipping negated clauses like "无需签字/无需纸质版"!)
    for (const mItem of MANUAL_CHECK_TRIGGERS) {
      if (hasAffirmativeMatch(line, mItem.re) && !addedKeys.has(`manual:${mItem.key}`)) {
        addedKeys.add(`manual:${mItem.key}`);
        rules.push({
          id: `r_${ruleSeq++}`,
          catalogKey: `manual_${mItem.key}`,
          name: mItem.name,
          required: true,
          minCount: 0,
          maxCount: null,
          allowedExts: [],
          maxSizeBytes: null,
          minSizeBytes: null,
          minWidth: null,
          minHeight: null,
          maxWidth: null,
          maxHeight: null,
          orientation: null,
          namingPattern: "",
          folder: "",
          keywords: [],
          autoCheckable: false,
          humanCheckReason: mItem.reason,
          sourceQuote: line,
          sourceLineIndex: i,
        });
      }
    }
  }

  // Apply global naming pattern & global max size as sensible defaults where individual rules didn't override
  for (const r of rules) {
    if (r.autoCheckable && !r.namingPattern && globalNamingPattern) {
      r.namingPattern = globalNamingPattern.replace(/材料名称|材料名|文件名/, r.name);
    }
    if (r.autoCheckable && !r.maxSizeBytes && globalMaxSize && r.catalogKey !== "photos") {
      // Only attach global single-file size limit when phrasing specifically says 单文件
      if (/单文件|单个文件/.test(noticeText)) r.maxSizeBytes = globalMaxSize;
    }
  }

  const warnings = [...dateResult.warnings, ...new Set(conflictWarnings)];
  for (const rule of rules) {
    for(const [min,max,label] of [["minCount","maxCount","数量"],["minSizeBytes","maxSizeBytes","大小"],["minWidth","maxWidth","宽度"],["minHeight","maxHeight","高度"]]) {
      if(rule[min]!=null&&rule[max]!=null&&rule[min]>rule[max]) { rule.conflicts=[...(rule.conflicts||[]),label+"范围冲突"];warnings.push(rule.name+"："+label+"范围冲突，须核实原文"); }
    }
  }
  if (rules.filter((r) => r.autoCheckable).length === 0) {
    warnings.push("未能从通知中自动识别出具体材料条目，你可以点击下方「+ 手动添加规则」补充要求。");
  }
  if (hasPaper) {
    warnings.push("通知包含「纸质版/线下提交」要求，已自动加入人工核实清单。");
  }

  return {
    title,
    deadlines,
    globalNamingPattern,
    needZip,
    submissionMode: hasPaper && hasElectronic ? "both" : (hasPaper ? "paper" : "electronic"),
    rules,
    warnings,
  };
}

/**
 * Compare Original Notice vs Supplementary Notice to surface conflicts, deadline shifts,
 * new/changed requirements, and ambiguous priority warnings — each with dual source quotes!
 */
export function compareNotices(baseText = "", suppText = "") {
  const basePlan = extractRulesFromNotice(baseText);
  const suppPlan = extractRulesFromNotice(suppText);
  const changes = [];

  // 1. Deadline comparison
  const baseDl = basePlan.deadlines.find(d=>d.isoDate&&d.timeStr) || null;
  const suppDl = suppPlan.deadlines.find(d=>d.isoDate&&d.timeStr) || null;
  if (baseDl && suppDl && (baseDl.isoDate !== suppDl.isoDate || baseDl.timeStr !== suppDl.timeStr)) {
    const t1 = new Date(`${baseDl.isoDate}T${baseDl.timeStr}:00`).getTime();
    const t2 = new Date(`${suppDl.isoDate}T${suppDl.timeStr}:00`).getTime();
    const diffDays = Math.round((t2 - t1) / (24 * 3600 * 1000));
    const direction = t2 < t1
      ? `提前了 ${Math.max(1, Math.abs(diffDays))} 天`
      : (t2 > t1 ? `推迟了 ${Math.max(1, Math.abs(diffDays))} 天` : "具体时刻发生变化");

    const explicitOverride = /(?:以本补充通知为准|以学院要求为准|调整为|现调整至|变更为|改为)/.test(suppText);
    changes.push({
      id: "diff_deadline",
      field: "截止时间",
      severity: "high",
      summary: `截止时间发生变化（${direction}）：${baseDl.display} → ${suppDl.display}`,
      before: baseDl.display,
      after: suppDl.display,
      baseQuote: baseDl.sourceQuote,
      suppQuote: suppDl.sourceQuote,
      needsVerification: !explicitOverride || baseDl.needsConfirmation || suppDl.needsConfirmation,
      advice: explicitOverride
        ? "补充通知已写明调整后的时间，建议以最新截止时间为准并同步更新手机日历。"
        : "两份通知截止时间不一致且未明确写明谁优先，请立刻向辅导员或负责人核实（保险起见先按更早时间准备）。",
    });
  } else if (!baseDl && suppDl) {
    changes.push({
      id: "diff_deadline_added",
      field: "截止时间",
      severity: "high",
      summary: `补充通知明确了截止时间：${suppDl.display}`,
      before: "原通知未明确提及",
      after: suppDl.display,
      baseQuote: "原通知未找到明确截止时间",
      suppQuote: suppDl.sourceQuote,
      needsVerification: false,
      advice: "请记下该时间并导出至日历。",
    });
  }

  // 2. Submission mode change (e.g. electronic-only -> added paper copy)
  if (basePlan.submissionMode !== suppPlan.submissionMode && suppPlan.submissionMode !== "electronic") {
    const modeLabel = (m) => ({ electronic: "仅电子版", paper: "纸质版", both: "电子版 + 纸质版" }[m] || m);
    const paperQuote = splitNoticeLines(suppText).find((l) => /纸质|打印|办公室/.test(l)) || suppText.slice(0, 80);
    const baseModeQuote = splitNoticeLines(baseText).find((l) => /电子版|邮箱|上传|提交/.test(l)) || "原通知仅提及电子版提交";
    changes.push({
      id: "diff_submission_mode",
      field: "提交形式",
      severity: "high",
      summary: `提交形式变更：${modeLabel(basePlan.submissionMode)} → ${modeLabel(suppPlan.submissionMode)}`,
      before: modeLabel(basePlan.submissionMode),
      after: modeLabel(suppPlan.submissionMode),
      baseQuote: baseModeQuote,
      suppQuote: paperQuote,
      needsVerification: true,
      advice: "补充通知增加了线下/纸质材料要求，请提前预留打印和签字盖章时间。",
    });
  }

  // 3. Naming rule change
  if (basePlan.globalNamingPattern && suppPlan.globalNamingPattern && basePlan.globalNamingPattern !== suppPlan.globalNamingPattern) {
    const baseQuote = splitNoticeLines(baseText).find((l) => l.includes(basePlan.globalNamingPattern) || /命名/.test(l)) || basePlan.globalNamingPattern;
    const suppQuote = splitNoticeLines(suppText).find((l) => l.includes(suppPlan.globalNamingPattern) || /命名/.test(l)) || suppPlan.globalNamingPattern;
    changes.push({
      id: "diff_naming",
      field: "文件命名规范",
      severity: "medium",
      summary: `命名规则变动：「${basePlan.globalNamingPattern}」→「${suppPlan.globalNamingPattern}」`,
      before: basePlan.globalNamingPattern,
      after: suppPlan.globalNamingPattern,
      baseQuote,
      suppQuote,
      needsVerification: true,
      advice: "两份通知命名格式不同，请确认最终提交渠道要求的命名格式后再一键改名。",
    });
  }

  // 4. Template version update warning
  const tplLine = splitNoticeLines(suppText).find((l) => /(?:新版|更新.*模板|旧版作废|使用新表|v2|202\d新版)/i.test(l));
  if (tplLine) {
    changes.push({
      id: "diff_template",
      field: "附件模板版本",
      severity: "high",
      summary: "补充通知提示表格/模板已更新，请核对是否填了旧版附件",
      before: "原通知附件模板",
      after: "补充通知提及新版模板",
      baseQuote: splitNoticeLines(baseText).find((l) => /申请表|模板|附件/.test(l)) || "原通知附件",
      suppQuote: tplLine,
      needsVerification: true,
      advice: "请务必对照最新模板重新核对表头与版本号，防止因填错旧表被打回。",
    });
  }

  // 5. Compare deliverables (added rules & changed constraints)
  const hasSubmissionModeChange = changes.some((c) => c.id === "diff_submission_mode");
  const baseByKey = new Map(basePlan.rules.map((r) => [r.catalogKey, r]));
  const oriLabel = (o) => ({ landscape: "横版/横屏", portrait: "竖版/竖屏" }[o] || "不限方向");
  const fmtSize = (b) => b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(1)}MB` : `${Math.round(b / 1024)}KB`;

  for (const sr of suppPlan.rules) {
    const br = baseByKey.get(sr.catalogKey);
    if (!br) {
      if (sr.catalogKey === "manual_paper_copy" && hasSubmissionModeChange) continue;
      changes.push({
        id: `diff_add_${sr.catalogKey}`,
        field: "新增材料 / 要求",
        severity: "high",
        summary: `补充通知新增一项要求：「${sr.name}」`,
        before: "原通知未要求",
        after: sr.name,
        baseQuote: "原通知未提及此项",
        suppQuote: sr.sourceQuote,
        needsVerification: false,
        advice: sr.autoCheckable ? "请准备该材料并加入检查清单。" : sr.humanCheckReason,
      });
      continue;
    }

    if (sr.autoCheckable && br.autoCheckable) {
      // Required / optional change
      if (sr.required !== br.required) {
        changes.push({
          id: `diff_req_${sr.catalogKey}`,
          field: `${sr.name} · 必选状态`,
          severity: "medium",
          summary: `「${sr.name}」提交要求变更：${br.required ? "必交" : "可选"} → ${sr.required ? "必交" : "可选"}`,
          before: br.required ? "必交" : "可选",
          after: sr.required ? "必交" : "可选",
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请向负责人核实是否必须提交该项材料。",
        });
      }
      // Count change (BOTH increase and decrease, including 2 -> 1!)
      if (sr.minCount !== br.minCount) {
        changes.push({
          id: `diff_cnt_${sr.catalogKey}`,
          field: `${sr.name} · 数量`,
          severity: "medium",
          summary: `「${sr.name}」数量要求变化：${formatCountConstraint(br.minCount, br.maxCount)} → ${formatCountConstraint(sr.minCount, sr.maxCount)}`,
          before: `${br.minCount}`,
          after: `${sr.minCount}`,
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请按最新数量要求准备并向负责人核实。",
        });
      }
      if ((sr.maxCount ?? null) !== (br.maxCount ?? null)) {
        changes.push({
          id: `diff_maxcnt_${sr.catalogKey}`,
          field: `${sr.name} · 最多数量`,
          severity: "medium",
          summary: `「${sr.name}」数量上限变化：${br.maxCount == null ? "未指定上限" : `最多 ${br.maxCount} 份/张`} → ${sr.maxCount == null ? "未指定上限" : `最多 ${sr.maxCount} 份/张`}`,
          before: br.maxCount == null ? "未指定上限" : `${br.maxCount}`,
          after: sr.maxCount == null ? "未指定上限" : `${sr.maxCount}`,
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请勿超过最新数量上限。",
        });
      }
      // Orientation change (e.g. 横版 -> 竖版)
      if (sr.orientation && br.orientation !== sr.orientation) {
        changes.push({
          id: `diff_ori_${sr.catalogKey}`,
          field: `${sr.name} · 方向`,
          severity: "medium",
          summary: `「${sr.name}」方向要求变动：${oriLabel(br.orientation)} → ${oriLabel(sr.orientation)}`,
          before: oriLabel(br.orientation),
          after: oriLabel(sr.orientation),
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请核实最终要求是横版还是竖版，避免交错方向。",
        });
      }
      // Extension change (skip when either side only inferred generic photo exts without naming formats)
      const bExt = br.allowedExts.slice().sort().join("/");
      const sExt = sr.allowedExts.slice().sort().join("/");
      if (!sr.inferredExts && !br.inferredExts && sExt && bExt && sExt !== bExt) {
        changes.push({
          id: `diff_ext_${sr.catalogKey}`,
          field: `${sr.name} · 格式`,
          severity: "medium",
          summary: `「${sr.name}」格式要求冲突：原要求 ${bExt.toUpperCase()} → 补充要求 ${sExt.toUpperCase()}`,
          before: bExt.toUpperCase(),
          after: sExt.toUpperCase(),
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "两份文件对格式要求不一致，请向负责人核实最终接收格式。",
        });
      }
      // Size limit changes (max & min)
      if (sr.maxSizeBytes && br.maxSizeBytes && sr.maxSizeBytes !== br.maxSizeBytes) {
        changes.push({
          id: `diff_size_${sr.catalogKey}`,
          field: `${sr.name} · 大小上限`,
          severity: "medium",
          summary: `「${sr.name}」大小上限变动：${fmtSize(br.maxSizeBytes)} → ${fmtSize(sr.maxSizeBytes)}`,
          before: fmtSize(br.maxSizeBytes),
          after: fmtSize(sr.maxSizeBytes),
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: sr.maxSizeBytes > br.maxSizeBytes,
          advice: "建议按更小的上限压缩副本，两边都稳妥。",
        });
      }
      if (sr.minSizeBytes && br.minSizeBytes && sr.minSizeBytes !== br.minSizeBytes) {
        changes.push({
          id: `diff_minsize_${sr.catalogKey}`,
          field: `${sr.name} · 大小下限`,
          severity: "medium",
          summary: `「${sr.name}」大小下限变动：${fmtSize(br.minSizeBytes)} → ${fmtSize(sr.minSizeBytes)}`,
          before: fmtSize(br.minSizeBytes),
          after: fmtSize(sr.minSizeBytes),
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请确保文件达到最新最小体积要求。",
        });
      }
      // Resolution changes (min & max)
      if (sr.minWidth && br.minWidth && (sr.minWidth !== br.minWidth || sr.minHeight !== br.minHeight)) {
        changes.push({
          id: `diff_res_${sr.catalogKey}`,
          field: `${sr.name} · 最小分辨率`,
          severity: "medium",
          summary: `「${sr.name}」最小分辨率变动：${br.minWidth}×${br.minHeight || "?"} → ${sr.minWidth}×${sr.minHeight || "?"}`,
          before: `${br.minWidth}×${br.minHeight || "?"}`,
          after: `${sr.minWidth}×${sr.minHeight || "?"}`,
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请使用原图确保达到更高的像素标准。",
        });
      }
      if (sr.maxWidth && br.maxWidth && (sr.maxWidth !== br.maxWidth || sr.maxHeight !== br.maxHeight)) {
        changes.push({
          id: `diff_maxres_${sr.catalogKey}`,
          field: `${sr.name} · 最大尺寸`,
          severity: "medium",
          summary: `「${sr.name}」最大尺寸变动：${br.maxWidth}×${br.maxHeight || "?"} → ${sr.maxWidth}×${sr.maxHeight || "?"}`,
          before: `${br.maxWidth}×${br.maxHeight || "?"}`,
          after: `${sr.maxWidth}×${sr.maxHeight || "?"}`,
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请按最新尺寸上限缩放副本。",
        });
      }
      // Per-rule naming pattern change
      if (sr.namingPattern && br.namingPattern && sr.namingPattern !== br.namingPattern) {
        changes.push({
          id: `diff_rule_naming_${sr.catalogKey}`,
          field: `${sr.name} · 命名`,
          severity: "medium",
          summary: `「${sr.name}」命名规范变动：「${br.namingPattern}」→「${sr.namingPattern}」`,
          before: br.namingPattern,
          after: sr.namingPattern,
          baseQuote: br.sourceQuote,
          suppQuote: sr.sourceQuote,
          needsVerification: true,
          advice: "请确认最终命名规则后再打包。",
        });
      }
    }
  }

  return {
    basePlan,
    suppPlan,
    changes,
    summary: changes.length > 0
      ? `共发现 ${changes.length} 处变化或冲突（其中 ${changes.filter((c) => c.needsVerification).length} 处建议向负责人核实优先级）`
      : "未检测到明显的截止时间、材料条目或格式冲突，但涉及主观细则仍建议通读一遍补充通知。",
  };
}

/**
 * Generate RFC 5545 .ics calendar file content for extracted deadlines.
 * - Rejects impossible Gregorian dates (e.g. 2027-02-29, 2026-02-30).
 * - Rolls DTEND cleanly past midnight (e.g. 23:59 -> next day 00:29).
 * - Strips ASCII control chars and folds every line to <= 75 UTF-8 octets.
 * - Computes deterministic task-scoped UIDs.
 */
function sanitizeIcsInline(raw) {
  return String(raw ?? "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/[,;\\]+/g, " ")
    .trim();
}

function isValidCalendarDate(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1970 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function foldIcsLine(line) {
  const enc = new TextEncoder();
  const maxBytes = 75;
  if (enc.encode(line).length <= maxBytes) return line;
  const parts = [];
  let cur = "";
  let curLen = 0;
  for (const ch of line) {
    const chLen = enc.encode(ch).length;
    const limit = parts.length === 0 ? maxBytes : maxBytes - 1;
    if (curLen + chLen > limit && cur.length > 0) {
      parts.push(cur);
      cur = ch;
      curLen = chLen;
    } else {
      cur += ch;
      curLen += chLen;
    }
  }
  if (cur.length > 0) parts.push(cur);
  return parts.join("\r\n ");
}

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  const bytes = new TextEncoder().encode(str);
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function buildIcsCalendar(title, deadlines) {
  const safeTitle = sanitizeIcsInline(title || "材料提交提醒");
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const dtstamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;

  const events = (Array.isArray(deadlines) ? deadlines : []).flatMap((dl, idx) => {
    if (!isExportableDeadline(dl)) return [];
    const rawTime = dl.timeStr;
    const [y, m, d] = dl.isoDate.split("-").map(Number);
    const [hh, mm] = rawTime.split(":").map(Number);
    if (!isValidCalendarDate(y, m, d) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return [];

    const start = `${y}${pad(m)}${pad(d)}T${pad(hh)}${pad(mm)}00`;
    const endDate = new Date(Date.UTC(y, m - 1, d, hh, mm) + 30 * 60000);
    const end = `${endDate.getUTCFullYear()}${pad(endDate.getUTCMonth() + 1)}${pad(endDate.getUTCDate())}T${pad(endDate.getUTCHours())}${pad(endDate.getUTCMinutes())}00`;

    const safeLabel = sanitizeIcsInline(dl.label || "材料提交截止").slice(0, 40);
    const desc = String(dl.sourceQuote || "")
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .replace(/([,;\\])/g, "\\$1")
      .trim();
    const uidHash = fnv1aHex(`${safeTitle}|${start}|${safeLabel}|${idx}`);

    return [
      "BEGIN:VEVENT",
      `UID:checkmate-${y}${pad(m)}${pad(d)}-${uidHash}@checkmate-assistant`,
      "SEQUENCE:0",
      `DTSTAMP:${dtstamp}`,
      `DTSTART:${start}`,
      `DTEND:${end}`,
      `SUMMARY:【帮我看看】${safeTitle} - ${safeLabel}`,
      `DESCRIPTION:通知原文：${desc}`,
      "BEGIN:VALARM",
      "TRIGGER:-P1D",
      "ACTION:DISPLAY",
      `DESCRIPTION:距离「${safeTitle}」截止还剩 24 小时，记得检查材料！`,
      "END:VALARM",
      "BEGIN:VALARM",
      "TRIGGER:-PT2H",
      "ACTION:DISPLAY",
      `DESCRIPTION:距离「${safeTitle}」截止还剩 2 小时！`,
      "END:VALARM",
      "END:VEVENT",
    ];
  });

  const allLines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Checkmate Assistant//BangWoKanKan//ZH",
    "CALSCALE:GREGORIAN",
    ...events,
    "END:VCALENDAR",
  ];
  return allLines.map(foldIcsLine).join("\r\n") + "\r\n";
}

function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = typeof btoa === "function" ? btoa(bin) : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  if (typeof atob === "function") {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(padded, "base64"));
}

const FORBIDDEN_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

function safeStr(v, maxLen, fallback = "") {
  if (typeof v !== "string") return fallback;
  return v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, maxLen);
}

function safeInt(v, min, max, fallback = null) {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

function parseStrictBool(v, defaultVal) {
  if (v === undefined) return defaultVal;
  if (typeof v === "boolean") return v;
  if (v === 0) return false;
  if (v === 1) return true;
  throw new Error("共享清单布尔字段类型无效");
}

const SHARE_PII_PATTERNS = [
  { label: "疑似手机号", re: /(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/ },
  { label: "疑似邮箱地址", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { label: "疑似身份证号", re: /(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/ },
  { label: "疑似姓名/联系人", re: /(?:姓名|联系人)\s*[:：]\s*[\u4e00-\u9fff]{2,6}(?=$|[\s，,；;。])/ },
  { label: "疑似学号/编号", re: /(?:学号|工号|编号)\s*[:：]?\s*[A-Za-z0-9]{4,}|(?<!\d)\d{8,12}(?!\d)/ },
];

// Inspect exactly the serialized values, not the private profile or unselected source text.
// Every new free-text field is automatically covered by this walk; values never appear in warning labels.
const SHARE_FIELD_NAMES={t:"清单标题",m:"全局命名模板",nm:"规则名称",hr:"人工核实说明",np:"命名模板",fd:"文件夹",sq:"原文摘录",kw:"匹配关键词",ck:"规则类型",ex:"允许格式",or:"图片方向",l:"截止时间标签",dp:"截止时间显示",q:"截止时间原文",i:"截止日期",tm:"截止时刻",rr:"待确认原因"};
export function detectSharePii(payloadObj) {
  const findings=[];
  function walk(value,path=[]){
    if(typeof value==="string"){
      const key=path.findLast(x=>typeof x==="string");
      const field=(path[0]==="d"?"截止时间 · ":"")+(SHARE_FIELD_NAMES[key]||path.join("."));
      const normalized=value.normalize("NFKC");
      for(const p of SHARE_PII_PATTERNS)if(p.re.test(normalized))findings.push(field+"包含"+p.label);
    } else if(Array.isArray(value))value.forEach((x,i)=>walk(x,[...path,i]));
    else if(value&&typeof value==="object")for(const [k,v] of Object.entries(value))walk(v,[...path,k]);
  }
  walk(payloadObj);
  return [...new Set(findings)];
}
export function formatSharePlaintextPreview(payloadObj) {
  // Complete final serialization, including numerical constraints and *every* free-text field.
  return "字段说明：t=标题，r=规则，d=截止时间，hr=人工核实说明，fd=文件夹，kw=匹配关键词，sq=原文摘录。以下为实际链接内所有 JSON 字段（请核对，链接不是加密）：\n"+JSON.stringify(payloadObj,null,2);
}

export const SHARE_MAX_RULES = 20;
export const SHARE_MAX_DEADLINES = 3;

/**
 * Privacy-Locked Compact Share Link Codec with truncation & PII inspection metadata.
 */
export function encodeSharePayloadWithMeta(plan, opts = {}) {
  const { includeQuotes = false } = (typeof opts === "object" && opts !== null ? opts : {});
  const allRules = plan.rules || [];
  const allDeadlines = plan.deadlines || [];
  const truncatedRules = Math.max(0, allRules.length - SHARE_MAX_RULES);
  const truncatedDeadlines = Math.max(0, allDeadlines.length - SHARE_MAX_DEADLINES);

  const truncatedFields=[];
  const bounded=(value,limit,label)=>{const str=String(value??"");if(str.length>limit)truncatedFields.push(label);return str.slice(0,limit)};
  const manualReasons = new Map(MANUAL_CHECK_TRIGGERS.map((m) => [`manual_${m.key}`,m.reason]));
  const compactRules = allRules.slice(0, SHARE_MAX_RULES).map((r) => {
    const obj = { nm: bounded(r.name,40,"规则名称") };
    if (r.catalogKey) obj.ck = String(r.catalogKey).slice(0,40);
    if (!r.required) obj.rq = 0;
    if (!r.autoCheckable) {
      obj.ac = 0;
      if (r.humanCheckReason && r.humanCheckReason !== manualReasons.get(r.catalogKey)) {
        obj.hr = bounded(r.humanCheckReason,120,"人工核实说明");
      }
    } else {
      if (r.minCount !== undefined && r.minCount !== 1) obj.mn = r.minCount;
      if (r.maxCount != null) obj.mx = r.maxCount;
      if (r.allowedExts?.length) {if(r.allowedExts.length>6)truncatedFields.push("允许格式");obj.ex=r.allowedExts.slice(0,6);}
      if (r.maxSizeBytes != null) obj.ms = r.maxSizeBytes;
      if (r.minSizeBytes != null) obj.mns = r.minSizeBytes;
      if (r.minWidth != null) obj.mw = r.minWidth;
      if (r.minHeight != null) obj.mh = r.minHeight;
      if (r.maxWidth != null) obj.xw = r.maxWidth;
      if (r.maxHeight != null) obj.xh = r.maxHeight;
      if (r.orientation) obj.or = r.orientation;
      if (r.namingPattern) obj.np = bounded(r.namingPattern,60,"命名模板");
      if (r.folder) obj.fd = bounded(r.folder,32,"文件夹");
      const inCatalog = DELIVERABLE_CATALOG.some((c) => c.key === r.catalogKey);
      if (!inCatalog && r.keywords?.length) obj.kw = r.keywords.slice(0, 6).map(k=>bounded(k,24,"匹配关键词"));
    }
    if (r.conflicts?.length) obj.cf = r.conflicts.map(x=>String(x).slice(0,120)).slice(0,10);
    if (includeQuotes && r.sourceQuote) obj.sq = String(r.sourceQuote).split("\n")[0].slice(0, 55);
    return obj;
  });

  const payloadObj = {
    v: 1,
    t: String(plan.title || "材料自查清单").slice(0, 42),
    r: compactRules,
  };
  if (plan.globalNamingPattern) payloadObj.m = String(plan.globalNamingPattern).slice(0, 40);
  if (plan.needZip) payloadObj.z = 1;
  if (allDeadlines.length) {
    payloadObj.d = allDeadlines.slice(0, SHARE_MAX_DEADLINES).map((d) => ({
      l: String(d.label||"材料提交截止").slice(0,24),
      i: String(d.isoDate||"").slice(0,10),
      tm: String(d.timeStr||"").slice(0,5),
      dp: String(d.display||"").slice(0,40),
      ...(d.needsConfirmation ? {pc:1,rr:d.reviewReason||"截止时间待确认"} : {}),
      ...(includeQuotes && d.sourceQuote ? {q:String(d.sourceQuote).slice(0,80)} : {}),
    }));
  }

  const jsonBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  return {
    encoded: bytesToBase64Url(jsonBytes),
    payloadObj,
    truncatedRules,
    truncatedDeadlines,
    truncatedFields:[...new Set(truncatedFields)],
    piiFindings: detectSharePii(payloadObj),
  };
}

export function encodeSharePayload(plan, opts = {}) {
  return encodeSharePayloadWithMeta(plan, opts).encoded;
}

export function decodeSharePayload(encoded) {
  if (typeof encoded !== "string" || !encoded.trim() || encoded.length > 32768) {
    throw new Error("共享清单链接无效或过长");
  }
  const bytes = base64UrlToBytes(encoded.trim());
  const raw = JSON.parse(new TextDecoder("utf-8").decode(bytes));
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.v !== 1 || !Array.isArray(raw.r)) {
    throw new Error("共享清单链接无效或版本不兼容");
  }
  const catMap = new Map(DELIVERABLE_CATALOG.map((c) => [c.key, c.keywords]));
  const manualMap = new Map(MANUAL_CHECK_TRIGGERS.map((m) => [`manual_${m.key}`, m.reason]));
  const usedIds = new Set();
  const truncatedRules = Math.max(0, raw.r.length - 30);
  const truncatedDeadlines = Array.isArray(raw.d) ? Math.max(0, raw.d.length - 5) : 0;

  const decodeWarnings=[];
  const deadlines = Array.isArray(raw.d)
    ? raw.d.slice(0, 5).map((d) => {
        if (!d || typeof d !== "object" || Array.isArray(d)) return null;
        const isoDate=typeof d.i==="string"&&d.i.length===10?d.i:"";
        const timeStr=typeof d.tm==="string"&&d.tm.length===5?d.tm:"";
        const pending=parseStrictBool(d.pc,false);
        const [dy,dm,dd]=isoDate.split("-").map(Number);
        const validDate=/^\d{4}-\d{2}-\d{2}$/.test(isoDate)&&isValidCalendarDate(dy,dm,dd);
        const validTime=/^\d{2}:\d{2}$/.test(timeStr)&&Number(timeStr.slice(0,2))<=23&&Number(timeStr.slice(3))<=59;
        if(!validDate&&isoDate!=="" || !validTime&&timeStr!=="") {decodeWarnings.push("共享清单含非法截止时间，未采用");return null;}
        if(!validDate&&!pending){decodeWarnings.push("共享清单日期缺失，未采用");return null;}
        return {
          label:sanitizeIcsInline(safeStr(d.l,24,"材料提交截止"))||"材料提交截止",
          isoDate:validDate?isoDate:"",timeStr:validTime?timeStr:"",
          needsConfirmation:pending||!validDate||!validTime,
          reviewReason:safeStr(d.rr,120,"")||(!validDate||!validTime?"日期或时间未明确":""),
          display:validDate?isoDate+(validTime?" "+timeStr:"（时刻待核对）"):"日期待核对",
          sourceQuote:safeStr(d.q,80,""),
        };
      }).filter(Boolean)
    : [];

  const rules = raw.r.slice(0, 30).map((r, idx) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      throw new Error("共享清单规则格式无效");
    }
    const auto = parseStrictBool(r.ac, true);
    const required = parseStrictBool(r.rq, true);
    const ck = safeStr(r.ck, 40, "");
    const name = safeStr(r.nm, 40, `材料 ${idx + 1}`) || `材料 ${idx + 1}`;
    const rawId = safeStr(r.id, 32, "");
    let id = (rawId && /^[A-Za-z0-9_-]{1,32}$/.test(rawId) && !FORBIDDEN_IDS.has(rawId) && !usedIds.has(rawId))
      ? rawId
      : `sr_${idx + 1}`;
    let bump = 1;
    while (usedIds.has(id)) id = `sr_${idx + 1}_${bump++}`;
    usedIds.add(id);

    const malformed=[];
    const limits={mn:[0,100],mx:[1,100],ms:[1,2147483648],mns:[1,2147483648],mw:[1,20000],mh:[1,20000],xw:[1,20000],xh:[1,20000]};
    for(const [k,[lo,hi]] of Object.entries(limits)) if(r[k]!==undefined&&(!Number.isInteger(r[k])||r[k]<lo||r[k]>hi)) malformed.push(k);
    if(r.ex!==undefined&&(!Array.isArray(r.ex)||r.ex.length>8||r.ex.some(x=>typeof x!=="string"||!(/^[a-z0-9]{1,10}$/i.test(x))))) malformed.push("ex");
    if(r.or!==undefined&&!["landscape","portrait"].includes(r.or)) malformed.push("or");
    if(r.kw!==undefined&&(!Array.isArray(r.kw)||r.kw.length>8||r.kw.some(x=>typeof x!=="string"))) malformed.push("kw");
    for(const [k,max] of [["nm",40],["hr",120],["ck",40],["np",60],["fd",32],["sq",120]]) if(r[k]!==undefined&&(typeof r[k]!=="string"||r[k].length>max)) malformed.push(k);
    if(r.cf!==undefined&&(!Array.isArray(r.cf)||r.cf.length>10||r.cf.some(x=>typeof x!=="string"))) malformed.push("cf");
    if(malformed.length) decodeWarnings.push("共享规则字段或约束无效，已阻止自动放行（"+malformed.join(",")+"）");
    const conflicts=[...(Array.isArray(r.cf)?r.cf.filter(x=>typeof x==="string").slice(0,10).map(x=>safeStr(x,120,"")):[]),...(malformed.length?["共享规则字段不规范，请重新获取或核对公开清单"]:[])];

    const allowedExts = Array.isArray(r.ex)
      ? r.ex
          .filter((e) => typeof e === "string" && /^[a-z0-9]{1,10}$/i.test(e))
          .map((e) => e.toLowerCase())
          .slice(0, 8)
      : [];

    const extraKw = Array.isArray(r.kw)
      ? r.kw.filter((k) => typeof k === "string").map((k) => safeStr(k, 24, "")).filter(Boolean).slice(0, 8)
      : [];
    const rehydratedKw = Array.from(new Set([name, ...extraKw, ...(catMap.get(ck) || [])]));
    const orientation = (r.or === "landscape" || r.or === "portrait") ? r.or : null;

    const minCount = auto ? (r.mn === undefined ? 1 : safeInt(r.mn, 0, 100, 1)) : 0;
    const maxCount = auto ? safeInt(r.mx, 1, 100, null) : null;
    const minSizeBytes = auto ? safeInt(r.mns, 1, 2 * 1024 * 1024 * 1024, null) : null;
    const maxSizeBytes = auto ? safeInt(r.ms, 1, 2 * 1024 * 1024 * 1024, null) : null;
    const minWidth = auto ? safeInt(r.mw, 1, 20000, null) : null;
    const minHeight = auto ? safeInt(r.mh, 1, 20000, null) : null;
    const maxWidth = auto ? safeInt(r.xw, 1, 20000, null) : null;
    const maxHeight = auto ? safeInt(r.xh, 1, 20000, null) : null;

    if (maxCount !== null && maxCount < minCount) {
      throw new Error(`规则「${name}」数量范围无效（最多小于最少）`);
    }
    if (minSizeBytes !== null && maxSizeBytes !== null && maxSizeBytes < minSizeBytes) {
      throw new Error(`规则「${name}」大小范围无效（上限小于下限）`);
    }
    if (minWidth !== null && maxWidth !== null && maxWidth < minWidth) {
      throw new Error(`规则「${name}」宽度范围无效`);
    }
    if (minHeight !== null && maxHeight !== null && maxHeight < minHeight) {
      throw new Error(`规则「${name}」高度范围无效`);
    }

    return {
      id,
      conflicts,
      catalogKey: ck,
      name,
      required,
      minCount,
      maxCount,
      allowedExts: auto ? allowedExts : [],
      maxSizeBytes,
      minSizeBytes,
      minWidth,
      minHeight,
      maxWidth,
      maxHeight,
      orientation: auto ? orientation : null,
      namingPattern: auto ? safeStr(r.np, 60, "") : "",
      folder: auto ? safeStr(r.fd, 32, "") : "",
      keywords: rehydratedKw,
      autoCheckable: auto,
      humanCheckReason: safeStr(r.hr, 120, "") || manualMap.get(ck) || (auto ? "" : "该项需由你本人人工目视核实。"),
      sourceQuote: safeStr(r.sq, 120, ""),
    };
  });

  return {
    title: safeStr(raw.t, 48, "共享材料自查清单") || "共享材料自查清单",
    globalNamingPattern: safeStr(raw.m, 60, ""),
    needZip: Boolean(raw.z),
    noticeText: "",
    deadlines,
    rules,
    warnings: [
      ...decodeWarnings,
      ...(truncatedRules > 0 ? [`原链接超过上限，仅加载了前 30 条规则（省略 ${truncatedRules} 条）。`] : []),
      ...(truncatedDeadlines > 0 ? [`原链接超过上限，仅加载了前 5 个截止时间（省略 ${truncatedDeadlines} 个）。`] : []),
    ],
    truncatedRules,
    truncatedDeadlines,
  };
}
