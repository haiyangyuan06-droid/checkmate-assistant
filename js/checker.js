/**
 * Deterministic Material Verifier & Non-Destructive Repair / Packaging Planner.
 *
 * Design principles:
 * - Every deterministic requirement (count, format, byte size, pixel resolution, orientation,
 *   naming convention) is verified strictly by code — NEVER guessed.
 * - Subjective / physical requirements (signature, stamp, paper print, content accuracy)
 *   are explicitly flagged `manual_pending` until the user ticks them off — NEVER falsely passed!
 * - File renames & image compressions always output clean copies; original files stay untouched.
 */

import { formatBytes, getExtension, isImageFileName } from "./doc_reader.js";
import { buildZipBytes, sanitizeArchivePath } from "./zip.js";

/**
 * Render a naming template like "学号-姓名-奖学金申请表" with user profile fields.
 */
export function renderExpectedBaseName(pattern, ruleName, profile = {}, seqIndex = null, totalCount = 1) {
  const name = (profile.name || "").trim() || "姓名";
  const studentId = (profile.studentId || "").trim() || "学号";
  const college = (profile.college || "").trim() || "学院";
  const role = (profile.role || "").trim() || "岗位";
  const school = (profile.school || "").trim() || "学校";

  let base = (pattern || `${studentId}-${name}-${ruleName}`).trim();
  base = base.replace(/\.(pdf|docx?|xlsx?|pptx?|jpe?g|png|webp|txt|zip)$/i, "");
  base = base
    .replace(/学号|编号/g, studentId)
    .replace(/姓名/g, name)
    .replace(/学院|院系|部门/g, college)
    .replace(/岗位|职位/g, role)
    .replace(/学校|院校/g, school)
    .replace(/材料名称|材料名|文件名/g, ruleName)
    .replace(/序号/g, seqIndex != null ? String(seqIndex).padStart(2, "0") : "01");

  if (totalCount > 1 && seqIndex != null && !base.endsWith(String(seqIndex)) && !base.endsWith(String(seqIndex).padStart(2, "0"))) {
    base = `${base}_${String(seqIndex).padStart(2, "0")}`;
  }
  return base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/\s+/g, "");
}

/**
 * Score how well a local file matches a specific check rule (used for automatic assignment).
 */
function scoreFileToRule(fileMeta, rule) {
  if (!rule.autoCheckable) return -1;
  const nameLow = fileMeta.originalName.toLowerCase();
  const ext = fileMeta.ext || getExtension(fileMeta.originalName);
  const isHeic = Boolean(fileMeta.isHeic) || ext === "heic" || ext === "heif";
  const isImg = Boolean(fileMeta.isImage ?? isImageFileName(fileMeta.originalName, fileMeta.mime));
  const isImgOrHeic = isImg || isHeic;

  // Strong separation: image/HEIC rules vs document rules
  const ruleIsPhoto = rule.catalogKey === "photos" || (rule.allowedExts.length > 0 && rule.allowedExts.every((e) => ["jpg", "jpeg", "png", "webp"].includes(e)));
  if (ruleIsPhoto && !isImgOrHeic) return -1;
  if (!ruleIsPhoto && isImgOrHeic && !rule.allowedExts.some((e) => ["jpg", "jpeg", "png", "webp"].includes(e))) {
    // Allow image matching certificate/transcript ONLY if filename clearly matches keyword (e.g. 获奖证书.jpg)
    const explicitHit = (rule.keywords || []).some((kw) => kw && nameLow.includes(kw.toLowerCase()));
    if (!explicitHit) return -1;
  }

  let score = 0;
  // Keyword hits in filename
  for (const kw of (rule.keywords || [])) {
    if (!kw || kw.length < 2) continue;
    if (nameLow.includes(kw.toLowerCase())) {
      score += kw.length >= 3 ? 6 : 4;
    }
  }
  // Direct rule name tokens
  const ruleStem = rule.name.replace(/[\/、\s]+/g, " ").split(" ").filter((t) => t.length >= 2);
  for (const tok of ruleStem) {
    if (nameLow.includes(tok.toLowerCase())) score += 5;
  }

  // Extension compatibility bonus (HEIC auto-matches photo rules so user gets explicit JPG conversion hint)
  if (rule.allowedExts.length > 0 && rule.allowedExts.includes(ext)) {
    score += 2;
  } else if (ruleIsPhoto && isImgOrHeic) {
    score += 3;
  }

  return score;
}

/**
 * Verify filename against a naming pattern (detects placeholders, missing separators, or wrong prefix).
 */
function checkFileNameCompliance(fileName, expectedBaseName, namingPattern, profile) {
  if (!namingPattern) return { ok: true, expectedFileName: fileName, reason: "" };
  const ext = getExtension(fileName);
  const actualBase = ext ? fileName.slice(0, -(ext.length + 1)) : fileName;
  const expectedFileName = ext ? `${expectedBaseName}.${ext}` : expectedBaseName;

  // Check if user hasn't filled required profile tokens yet
  const needsName = /姓名/.test(namingPattern) && !(profile.name || "").trim();
  const needsId = /学号/.test(namingPattern) && !(profile.studentId || "").trim();
  if (needsName || needsId) {
    const missing = [needsId ? "学号" : "", needsName ? "姓名" : ""].filter(Boolean).join("、");
    return {
      ok: false,
      expectedFileName,
      needsProfile: true,
      reason: `尚未填写「${missing}」，无法生成规范文件名（规范：${namingPattern}）`,
    };
  }

  // Exact match (case-insensitive)
  if (actualBase.toLowerCase() === expectedBaseName.toLowerCase()) {
    return { ok: true, expectedFileName, reason: "" };
  }

  // Also check if actual filename contains all concrete tokens separated properly
  const requiredTokens = [];
  if (/学号/.test(namingPattern) && profile.studentId?.trim()) requiredTokens.push(profile.studentId.trim());
  if (/姓名/.test(namingPattern) && profile.name?.trim()) requiredTokens.push(profile.name.trim());
  if (/学院/.test(namingPattern) && profile.college?.trim()) requiredTokens.push(profile.college.trim());
  if (/岗位/.test(namingPattern) && profile.role?.trim()) requiredTokens.push(profile.role.trim());
  if (/学校/.test(namingPattern) && profile.school?.trim()) requiredTokens.push(profile.school.trim());

  const missingTokens = requiredTokens.filter((t) => !actualBase.includes(t));
  if (missingTokens.length > 0) {
    return {
      ok: false,
      expectedFileName,
      reason: `命名缺少「${missingTokens.join("、")}」（当前：${fileName} → 建议：${expectedFileName}）`,
    };
  }

  return {
    ok: false,
    expectedFileName,
    reason: `命名与模板略有出入（当前：${fileName} → 建议：${expectedFileName}）`,
  };
}

/**
 * Run complete deterministic check of user files against confirmed rules.
 *
 * @param {Array} rules
 * @param {Array} files - inspected local file metadata objects
 * @param {Object} profile - { name, studentId, college, role, school }
 * @param {Object} manualChecks - map of { [ruleId]: boolean }
 * @param {Object} manualAssignments - optional map of { [fileId]: ruleId }
 */
/**
 * Compute a stable signature over a manual verification rule's material semantics
 * so editing its title/reason/required flag automatically invalidates stale confirmation.
 */
export function computeManualRuleSignature(rule) {
  return `${String(rule?.name || "").trim()}||${String(rule?.humanCheckReason || "").trim()}||${rule?.required !== false ? 1 : 0}`;
}

/**
 * Safe own-property reader that prevents prototype-chain keys (e.g. constructor/__proto__/toString)
 * from evaluating truthy on plain objects.
 */
function ownProp(obj, key) {
  if (!obj || typeof key !== "string") return undefined;
  if (obj instanceof Map) return obj.get(key);
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

export function evaluateMaterials(rules, files, profile = {}, manualChecks = {}, manualAssignments = {}) {
  const autoRules = rules.filter((r) => r.autoCheckable);
  const assignedMap = new Map(rules.map((r) => [r.id, []]));
  const unmatchedFiles = [];

  // 1. Assign each uploaded file to best-matching rule (respecting explicit user override if set)
  for (const f of files) {
    const forcedRuleId = ownProp(manualAssignments, f.id);
    if (forcedRuleId && autoRules.some(r=>r.id===forcedRuleId)) {
      assignedMap.get(forcedRuleId).push(f);
      continue;
    }

    let bestRule = null;
    let bestScore = 0;
    for (const r of autoRules) {
      const s = scoreFileToRule(f, r);
      if (s > bestScore) {
        bestScore = s;
        bestRule = r;
      }
    }

    // Fallback: if single non-photo file and only 1 matching-ext rule remains empty
    if (!bestRule && autoRules.length > 0) {
      const ext = f.ext || getExtension(f.originalName);
      const emptyCompatible = autoRules.filter(
        (r) => (assignedMap.get(r.id)?.length || 0) === 0 && (r.allowedExts.length === 0 || r.allowedExts.includes(ext))
      );
      if (emptyCompatible.length === 1) {
        bestRule = emptyCompatible[0];
      }
    }

    if (bestRule) {
      assignedMap.get(bestRule.id).push(f);
    } else {
      unmatchedFiles.push(f);
    }
  }

  // 2. Evaluate each rule deterministically
  const results = [];
  const renamePlan = [];

  for (const rule of rules) {
    // Non-auto-checkable manual rule: NEVER falsely pass!
    const conflictIssues=(rule.conflicts||[]).map(x=>({type:"conflicting_requirements",severity:"error",message:"规则约束冲突："+x+"，须由负责人核对并修正后重新生成。"}));
    if (!rule.autoCheckable) {
      const rawManual = ownProp(manualChecks, rule.id);
      const checkedByUser = conflictIssues.length===0 && (rawManual === true || (
        Boolean(rawManual) &&
        typeof rawManual === "object" &&
        rawManual.checked === true &&
        rawManual.sig === computeManualRuleSignature(rule)
      ));
      results.push({
        rule,
        status: conflictIssues.length ? "fail" : checkedByUser ? "manual_confirmed" : "manual_pending",
        matchedFiles: [],
        issues: conflictIssues.length ? conflictIssues : checkedByUser ? [] : [{ type: "manual", severity: "warn", message: rule.humanCheckReason }],
        fixActions: [],
      });
      continue;
    }

    const matched = assignedMap.get(rule.id) || [];
    const issues = [...conflictIssues];
    const fixActions = [];

    // Count check
    if (matched.length === 0) {
      if (rule.required) {
        issues.push({
          type: "missing",
          severity: "error",
          message: `缺少必需材料「${rule.name}」（要求至少 ${Math.max(1, rule.minCount)} 份）`,
        });
      }
    } else {
      if (rule.minCount > 0 && matched.length < rule.minCount) {
        issues.push({
          type: "count_low",
          severity: "error",
          message: `数量不足：要求至少 ${rule.minCount} 份/张，当前仅找到 ${matched.length} 份/张`,
        });
      }
      if (rule.maxCount != null && matched.length > rule.maxCount) {
        issues.push({
          type: "count_high",
          severity: "error",
          message: `数量超限：要求最多 ${rule.maxCount} 份/张，当前有 ${matched.length} 份/张`,
        });
      }
    }

    // Per-file deterministic checks (format, size, resolution, orientation, naming)
    matched.forEach((f, idx) => {
      const effFile = f.fixedFile || f.file;
      const effSize = f.fixedSize ?? f.size;
      const effWidth = f.fixedWidth ?? f.width;
      const effHeight = f.fixedHeight ?? f.height;
      const effExt = getExtension(effFile?.name || f.originalName) || f.ext;
      const isImg = f.isImage ?? isImageFileName(f.originalName, f.mime);

      if(f.invalidFormat&&!f.fixedFile)issues.push({type:"invalid_file",severity:"error",fileId:f.id,message:"「"+f.originalName+"」文件头/结尾不符合 PDF 基本格式，请换有效文件（不代表能校验正文真实性）"});
      // Extension check
      if (rule.allowedExts.length > 0 && !rule.allowedExts.includes(effExt)) {
        const isHeic = f.isHeic || effExt === "heic" || effExt === "heif";
        const canConvertImg = isImg && !isHeic && rule.allowedExts.some((e) => ["jpg", "jpeg", "png"].includes(e));
        issues.push({
          type: "format",
          severity: "error",
          fileId: f.id,
          message: isHeic
            ? `「${f.originalName}」为苹果 HEIC/HEIF 照片格式，浏览器离线 Canvas 无法直接转码，请在相册中导出为 JPG 后再放入（要求 ${rule.allowedExts.map((e) => "." + e).join(" / ")}）`
            : `「${f.originalName}」格式不符：要求 ${rule.allowedExts.map((e) => "." + e).join(" / ")}，当前为 .${effExt || "未知"}`,
        });
        if (canConvertImg) {
          fixActions.push({
            kind: "image_fix",
            fileId: f.id,
            ruleId: rule.id,
            label: `一键转为 .${rule.allowedExts.includes("jpg") ? "jpg" : rule.allowedExts[0]} 副本`,
            opts: {
              maxSizeBytes: rule.maxSizeBytes,
              maxWidth: rule.maxWidth,
              maxHeight: rule.maxHeight,
              minWidth: rule.minWidth,
              minHeight: rule.minHeight,
              targetMime: rule.allowedExts.includes("png") && !rule.allowedExts.includes("jpg") ? "image/png" : "image/jpeg",
            },
          });
        }
      }

      // Byte size check
      if (rule.maxSizeBytes != null && effSize > rule.maxSizeBytes) {
        issues.push({
          type: "size_max",
          severity: "error",
          fileId: f.id,
          message: `「${f.originalName}」超出大小上限：当前 ${formatBytes(effSize)}，要求 ≤ ${formatBytes(rule.maxSizeBytes)}`,
        });
        if (isImg) {
          fixActions.push({
            kind: "image_fix",
            fileId: f.id,
            ruleId: rule.id,
            label: `一键压缩至 ${formatBytes(rule.maxSizeBytes)} 以内（保留原图）`,
            opts: {
              maxSizeBytes: rule.maxSizeBytes,
              maxWidth: rule.maxWidth,
              maxHeight: rule.maxHeight,
              minWidth: rule.minWidth,
              minHeight: rule.minHeight,
              targetMime: "image/jpeg",
            },
          });
        }
      }

      if (rule.minSizeBytes != null && effSize < rule.minSizeBytes) {
        issues.push({
          type: "size_min",
          severity: "error",
          fileId: f.id,
          message: `「${f.originalName}」文件过小：当前 ${formatBytes(effSize)}，要求 ≥ ${formatBytes(rule.minSizeBytes)}`,
        });
      }

      // Pixel resolution & orientation check (REAL decoded image dimensions!)
      if (isImg && (rule.minWidth || rule.minHeight || rule.maxWidth || rule.maxHeight || rule.orientation)) {
        if (effWidth == null || effHeight == null) {
          issues.push({
            type: "dimension_unknown",
            severity: "warn",
            fileId: f.id,
            message: `「${f.originalName}」无法读取像素尺寸，请人工确认图片未损坏`,
          });
        } else {
          if ((rule.minWidth && effWidth < rule.minWidth) || (rule.minHeight && effHeight < rule.minHeight)) {
            issues.push({
              type: "dimension_low",
              severity: "error",
              fileId: f.id,
              message: `「${f.originalName}」分辨率偏低：当前 ${effWidth}×${effHeight}，要求不低于 ${rule.minWidth || 0}×${rule.minHeight || 0}（建议换更高清原图，程序不会硬拉模糊图）`,
            });
          }
          if ((rule.maxWidth && effWidth > rule.maxWidth) || (rule.maxHeight && effHeight > rule.maxHeight)) {
            issues.push({
              type: "dimension_high",
              severity: "error",
              fileId: f.id,
              message: `「${f.originalName}」尺寸过大：当前 ${effWidth}×${effHeight}，要求不超过 ${rule.maxWidth || "不限"}×${rule.maxHeight || "不限"}`,
            });
            fixActions.push({
              kind: "image_fix",
              fileId: f.id,
              ruleId: rule.id,
              label: `一键缩放至规定尺寸并预览（保留原图）`,
              opts: {
                maxSizeBytes: rule.maxSizeBytes,
                maxWidth: rule.maxWidth,
                maxHeight: rule.maxHeight,
                minWidth: rule.minWidth,
                minHeight: rule.minHeight,
                targetMime: "image/jpeg",
              },
            });
          }
          if (rule.orientation === "landscape") {
            if (effWidth === effHeight) {
              issues.push({
                type: "orientation",
                severity: "error",
                fileId: f.id,
                message: `「${f.originalName}」为正方形（${effWidth}×${effHeight}），不满足通知要求的横版/横屏拍摄`,
              });
            } else if (effWidth < effHeight) {
              issues.push({
                type: "orientation",
                severity: "error",
                fileId: f.id,
                message: `「${f.originalName}」为竖屏（${effWidth}×${effHeight}），但通知要求横屏拍摄`,
              });
            }
          } else if (rule.orientation === "portrait") {
            if (effWidth === effHeight) {
              issues.push({
                type: "orientation",
                severity: "error",
                fileId: f.id,
                message: `「${f.originalName}」为正方形（${effWidth}×${effHeight}），不满足通知要求的竖版/竖屏拍摄`,
              });
            } else if (effHeight < effWidth) {
              issues.push({
                type: "orientation",
                severity: "error",
                fileId: f.id,
                message: `「${f.originalName}」为横屏（${effWidth}×${effHeight}），但通知要求竖屏拍摄`,
              });
            }
          }
        }
      }

      // Naming convention check
      const expectedBase = renderExpectedBaseName(
        rule.namingPattern,
        rule.name,
        profile,
        matched.length > 1 ? idx + 1 : null,
        matched.length
      );
      const nameCheck = checkFileNameCompliance(
        effFile?.name || f.originalName,
        expectedBase,
        rule.namingPattern,
        profile
      );
      if (!nameCheck.ok) {
        issues.push({
          type: "naming",
          severity: "warn",
          fileId: f.id,
          message: nameCheck.reason,
        });
      }

      const targetName = rule.namingPattern
        ? (effExt ? `${expectedBase}.${effExt}` : expectedBase)
        : (effFile?.name || f.originalName);

      renamePlan.push({
        fileId: f.id,
        ruleId: rule.id,
        ruleName: rule.name,
        originalName: f.originalName,
        targetFolder: rule.folder || "",
        targetName,
        changed: targetName !== f.originalName || Boolean(rule.folder) || Boolean(f.fixedFile),
        isCompressedCopy: Boolean(f.fixedFile),
      });
    });

    // Deduplicate fix actions per fileId
    const seenFix = new Set();
    const uniqueFixes = fixActions.filter((a) => {
      const k = `${a.fileId}:${a.kind}`;
      if (seenFix.has(k)) return false;
      seenFix.add(k);
      return true;
    });

    const hasError = issues.some((i) => i.severity === "error");
    const hasWarn = issues.some((i) => i.severity === "warn");
    const status = hasError
      ? "fail"
      : (hasWarn ? "warn" : (matched.length === 0 && !rule.required ? "optional_empty" : "pass"));

    results.push({
      rule,
      status,
      matchedFiles: matched,
      issues,
      fixActions: uniqueFixes,
    });
  }

  // Include unmatched extra files in renamePlan under "其他补充材料" so nothing is silently dropped
  for (const uf of unmatchedFiles) {
    renamePlan.push({
      fileId: uf.id,
      ruleId: null,
      ruleName: "未归类材料",
      originalName: uf.originalName,
      targetFolder: "其他材料",
      targetName: uf.originalName,
      changed: false,
      isCompressedCopy: Boolean(uf.fixedFile),
    });
  }

  const passed = results.filter((r) => r.status === "pass" || r.status === "manual_confirmed" || r.status === "optional_empty").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const warnings = results.filter((r) => r.status === "warn").length;
  const manualPending = results.filter((r) => r.status === "manual_pending").length;
  const fixableImageCount = results.reduce((sum, r) => sum + r.fixActions.length, 0);
  const renameNeededCount = renamePlan.filter((p) => p.targetName !== p.originalName).length;

  return {
    results,
    unmatchedFiles,
    renamePlan,
    summary: {
      totalRules: results.length,
      passed,
      failed,
      warnings,
      manualPending,
      fixableImageCount,
      renameNeededCount,
      overallReady: failed === 0 && warnings === 0 && manualPending === 0 && results.length > 0,
    },
  };
}

/**
 * Package organized files (using renamed target names, folder hierarchy, and compressed copies
 * while preserving original files untouched) into a real UTF-8 PKZIP Uint8Array.
 */
export async function buildPackagedZip({
  planTitle,
  evaluation,
  filesById,
  customTargetNames = {},
  useFolders = true,
  includeReceipt = true,
}) {
  const entries = [];
  const usedPaths = new Set();
  const finalPaths = [];

  for (const item of evaluation.renamePlan) {
    const meta = filesById.get(item.fileId);
    if (!meta) continue;
    const activeBlob = meta.fixedFile || meta.file;
    const rawName = (ownProp(customTargetNames, item.fileId) || item.targetName || meta.originalName).trim();
    const rawFull = useFolders && item.targetFolder ? `${item.targetFolder}/${rawName}` : rawName;
    let fullPath = sanitizeArchivePath(rawFull) || "unnamed";

    // Deduplicate AFTER final path sanitization so e.g. CON.txt & _CON.txt never collide!
    if (usedPaths.has(fullPath.toLowerCase())) {
      const slash = fullPath.lastIndexOf("/");
      const dir = slash >= 0 ? fullPath.slice(0, slash + 1) : "";
      const base = slash >= 0 ? fullPath.slice(slash + 1) : fullPath;
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : "";
      let n = 2;
      while (usedPaths.has(`${dir}${stem}_${n}${ext}`.toLowerCase())) n++;
      fullPath = `${dir}${stem}_${n}${ext}`;
    }
    usedPaths.add(fullPath.toLowerCase());
    finalPaths.push({ orig: meta.originalName, final: fullPath });

    const buf = activeBlob instanceof Uint8Array
      ? activeBlob
      : new Uint8Array(await activeBlob.arrayBuffer());
    entries.push({ path: fullPath, data: buf, lastModified: new Date() });
  }

  if (includeReceipt) {
    const lines = [
      `【帮我看看】材料整理与自查回执`,
      `项目名称：${planTitle || "材料提交"}`,
      `整理时间：${new Date().toLocaleString("zh-CN")}`,
      `隐私声明：全部检查、改名、压图与打包均在本地设备完成，未由本工具上传任何服务器。`,
      ``,
      `=== 验收总览 ===`,
      `自动通过：${evaluation.summary.passed} 项 | 未通过：${evaluation.summary.failed} 项 | 命名/提示警告：${evaluation.summary.warnings} 项 | 待人工核实：${evaluation.summary.manualPending} 项`,
      ``,
      `=== 逐项明细 ===`,
    ];
    for (const r of evaluation.results) {
      const icon = {
        pass: "[通过]",
        manual_confirmed: "[已人工核实]",
        manual_pending: "[待人工核实]",
        warn: "[需调整]",
        fail: "[未通过]",
        optional_empty: "[可选未交]",
      }[r.status] || "[检查]";
      lines.push(`${icon} ${r.rule.name}`);
      for (const iss of r.issues) {
        lines.push(`    - ${iss.message}`);
      }
      if (r.rule.sourceQuote) {
        lines.push(`    - 原文依据：${r.rule.sourceQuote.replace(/\n/g, " / ")}`);
      }
    }
    if (finalPaths.length > 0) {
      lines.push(``, `=== 压缩包文件清单（共 ${finalPaths.length} 份） ===`);
      for (const fp of finalPaths) {
        lines.push(fp.orig === fp.final ? `- ${fp.final}` : `- ${fp.final}  （原文件：${fp.orig}）`);
      }
    }
    entries.push({
      path: "00_自查清单回执.txt",
      data: new TextEncoder().encode(lines.join("\n")),
      lastModified: new Date(),
    });
  }

  return buildZipBytes(entries);
}
