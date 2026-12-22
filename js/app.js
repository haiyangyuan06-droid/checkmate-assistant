/**
 * Main interactive controller for 帮我看看 (Checkmate Assistant).
 * Coordinates unified smart import, deterministic rule extraction & confirmation,
 * real local file checking, Canvas image compression, batch renaming, UTF-8 ZIP download,
 * notice conflict diffing, .ics calendar export, and privacy-locked shared links.
 */

import { evaluateMaterials, buildPackagedZip } from "./checker.js";
import {
  compressOrResizeImageCopy,
  formatBytes,
  getExtension,
  inspectLocalFile,
  isImageFileName,
  readNoticeFile,
} from "./doc_reader.js";
import { createDemoFilesForPreset, PRESETS } from "./presets.js";
import {
  buildIcsCalendar,
  compareNotices,
  decodeSharePayload,
  encodeSharePayload,
  extractRulesFromNotice,
} from "./rule_engine.js";

const $ = (id) => document.getElementById(id);

const state = {
  activeTab: "check",
  sharedMode: false,
  noticeText: "",
  plan: null, // { title, deadlines, globalNamingPattern, needZip, rules, warnings }
  files: [],  // inspected local file metadata objects
  profile: { name: "", studentId: "", college: "", role: "", school: "" },
  manualChecks: Object.create(null),
  manualAssignments: Object.create(null),
  customTargetNames: Object.create(null),
  editingRuleId: null,
  lastEvaluation: null,
  lastDiffResult: null,
  lastShareUrl: "",
};

function revokeFileUrls(f) {
  if (!f) return;
  if (f.previewUrl) { URL.revokeObjectURL(f.previewUrl); f.previewUrl = null; }
  if (f.fixedPreviewUrl) { URL.revokeObjectURL(f.fixedPreviewUrl); f.fixedPreviewUrl = null; }
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), 2600);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function updateOnlineIndicator() {
  const online = typeof navigator === "undefined" ? true : navigator.onLine;
  $("offline-text").textContent = online ? "本机离线可用" : "已断网 · 离线正常工作中";
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".mode-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  $("panel-check").classList.toggle("hidden", tab !== "check");
  $("panel-diff").classList.toggle("hidden", tab !== "diff");
  $("panel-share").classList.toggle("hidden", tab !== "share");
  if (tab === "share") renderShareTab();
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 500);
}

/**
 * Highlight the exact source quote inside the notice viewer so every check item is traceable!
 */
function highlightNoticeQuote(quote) {
  if (!quote) {
    showToast("该条规则为手动添加，无对应通知原文");
    return;
  }
  const view = $("notice-highlight-view");
  const firstLine = quote.split("\n")[0].trim();
  if (!state.noticeText) {
    view.innerHTML = `<strong>对应通知原文依据：</strong>\n<mark id="active-quote-mark">${escapeHtml(quote)}</mark>`;
  } else {
    const safeNotice = escapeHtml(state.noticeText);
    const safeQuote = escapeHtml(firstLine);
    const idx = safeNotice.indexOf(safeQuote);
    if (idx >= 0) {
      view.innerHTML =
        safeNotice.slice(0, idx) +
        `<mark id="active-quote-mark">${safeQuote}</mark>` +
        safeNotice.slice(idx + safeQuote.length);
    } else {
      view.innerHTML = safeNotice;
    }
  }
  view.classList.remove("hidden");
  $("btn-toggle-highlight").classList.remove("hidden");
  $("card-notice").classList.remove("hidden");
  view.scrollIntoView({ behavior: "smooth", block: "center" });
  const mark = document.getElementById("active-quote-mark");
  if (mark) mark.scrollIntoView({ behavior: "smooth", block: "center" });
}

function syncProfileInputs() {
  $("prof-name").value = state.profile.name || "";
  $("prof-id").value = state.profile.studentId || "";
  $("prof-college").value = state.profile.college || "";
  $("prof-role").value = state.profile.role || "";
  $("prof-school").value = state.profile.school || "";

  const allNaming = (state.plan?.rules || []).map((r) => r.namingPattern).join(" ") + " " + (state.plan?.globalNamingPattern || "");
  $("prof-extra-role").classList.toggle("hidden", !/岗位|职位/.test(allNaming));
  $("prof-extra-school").classList.toggle("hidden", !/学校|院校/.test(allNaming));
}

function readNoticeAndBuildPlan(text, sourceAlertMsg = "") {
  state.noticeText = text.trim();
  $("notice-textarea").value = state.noticeText;

  const alertEl = $("notice-read-alert");
  if (sourceAlertMsg) {
    alertEl.textContent = sourceAlertMsg;
    alertEl.className = "alert warn";
    alertEl.classList.remove("hidden");
  } else {
    alertEl.classList.add("hidden");
  }

  if (!state.noticeText) {
    state.plan = null;
    renderAll();
    return;
  }

  state.plan = extractRulesFromNotice(state.noticeText);
  state.manualChecks = Object.create(null);
  state.customTargetNames = Object.create(null);
  syncProfileInputs();
  renderAll();
}

async function addUserFiles(rawFiles) {
  const list = Array.from(rawFiles || []);
  if (list.length === 0) return;

  for (const f of list) {
    const meta = await inspectLocalFile(f);
    state.files.push(meta);
  }
  renderAll();
  showToast(`已添加 ${list.length} 个本地文件`);
}

/**
 * Smart Unified Dropzone: inspects whatever the user drops/picks and automatically routes
 * notice documents vs candidate materials so the user doesn't have to overthink!
 */
async function handleSmartDrop(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const feedback = $("smart-feedback");
  const noticeCandidates = [];
  const materialCandidates = [];

  for (const f of files) {
    const ext = getExtension(f.name);
    const looksLikeNotice = /(?:通知|要求|细则|说明|公告|指南|简章)/.test(f.name) && ["txt", "md", "docx", "pdf"].includes(ext);
    if (looksLikeNotice) {
      noticeCandidates.push(f);
    } else if (!state.plan && files.length === 1 && ["txt", "md", "docx", "pdf"].includes(ext)) {
      noticeCandidates.push(f);
    } else {
      materialCandidates.push(f);
    }
  }

  // Two notice files dropped together -> automatically offer Diff!
  if (noticeCandidates.length >= 2 && materialCandidates.length === 0) {
    const r1 = await readNoticeFile(noticeCandidates[0]);
    const r2 = await readNoticeFile(noticeCandidates[1]);
    $("diff-base-input").value = r1.text || "";
    $("diff-supp-input").value = r2.text || "";
    switchTab("diff");
    if (r1.ok && r2.ok) {
      runDiffNow();
      showToast("识别到 2 份通知，已自动为你对比变化");
    } else {
      showToast(r1.warning || r2.warning || "请核对导入的通知内容");
    }
    return;
  }

  const msgs = [];
  if (noticeCandidates.length > 0) {
    const res = await readNoticeFile(noticeCandidates[0]);
    if (res.ok) {
      readNoticeAndBuildPlan(res.text, res.warning);
      msgs.push(`已读取通知「${res.fileName}」并提取 ${state.plan.rules.length} 条要求`);
    } else {
      feedback.textContent = res.warning;
      feedback.className = "alert warn";
      feedback.classList.remove("hidden");
      return;
    }
  }

  if (materialCandidates.length > 0) {
    await addUserFiles(materialCandidates);
    msgs.push(`已载入 ${materialCandidates.length} 份待检材料`);
    if (!state.plan) {
      msgs.push("现在请把通知文字粘贴到下方第 1 步，马上开始验收");
    }
  }

  if (msgs.length > 0) {
    feedback.textContent = msgs.join("；") + "。";
    feedback.className = "alert ok";
    feedback.classList.remove("hidden");
  }
}

function renderRuleSpecTags(rule) {
  const tags = [];
  if (!rule.autoCheckable) {
    tags.push(`<span class="spec-tag" style="background:var(--warn-bg);color:var(--warn);border-color:var(--warn-border);">需人工核实</span>`);
    return tags.join("");
  }
  tags.push(`<span class="spec-tag">${rule.required ? "必需" : "可选"}</span>`);
  const minCnt = Number(rule.minCount);
  const maxCnt = rule.maxCount != null ? Number(rule.maxCount) : null;
  if (Number.isFinite(minCnt) && minCnt > 0) {
    const cnt = maxCnt != null && Number.isFinite(maxCnt) && maxCnt !== minCnt
      ? `${escapeHtml(minCnt)}–${escapeHtml(maxCnt)} 份/张`
      : (maxCnt === 1 ? "1 份" : `至少 ${escapeHtml(minCnt)} 份/张`);
    tags.push(`<span class="spec-tag">数量：${cnt}</span>`);
  }
  if (Array.isArray(rule.allowedExts) && rule.allowedExts.length > 0) {
    tags.push(`<span class="spec-tag">格式：${rule.allowedExts.map((e) => escapeHtml(String(e).toUpperCase())).join("/")}</span>`);
  }
  if (rule.maxSizeBytes != null && Number.isFinite(Number(rule.maxSizeBytes))) {
    tags.push(`<span class="spec-tag">大小 ≤ ${escapeHtml(formatBytes(Number(rule.maxSizeBytes)))}</span>`);
  }
  const minW = rule.minWidth != null && Number.isFinite(Number(rule.minWidth)) ? Number(rule.minWidth) : 0;
  const minH = rule.minHeight != null && Number.isFinite(Number(rule.minHeight)) ? Number(rule.minHeight) : 0;
  if (minW || minH) {
    tags.push(`<span class="spec-tag">分辨率 ≥ ${escapeHtml(minW)}×${escapeHtml(minH)}</span>`);
  }
  const maxW = rule.maxWidth != null && Number.isFinite(Number(rule.maxWidth)) ? Number(rule.maxWidth) : 0;
  const maxH = rule.maxHeight != null && Number.isFinite(Number(rule.maxHeight)) ? Number(rule.maxHeight) : 0;
  if (maxW || maxH) {
    tags.push(`<span class="spec-tag">分辨率 ≤ ${escapeHtml(maxW || "不限")}×${escapeHtml(maxH || "不限")}</span>`);
  }
  if (rule.orientation === "landscape" || rule.orientation === "portrait") {
    tags.push(`<span class="spec-tag">${rule.orientation === "landscape" ? "横屏" : "竖屏"}</span>`);
  }
  if (rule.namingPattern) {
    tags.push(`<span class="spec-tag">命名：${escapeHtml(rule.namingPattern)}</span>`);
  }
  if (rule.folder) {
    tags.push(`<span class="spec-tag">文件夹：${escapeHtml(rule.folder)}</span>`);
  }
  return tags.join("");
}

function renderAll() {
  const hasPlan = Boolean(state.plan);
  $("card-rules").classList.toggle("hidden", !hasPlan);
  $("card-materials").classList.toggle("hidden", !hasPlan);

  if (!hasPlan) {
    $("deadline-strip").classList.add("hidden");
    $("card-package").classList.add("hidden");
    renderShareTab();
    return;
  }

  // Deadlines bar
  const dls = state.plan.deadlines || [];
  if (dls.length > 0) {
    $("deadline-strip").classList.remove("hidden");
    $("deadline-list").innerHTML = dls
      .map((d) => `<div class="deadline-item">⏰ ${escapeHtml(d.label)}：${escapeHtml(d.display)}</div>`)
      .join("");
  } else {
    $("deadline-strip").classList.add("hidden");
  }

  // Rules card
  $("plan-title-display").textContent = state.sharedMode
    ? `${state.plan.title}（已确认的公开规则）`
    : `核对检查清单：${state.plan.title}`;

  const warnBox = $("rules-warning");
  if (state.plan.warnings?.length) {
    warnBox.textContent = state.plan.warnings.join(" ");
    warnBox.classList.remove("hidden");
  } else {
    warnBox.classList.add("hidden");
  }

  $("rule-list").innerHTML = state.plan.rules.map((r) => {
    const rid = escapeHtml(r.id);
    return `
    <div class="rule-item">
      <div class="item-top">
        <div class="item-name">${escapeHtml(r.name)}</div>
        <div style="display:flex; gap:4px; flex-shrink:0;">
          ${r.sourceQuote ? `<button class="btn btn-sm btn-ghost" type="button" data-action="quote" data-rule="${rid}">看原文</button>` : ""}
          ${!state.sharedMode ? `<button class="btn btn-sm btn-ghost" type="button" data-action="edit-rule" data-rule="${rid}">修改</button>` : ""}
          ${!state.sharedMode ? `<button class="btn btn-sm btn-ghost" type="button" data-action="del-rule" data-rule="${rid}">删</button>` : ""}
        </div>
      </div>
      <div class="tag-row">${renderRuleSpecTags(r)}</div>
      ${!r.autoCheckable ? `<div class="quote-box" style="border-left-color:var(--warn);">${escapeHtml(r.humanCheckReason)}</div>` : ""}
    </div>
  `;
  }).join("");

  // Uploaded files chips
  renderUploadedFiles();

  // Evaluate materials
  const ev = evaluateMaterials(
    state.plan.rules,
    state.files,
    state.profile,
    state.manualChecks,
    state.manualAssignments
  );
  state.lastEvaluation = ev;

  $("check-summary-area").classList.remove("hidden");
  $("stat-pass").textContent = ev.summary.passed;
  $("stat-fail").textContent = ev.summary.failed;
  $("stat-warn").textContent = ev.summary.warnings;
  $("stat-manual").textContent = ev.summary.manualPending;

  const verdictEl = $("overall-verdict-banner");
  if (state.files.length === 0) {
    verdictEl.className = "alert";
    verdictEl.textContent = "请点击上方「+ 选择材料 / 照片」放入你准备好的文件，程序会自动逐项比对。";
  } else if (ev.summary.overallReady) {
    verdictEl.className = "alert ok";
    verdictEl.textContent = "✅ 所有可自动检验项与人工核实项均已确认通过！现在可以直接在下方一键打包下载 ZIP。";
  } else {
    verdictEl.className = "alert warn";
    const parts = [];
    if (ev.summary.failed > 0) parts.push(`${ev.summary.failed} 项未通过/缺失`);
    if (ev.summary.warnings > 0) parts.push(`${ev.summary.warnings} 项需改名或调整`);
    if (ev.summary.manualPending > 0) parts.push(`${ev.summary.manualPending} 项需你本人目视核实`);
    verdictEl.textContent = `还差一步：发现 ${parts.join("，")}。已标出具体原因和一键修复按钮。`;
  }

  // Render check cards
  $("check-list").innerHTML = ev.results.map((item) => {
    const r = item.rule;
    const rid = escapeHtml(r.id);
    const pillMap = {
      pass: `<span class="status-pill pill-pass">✓ 已通过</span>`,
      manual_confirmed: `<span class="status-pill pill-pass">✓ 已人工核实</span>`,
      optional_empty: `<span class="status-pill pill-neutral">可选 · 未上传</span>`,
      fail: `<span class="status-pill pill-fail">✕ 未通过</span>`,
      warn: `<span class="status-pill pill-warn">⚠ 需调整</span>`,
      manual_pending: `<span class="status-pill pill-warn">👀 需人工核实</span>`,
    };

    const matchedHtml = item.matchedFiles.length > 0
      ? `<div class="tag-row">${item.matchedFiles.map((mf) => {
          const sz = formatBytes(mf.fixedSize ?? mf.size);
          const dim = (mf.fixedWidth ?? mf.width) ? ` · ${escapeHtml(mf.fixedWidth ?? mf.width)}×${escapeHtml(mf.fixedHeight ?? mf.height)}` : "";
          const badge = mf.fixedFile ? "（已生成压缩副本）" : "";
          return `<span class="spec-tag">📄 ${escapeHtml(mf.originalName)} (${escapeHtml(sz)}${dim})${badge}</span>`;
        }).join("")}</div>`
      : "";

    const issuesHtml = item.issues.length > 0
      ? `<ul class="issue-list">${item.issues.map((iss) =>
          `<li class="${iss.severity === "error" ? "issue-err" : "issue-warn"}">${escapeHtml(iss.message)}</li>`
        ).join("")}</ul>`
      : "";

    const fixHtml = item.fixActions.length > 0
      ? `<div class="btn-row">${item.fixActions.map((fx, i) =>
          `<button class="btn btn-primary btn-sm" type="button" data-action="fix-img" data-rule="${rid}" data-file="${escapeHtml(fx.fileId)}" data-fix-idx="${i}">✨ ${escapeHtml(fx.label)}</button>`
        ).join("")}</div>`
      : "";

    const isChecked = Object.prototype.hasOwnProperty.call(state.manualChecks, r.id) && Boolean(state.manualChecks[r.id]);
    const manualBox = !r.autoCheckable
      ? `<label class="check-toggle" style="margin-top:8px;">
           <input type="checkbox" data-action="toggle-manual" data-rule="${rid}" ${isChecked ? "checked" : ""} />
           <span>我已亲自核对这项内容无误（程序无法自动替代判断）</span>
         </label>`
      : "";

    return `
      <div class="check-item status-${escapeHtml(item.status)}">
        <div class="item-top">
          <div class="item-name">${escapeHtml(r.name)}</div>
          <div style="display:flex; align-items:center; gap:6px;">
            ${r.sourceQuote ? `<button class="btn btn-sm btn-ghost" type="button" data-action="quote" data-rule="${rid}">看原文</button>` : ""}
            ${pillMap[item.status] || ""}
          </div>
        </div>
        ${matchedHtml}
        ${issuesHtml}
        ${fixHtml}
        ${manualBox}
      </div>
    `;
  }).join("");

  // Unmatched files with manual rule reassignment dropdown
  const unmatchedEl = $("unmatched-area");
  if (ev.unmatchedFiles.length > 0) {
    const autoRules = state.plan.rules.filter((r) => r.autoCheckable);
    unmatchedEl.classList.remove("hidden");
    unmatchedEl.innerHTML = `
      <div class="alert warn">
        <strong>发现 ${ev.unmatchedFiles.length} 个未自动匹配到清单的文件</strong>（可能文件名不含关键词），你可以手动指定它属于哪一项，打包时也会一并保留：
      </div>
      <div class="file-chip-list">
        ${ev.unmatchedFiles.map((uf) => `
          <div class="file-row">
            <div class="file-row-left">
              <div class="file-name">${escapeHtml(uf.originalName)}</div>
            </div>
            <select data-action="assign-file" data-file="${escapeHtml(uf.id)}" style="width:auto; min-width:140px; padding:6px 8px; font-size:13px;">
              <option value="">归入「其他材料」</option>
              ${autoRules.map((ar) => `<option value="${escapeHtml(ar.id)}">归入：${escapeHtml(ar.name)}</option>`).join("")}
            </select>
          </div>
        `).join("")}
      </div>
    `;
  } else {
    unmatchedEl.classList.add("hidden");
  }

  // Package & batch rename card
  const hasFiles = state.files.length > 0;
  $("card-package").classList.toggle("hidden", !hasFiles);
  if (hasFiles) {
    const useFolders = $("opt-use-folders").checked;
    $("rename-preview-list").innerHTML = ev.renamePlan.map((p) => {
      const val = Object.prototype.hasOwnProperty.call(state.customTargetNames, p.fileId)
        ? state.customTargetNames[p.fileId]
        : p.targetName;
      return `
        <div class="rename-row">
          <div class="rename-old">原文件：${escapeHtml(p.originalName)} ${p.isCompressedCopy ? "· <strong style='color:var(--ok)'>已使用压缩副本</strong>" : ""}</div>
          <div class="rename-new-wrap">
            ${useFolders && p.targetFolder ? `<span class="folder-tag">📁 ${escapeHtml(p.targetFolder)}/</span>` : ""}
            <input type="text" value="${escapeHtml(val)}" data-action="edit-target-name" data-file="${escapeHtml(p.fileId)}" aria-label="目标文件名" />
          </div>
        </div>
      `;
    }).join("");
  }

  renderShareTab();
}

function renderUploadedFiles() {
  const box = $("uploaded-files-box");
  if (state.files.length === 0) {
    box.innerHTML = "";
    return;
  }
  box.innerHTML = state.files.map((f) => {
    const activeThumbUrl = f.fixedPreviewUrl || f.previewUrl;
    const thumb = activeThumbUrl
      ? `<img class="thumb" src="${escapeHtml(activeThumbUrl)}" alt="" />`
      : `<div class="thumb" style="display:grid;place-items:center;font-weight:800;font-size:11px;background:#fff;color:var(--accent);">${escapeHtml((f.ext || "FILE").toUpperCase().slice(0, 4))}</div>`;
    const dimText = (f.fixedWidth ?? f.width) ? ` · ${escapeHtml(f.fixedWidth ?? f.width)}×${escapeHtml(f.fixedHeight ?? f.height)}px` : "";
    const copyNote = f.fixedNote ? `<div style="font-size:12px;color:var(--ok);font-weight:600;">✓ ${escapeHtml(f.fixedNote)}</div>` : "";
    return `
      <div class="file-row">
        <div class="file-row-left">
          ${thumb}
          <div style="min-width:0;">
            <div class="file-name">${escapeHtml(f.originalName)}</div>
            <div class="file-meta">${escapeHtml(formatBytes(f.fixedSize ?? f.size))}${dimText}</div>
            ${copyNote}
          </div>
        </div>
        <button class="btn btn-sm btn-ghost" type="button" data-action="remove-file" data-file="${escapeHtml(f.id)}">移除</button>
      </div>
    `;
  }).join("");
}

function openRuleEditor(rule = null) {
  state.editingRuleId = rule ? rule.id : null;
  $("editor-heading").textContent = rule ? `修改规则：${rule.name}` : "添加一条新检查规则";
  $("ed-name").value = rule?.name || "";
  $("ed-exts").value = (rule?.allowedExts || []).join(", ");
  $("ed-min-count").value = rule?.minCount ?? 1;
  $("ed-max-mb").value = rule?.maxSizeBytes ? Math.round(rule.maxSizeBytes / 1024) : "";
  $("ed-min-w").value = rule?.minWidth || "";
  $("ed-min-h").value = rule?.minHeight || "";
  $("ed-naming").value = rule?.namingPattern || "";
  $("ed-folder").value = rule?.folder || "";
  $("ed-manual").checked = rule ? !rule.autoCheckable : false;
  $("rule-editor").classList.remove("hidden");
  $("ed-name").focus();
}

function saveRuleFromEditor() {
  if (!state.plan) return;
  const name = $("ed-name").value.trim();
  if (!name) {
    showToast("请填写材料名称");
    return;
  }
  const exts = $("ed-exts").value
    .split(/[,，/\s]+/)
    .map((s) => s.trim().replace(/^\./, "").toLowerCase())
    .filter(Boolean);
  const minCount = Math.max(0, parseInt($("ed-min-count").value || "1", 10));
  const maxKb = parseInt($("ed-max-mb").value || "0", 10);
  const minW = parseInt($("ed-min-w").value || "0", 10);
  const minH = parseInt($("ed-min-h").value || "0", 10);
  const naming = $("ed-naming").value.trim();
  const folder = $("ed-folder").value.trim();
  const isManual = $("ed-manual").checked;

  const updated = {
    id: state.editingRuleId || `r_custom_${Date.now()}`,
    catalogKey: state.editingRuleId ? (state.plan.rules.find((r) => r.id === state.editingRuleId)?.catalogKey || "custom") : `custom_${Date.now()}`,
    name,
    required: true,
    minCount: isManual ? 0 : minCount,
    maxCount: null,
    allowedExts: isManual ? [] : exts,
    maxSizeBytes: !isManual && maxKb > 0 ? maxKb * 1024 : null,
    minSizeBytes: null,
    minWidth: !isManual && minW > 0 ? minW : null,
    minHeight: !isManual && minH > 0 ? minH : null,
    maxWidth: null,
    maxHeight: null,
    orientation: null,
    namingPattern: isManual ? "" : naming,
    folder: isManual ? "" : folder,
    keywords: [name, ...name.split(/[\s/、]+/).filter((w) => w.length >= 2)],
    autoCheckable: !isManual,
    humanCheckReason: isManual ? "由你标记为需人工目视核实的事项，程序不会自动放行。" : "",
    sourceQuote: state.editingRuleId ? (state.plan.rules.find((r) => r.id === state.editingRuleId)?.sourceQuote || "") : "",
  };

  if (state.editingRuleId) {
    state.plan.rules = state.plan.rules.map((r) => (r.id === state.editingRuleId ? updated : r));
  } else {
    state.plan.rules.push(updated);
  }
  $("rule-editor").classList.add("hidden");
  state.editingRuleId = null;
  syncProfileInputs();
  renderAll();
  showToast("规则已更新");
}

function runDiffNow() {
  const base = $("diff-base-input").value.trim();
  const supp = $("diff-supp-input").value.trim();
  if (!base || !supp) {
    showToast("请先放入两份通知内容再对比");
    return;
  }
  const diff = compareNotices(base, supp);
  state.lastDiffResult = diff;

  $("diff-result-area").classList.remove("hidden");
  $("btn-apply-supp-to-check").classList.remove("hidden");
  const sumEl = $("diff-summary");
  sumEl.className = diff.changes.length > 0 ? "alert warn" : "alert ok";
  sumEl.textContent = diff.summary;

  $("diff-list").innerHTML = diff.changes.length === 0
    ? `<div class="diff-item">暂未发现两份通知在截止时间、数量、格式、大小或必需材料上的明显冲突。</div>`
    : diff.changes.map((c) => `
        <div class="diff-item" style="border-color:${c.severity === "high" ? "var(--err-border)" : "var(--warn-border)"};">
          <div class="item-top">
            <div class="item-name">${escapeHtml(c.field)}</div>
            <span class="status-pill ${c.needsVerification ? "pill-fail" : "pill-warn"}">${c.needsVerification ? "⚠ 建议向负责人核实" : "变动提醒"}</span>
          </div>
          <div style="margin-top:6px; font-weight:700; font-size:14px;">${escapeHtml(c.summary)}</div>
          <div class="diff-quotes">
            <div class="diff-quote-card">
              <div class="diff-quote-title">① 原通知依据</div>
              <div>${escapeHtml(c.baseQuote)}</div>
            </div>
            <div class="diff-quote-card">
              <div class="diff-quote-title">② 补充通知依据</div>
              <div>${escapeHtml(c.suppQuote)}</div>
            </div>
          </div>
          <div style="margin-top:8px; font-size:12.5px; color:var(--ink-secondary);">💡 建议：${escapeHtml(c.advice)}</div>
        </div>
      `).join("");
}

function renderShareTab() {
  const ready = Boolean(state.plan && state.plan.rules.length > 0);
  $("share-empty-tip").classList.toggle("hidden", ready);
  $("share-ready-box").classList.toggle("hidden", !ready);
  if (ready) {
    $("share-plan-name").textContent = state.plan.title;
    $("share-rule-count").textContent = state.plan.rules.length;
  }
}

function generateShareLink() {
  if (!state.plan) return;
  const includeQuotes = $("opt-share-quotes") ? $("opt-share-quotes").checked : true;
  const encoded = encodeSharePayload(state.plan, { includeQuotes });
  const baseUrl = window.location.href.split("#")[0];
  const shareUrl = `${baseUrl}#check=${encoded}`;
  state.lastShareUrl = shareUrl;

  const dlText = state.plan.deadlines?.[0] ? `\n⏰ 截止时间：${state.plan.deadlines[0].display}` : "";
  const msg = `【${state.plan.title}】材料自查链接${dlText}\n请大家提交前点开链接自查一下有没有漏文件、错格式或命名不对（免注册，材料只在自己手机本地检查，不上传任何服务器，还能一键改名打包 ZIP）：\n${shareUrl}`;

  $("share-url-text").textContent = shareUrl;
  $("share-wechat-msg").textContent = msg;
  $("share-output").classList.remove("hidden");
  $("btn-preview-shared").classList.remove("hidden");
  showToast("专属公开自查链接已生成（不含任何个人文件）");
}

function enterSharedMode(payload) {
  state.files.forEach(revokeFileUrls);
  state.sharedMode = true;
  state.noticeText = payload.noticeText || "";
  state.plan = {
    title: String(payload.title || "共享材料自查清单"),
    deadlines: payload.deadlines || [],
    globalNamingPattern: payload.globalNamingPattern || "",
    needZip: payload.needZip,
    rules: payload.rules || [],
    warnings: [],
  };
  state.files = [];
  state.profile = { name: "", studentId: "", college: "", role: "", school: "" };
  state.manualChecks = Object.create(null);
  state.manualAssignments = Object.create(null);
  state.customTargetNames = Object.create(null);

  $("shared-banner").classList.remove("hidden");
  $("hero-section").classList.add("hidden");
  $("mode-tabs").classList.add("hidden");
  $("card-notice").classList.add("hidden");
  $("btn-add-rule").classList.add("hidden");
  switchTab("check");
  syncProfileInputs();
  renderAll();
}

function exitSharedMode() {
  state.sharedMode = false;
  if (window.location.hash.startsWith("#check=")) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  $("shared-banner").classList.add("hidden");
  $("hero-section").classList.remove("hidden");
  $("mode-tabs").classList.remove("hidden");
  $("card-notice").classList.remove("hidden");
  $("btn-add-rule").classList.remove("hidden");
  renderAll();
}

async function loadPreset(presetId) {
  const p = PRESETS[presetId];
  if (!p) return;
  state.files.forEach(revokeFileUrls);
  exitSharedMode();
  state.files = [];
  state.manualAssignments = Object.create(null);
  state.profile = { ...p.defaultProfile };
  readNoticeAndBuildPlan(p.noticeText);
  const demoFiles = await createDemoFilesForPreset(presetId);
  await addUserFiles(demoFiles);
  if (p.supplementaryNoticeText) {
    $("diff-base-input").value = p.noticeText;
    $("diff-supp-input").value = p.supplementaryNoticeText;
  }
  showToast(`已载入「${p.title}」与 ${demoFiles.length} 个实测样例文件`);
  $("card-materials").scrollIntoView({ behavior: "smooth", block: "start" });
}

function bindEvents() {
  window.addEventListener("online", updateOnlineIndicator);
  window.addEventListener("offline", updateOnlineIndicator);
  updateOnlineIndicator();

  // Tabs
  document.querySelectorAll(".mode-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Smart Dropzone
  const dz = $("smart-dropzone");
  const smartInput = $("smart-file-input");
  dz.addEventListener("click", () => smartInput.click());
  dz.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); smartInput.click(); }
  });
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    handleSmartDrop(e.dataTransfer.files);
  });
  smartInput.addEventListener("change", (e) => {
    handleSmartDrop(e.target.files);
    e.target.value = "";
  });

  // Presets
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => loadPreset(btn.dataset.preset));
  });

  // Notice file import & extract
  $("btn-import-notice").addEventListener("click", () => $("notice-file-input").click());
  $("notice-file-input").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const res = await readNoticeFile(f);
    if (res.ok) {
      readNoticeAndBuildPlan(res.text, res.warning);
      showToast(`已读取「${f.name}」并生成清单`);
    } else {
      const a = $("notice-read-alert");
      a.textContent = res.warning;
      a.className = "alert warn";
      a.classList.remove("hidden");
    }
    e.target.value = "";
  });

  $("btn-extract-rules").addEventListener("click", () => {
    const txt = $("notice-textarea").value.trim();
    if (!txt) {
      showToast("请先粘贴或导入通知内容");
      return;
    }
    readNoticeAndBuildPlan(txt);
    showToast(`已提取 ${state.plan.rules.length} 条检查要求`);
  });

  $("btn-toggle-highlight").addEventListener("click", () => {
    $("notice-highlight-view").classList.add("hidden");
    $("btn-toggle-highlight").classList.add("hidden");
    if (state.sharedMode) $("card-notice").classList.add("hidden");
  });

  // Export .ics calendar
  $("btn-export-ics").addEventListener("click", () => {
    if (!state.plan?.deadlines?.length) return;
    const safeTitle = String(state.plan.title || "材料提交提醒");
    const ics = buildIcsCalendar(safeTitle, state.plan.deadlines);
    triggerDownload(new Blob([ics], { type: "text/calendar;charset=utf-8" }), `${safeTitle.slice(0, 20)}_截止提醒.ics`);
    showToast("已导出日历文件 (.ics)，点击即可加入手机日历");
  });

  // Rule Editor
  $("btn-add-rule").addEventListener("click", () => openRuleEditor(null));
  $("btn-save-rule").addEventListener("click", saveRuleFromEditor);
  $("btn-cancel-rule").addEventListener("click", () => {
    $("rule-editor").classList.add("hidden");
    state.editingRuleId = null;
  });

  // Pick material files
  $("btn-pick-materials").addEventListener("click", () => $("materials-file-input").click());
  $("materials-file-input").addEventListener("change", (e) => {
    addUserFiles(e.target.files);
    e.target.value = "";
  });

  // Profile fields live re-check
  const bindProfileField = (id, key) => {
    $(id).addEventListener("input", (e) => {
      state.profile[key] = e.target.value;
      renderAll();
    });
  };
  bindProfileField("prof-name", "name");
  bindProfileField("prof-id", "studentId");
  bindProfileField("prof-college", "college");
  bindProfileField("prof-role", "role");
  bindProfileField("prof-school", "school");

  // Packaging options
  $("opt-use-folders").addEventListener("change", renderAll);

  // Download ZIP
  $("btn-download-zip").addEventListener("click", async () => {
    if (!state.lastEvaluation || state.files.length === 0) return;
    const filesById = new Map(state.files.map((f) => [f.id, f]));
    const zipBytes = await buildPackagedZip({
      planTitle: String(state.plan?.title || "整理好的材料"),
      evaluation: state.lastEvaluation,
      filesById,
      customTargetNames: state.customTargetNames,
      useFolders: $("opt-use-folders").checked,
      includeReceipt: $("opt-include-receipt").checked,
    });
    const safePrefix = [state.profile.studentId, state.profile.name, String(state.plan?.title || "").slice(0, 14)]
      .filter((s) => s && s.trim())
      .join("-") || "整理好的材料";
    triggerDownload(new Blob([zipBytes], { type: "application/zip" }), `${safePrefix}.zip`);
    showToast("ZIP 打包下载已开始（原文件保留未改动）");
  });

  // Delegated events inside check/rules/files/rename panels
  document.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === "quote") {
      const rule = state.plan?.rules.find((r) => r.id === btn.dataset.rule);
      if (rule) highlightNoticeQuote(rule.sourceQuote);
    } else if (action === "edit-rule") {
      const rule = state.plan?.rules.find((r) => r.id === btn.dataset.rule);
      if (rule) openRuleEditor(rule);
    } else if (action === "del-rule") {
      state.plan.rules = state.plan.rules.filter((r) => r.id !== btn.dataset.rule);
      renderAll();
      showToast("已移除该规则");
    } else if (action === "remove-file") {
      const target = state.files.find((f) => f.id === btn.dataset.file);
      revokeFileUrls(target);
      state.files = state.files.filter((f) => f.id !== btn.dataset.file);
      delete state.customTargetNames[btn.dataset.file];
      renderAll();
    } else if (action === "fix-img") {
      const ruleResult = state.lastEvaluation?.results.find((x) => x.rule.id === btn.dataset.rule);
      const fix = ruleResult?.fixActions[Number(btn.dataset.fixIdx)];
      const fileMeta = state.files.find((f) => f.id === btn.dataset.file);
      if (!fix || !fileMeta) return;
      btn.disabled = true;
      btn.textContent = "本地处理中…";
      try {
        const res = await compressOrResizeImageCopy(fileMeta, fix.opts);
        if (fileMeta.fixedPreviewUrl) URL.revokeObjectURL(fileMeta.fixedPreviewUrl);
        fileMeta.fixedFile = res.file;
        fileMeta.fixedPreviewUrl = res.previewUrl;
        fileMeta.fixedWidth = res.width;
        fileMeta.fixedHeight = res.height;
        fileMeta.fixedSize = res.size;
        fileMeta.fixedNote = res.note;
        renderAll();
        showToast(res.note);
      } catch (err) {
        showToast(`图片处理失败：${err.message}`);
        btn.disabled = false;
      }
    }
  });

  document.addEventListener("change", (e) => {
    const el = e.target;
    if (el.dataset?.action === "toggle-manual") {
      state.manualChecks[el.dataset.rule] = el.checked;
      renderAll();
    } else if (el.dataset?.action === "assign-file") {
      if (el.value) state.manualAssignments[el.dataset.file] = el.value;
      else delete state.manualAssignments[el.dataset.file];
      renderAll();
    }
  });

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (el.dataset?.action === "edit-target-name") {
      state.customTargetNames[el.dataset.file] = el.value;
    }
  });

  // Diff Tab
  $("btn-load-diff-demo").addEventListener("click", () => {
    $("diff-base-input").value = PRESETS.scholarship.noticeText;
    $("diff-supp-input").value = PRESETS.scholarship.supplementaryNoticeText;
    runDiffNow();
  });

  $("btn-run-diff").addEventListener("click", runDiffNow);

  $("btn-apply-supp-to-check").addEventListener("click", () => {
    const merged = `${$("diff-base-input").value.trim()}\n\n${$("diff-supp-input").value.trim()}`;
    readNoticeAndBuildPlan(merged, "已合并原通知与补充通知提取规则，请核对下方截止时间与新增项。");
    switchTab("check");
    showToast("已带入合并后的检查清单");
  });

  const wireDiffImport = (btnId, inputId, textareaId) => {
    $(btnId).addEventListener("click", () => $(inputId).click());
    $(inputId).addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const res = await readNoticeFile(f);
      if (res.ok) $(textareaId).value = res.text;
      showToast(res.ok ? `已导入「${f.name}」` : res.warning);
      e.target.value = "";
    });
  };
  wireDiffImport("btn-import-diff-base", "diff-base-file", "diff-base-input");
  wireDiffImport("btn-import-diff-supp", "diff-supp-file", "diff-supp-input");

  // Share Tab
  $("btn-generate-share").addEventListener("click", generateShareLink);
  $("btn-preview-shared").addEventListener("click", () => {
    if (!state.lastShareUrl) return;
    try {
      const hash = state.lastShareUrl.split("#check=")[1];
      const decoded = decodeSharePayload(hash);
      if (decoded) enterSharedMode(decoded);
    } catch {
      exitSharedMode();
      showToast("共享链接无效或已损坏，已返回默认主页");
    }
  });
  $("btn-copy-url").addEventListener("click", async () => {
    await copyToClipboard(state.lastShareUrl);
    showToast("已复制专属检查链接");
  });
  $("btn-copy-msg").addEventListener("click", async () => {
    await copyToClipboard($("share-wechat-msg").textContent);
    showToast("已复制微信群通知话术");
  });
  $("btn-exit-shared").addEventListener("click", exitSharedMode);

  // Clear all local state
  $("btn-clear-all").addEventListener("click", () => {
    state.files.forEach(revokeFileUrls);
    state.noticeText = "";
    state.plan = null;
    state.files = [];
    state.profile = { name: "", studentId: "", college: "", role: "", school: "" };
    state.manualChecks = Object.create(null);
    state.manualAssignments = Object.create(null);
    state.customTargetNames = Object.create(null);
    $("notice-textarea").value = "";
    $("smart-feedback").classList.add("hidden");
    $("notice-read-alert").classList.add("hidden");
    $("notice-highlight-view").classList.add("hidden");
    $("diff-base-input").value = "";
    $("diff-supp-input").value = "";
    $("diff-result-area").classList.add("hidden");
    $("share-output").classList.add("hidden");
    exitSharedMode();
    showToast("已清空全部本机临时数据");
  });
}

async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* fallback */ }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  document.body.removeChild(ta);
}

function initFromHash() {
  const hash = window.location.hash || "";
  if (hash.startsWith("#check=")) {
    try {
      const decoded = decodeSharePayload(hash.slice("#check=".length));
      if (decoded) {
        enterSharedMode(decoded);
        return;
      }
    } catch {
      state.plan = null;
      exitSharedMode();
      showToast("共享链接解析失败，已进入默认主页");
      return;
    }
  }
  renderAll();
}

bindEvents();
initFromHash();
