import { getRigStrategy, type RigStrategyId } from "../rig-strategy";
import { detectBackdropKind, extractChromaKey, type BackdropDetection } from "./chroma-key";
import { detectFakeCheckerboard } from "./l2d-audit";
import { assertValidRgba } from "./rgba-utils";
import { measureTextureGrain, rgbToLab, type GrainProfile } from "./seam-polish";
import type { RgbaBuffer } from "./types";

export interface ArtworkPreflightOptions {
  targetEngine?: "spine" | "live2d" | "spine-editor";
  rigStrategy?: RigStrategyId;
}

export type PreflightReadiness = "ready" | "needs_prep" | "high_risk";
export type PreflightCheckStatus = "pass" | "warn" | "fail";

export interface PreflightCheckItem {
  id: string;
  label: string;
  status: PreflightCheckStatus;
  detail: string;
}

export interface ArtworkMargins {
  top: number;
  bottom: number;
  left: number;
  right: number;
  minPct: number;
}

export interface ArtworkPreflightReport {
  rigStrategy?: RigStrategyId;
  score: number;
  readiness: PreflightReadiness;
  canvas: { width: number; height: number };
  backdrop: BackdropDetection;
  margins: ArtworkMargins;
  symmetryScore: number;
  limbSeparationScore: number;
  outlineThicknessPx: number;
  grainProfile: GrainProfile;
  checks: PreflightCheckItem[];
  recommendations: string[];
}

interface FgBBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  w: number;
  h: number;
}

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);
const roundTo = (v: number, digits: number): number => {
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
};
const rgbLuma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b;

/** 从有效前景二值掩码计算紧包围盒与四边留白像素及最小留白百分比。 */
function computeBBoxAndMargins(fgMask: Uint8Array, w: number, h: number): { bbox: FgBBox; margins: ArtworkMargins } {
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    const ro = y * w;
    for (let x = 0; x < w; x++) {
      if (fgMask[ro + x]! === 0) continue;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) {
    throw new Error("runArtworkPreflight 未检测到有效角色前景像素");
  }
  const top = minY;
  const bottom = h - 1 - maxY;
  const left = minX;
  const right = w - 1 - maxX;
  const minRatio = Math.min(top / h, bottom / h, left / w, right / w);
  return {
    bbox: { minX, minY, maxX, maxY, w: maxX - minX + 1, h: maxY - minY + 1 },
    margins: { top, bottom, left, right, minPct: roundTo(minRatio * 100, 2) },
  };
}

/** 计算前景轮廓相对中心轴的水平镜像 IoU，评估正面/轻 3/4 站姿对称度。 */
function measureSymmetryScore(fgMask: Uint8Array, w: number, bbox: FgBBox): number {
  const centerX2 = bbox.minX + bbox.maxX;
  let inter = 0, union = 0;
  for (let y = bbox.minY; y <= bbox.maxY; y++) {
    const ro = y * w;
    for (let x = bbox.minX; x <= bbox.maxX; x++) {
      const a = fgMask[ro + x]! > 0;
      const mx = centerX2 - x;
      const b = mx >= 0 && mx < w && fgMask[ro + mx]! > 0;
      if (a && b) inter++;
      if (a || b) union++;
    }
  }
  return union > 0 ? roundTo(inter / union, 4) : 0;
}

/** 扫描躯干-双臂带与双腿带水平透明间隙，定量评估 A-Pose 肢体分离度（避免腋下粘连）。 */
function measureLimbSeparation(fgMask: Uint8Array, w: number, bbox: FgBBox): number {
  const minRunPx = Math.max(2, Math.round(bbox.w * 0.015));
  const minGapPx = Math.max(2, Math.round(bbox.w * 0.012));

  const countRowRuns = (y: number): number => {
    const ro = y * w;
    const runs: Array<[number, number]> = [];
    let inRun = false, start = 0;
    for (let x = bbox.minX; x <= bbox.maxX; x++) {
      const solid = fgMask[ro + x]! > 0;
      if (solid && !inRun) { inRun = true; start = x; }
      else if (!solid && inRun) { inRun = false; if (x - start >= minRunPx) runs.push([start, x - 1]); }
    }
    if (inRun && bbox.maxX - start + 1 >= minRunPx) runs.push([start, bbox.maxX]);
    if (runs.length <= 1) return runs.length;

    let merged = 1;
    let prevEnd = runs[0]![1];
    for (let i = 1; i < runs.length; i++) {
      const [s, e] = runs[i]!;
      if (s - prevEnd - 1 >= minGapPx) merged++;
      prevEnd = e;
    }
    return merged;
  };

  const armY0 = Math.round(bbox.minY + bbox.h * 0.35);
  const armY1 = Math.round(bbox.minY + bbox.h * 0.68);
  let armScore = 0, armRows = 0;
  for (let y = armY0; y <= armY1; y++) {
    const runs = countRowRuns(y);
    if (runs >= 3) armScore += 1.0;
    else if (runs === 2) armScore += 0.55;
    armRows++;
  }

  const legY0 = Math.round(bbox.minY + bbox.h * 0.72);
  const legY1 = Math.round(bbox.minY + bbox.h * 0.94);
  let legScore = 0, legRows = 0;
  for (let y = legY0; y <= legY1; y++) {
    if (countRowRuns(y) >= 2) legScore += 1.0;
    legRows++;
  }

  const armRatio = armRows > 0 ? armScore / armRows : 0;
  const legRatio = legRows > 0 ? legScore / legRows : 0;
  const raw = 0.65 * Math.min(1, armRatio / 0.45) + 0.35 * Math.min(1, legRatio / 0.5);
  return roundTo(clamp01(raw), 4);
}

/** 沿前景外轮廓法向内探，测量描边平均粗细（像素），辅助预判拆图描边保护与重绘风险。 */
function measureOutlineThickness(rgba: RgbaBuffer, fgMask: Uint8Array, bbox: FgBBox): number {
  const { width: w, height: h, data } = rgba;
  const step = Math.max(1, Math.floor(Math.max(bbox.w, bbox.h) / 160));
  const maxWalk = Math.max(6, Math.min(32, Math.round(Math.min(w, h) * 0.025)));

  // 先统计前景主体亮度均值作为参照，避免深色角色被误判为超粗描边
  let lumaSum = 0, lumaCnt = 0;
  for (let y = bbox.minY; y <= bbox.maxY; y += step) {
    for (let x = bbox.minX; x <= bbox.maxX; x += step) {
      const idx = y * w + x;
      if (!fgMask[idx]) continue;
      const o = idx * 4;
      lumaSum += rgbLuma(data[o]!, data[o + 1]!, data[o + 2]!);
      lumaCnt++;
    }
  }
  const avgLuma = lumaCnt > 0 ? lumaSum / lumaCnt : 160;
  const darkCutoff = Math.min(115, avgLuma - 35);
  if (darkCutoff <= 15) return 0;

  const widths: number[] = [];
  let boundaryCount = 0;
  for (let y = Math.max(1, bbox.minY); y <= Math.min(h - 2, bbox.maxY); y += step) {
    for (let x = Math.max(1, bbox.minX); x <= Math.min(w - 2, bbox.maxX); x += step) {
      const idx = y * w + x;
      if (!fgMask[idx]) continue;
      const touchesOut = !fgMask[idx - 1] || !fgMask[idx + 1] || !fgMask[idx - w] || !fgMask[idx + w];
      if (!touchesOut) continue;
      boundaryCount++;

      const nx = (fgMask[idx + 1]! - fgMask[idx - 1]!) / 255;
      const ny = (fgMask[idx + w]! - fgMask[idx - w]!) / 255;
      const len = Math.hypot(nx, ny);
      if (len < 1e-3) continue;
      const ux = nx / len, uy = ny / len;

      let stroke = 0;
      for (let k = 0; k < maxWalk; k++) {
        const sx = Math.round(x + ux * k);
        const sy = Math.round(y + uy * k);
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) break;
        const si = sy * w + sx;
        if (!fgMask[si]) break;
        const so = si * 4;
        if (rgbLuma(data[so]!, data[so + 1]!, data[so + 2]!) < darkCutoff) stroke++;
        else break;
      }
      if (stroke > 0) widths.push(stroke);
    }
  }

  if (boundaryCount === 0 || widths.length < boundaryCount * 0.2) return 0;
  widths.sort((a, b) => a - b);
  return roundTo(widths[Math.floor(widths.length / 2)]!, 2);
}

/** 比较腰腹带与大腿带的 CIE Lab 填充色调连续性，识别无裤装毛绒连体结构以推荐一体化分支网格。 */
function measureLowerBodyDeltaE(rgba: RgbaBuffer, fgMask: Uint8Array, bbox: FgBBox): number | null {
  const { width: w, data } = rgba;
  const avgLabBand = (yStartFrac: number, yEndFrac: number, centerOnly: boolean): [number, number, number] | null => {
    const y0 = Math.round(bbox.minY + bbox.h * yStartFrac);
    const y1 = Math.round(bbox.minY + bbox.h * yEndFrac);
    const x0 = centerOnly ? Math.round(bbox.minX + bbox.w * 0.25) : bbox.minX;
    const x1 = centerOnly ? Math.round(bbox.minX + bbox.w * 0.75) : bbox.maxX;
    let lS = 0, aS = 0, bS = 0, cnt = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const idx = y * w + x;
        if (!fgMask[idx]) continue;
        const o = idx * 4;
        const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
        if (rgbLuma(r, g, b) < 75) continue;
        const lab = rgbToLab(r, g, b);
        lS += lab[0]; aS += lab[1]; bS += lab[2]; cnt++;
      }
    }
    return cnt >= 16 ? [lS / cnt, aS / cnt, bS / cnt] : null;
  };

  const hipLab = avgLabBand(0.60, 0.72, true);
  const legLab = avgLabBand(0.78, 0.90, false);
  if (!hipLab || !legLab) return null;
  const dL = hipLab[0] - legLab[0];
  const dA = hipLab[1] - legLab[1];
  const dB = hipLab[2] - legLab[2];
  return roundTo(Math.hypot(dL, dA, dB), 2);
}

/**
 * 拆图前立绘质量预检门禁：
 * 确定性评估背景纯度、画布分辨率、四边留白、站姿对称性、A-Pose 肢体分离度、描边粗细、
 * 蜡笔/粉笔手绘颗粒与下身服饰分界，输出 0..100 量化评分、准备度分级与可执行预处理建议。
 */
export function runArtworkPreflight(rgba: RgbaBuffer, opts?: ArtworkPreflightOptions): ArtworkPreflightReport {
  assertValidRgba(rgba, "runArtworkPreflight.rgba");
  const strategy = opts?.rigStrategy !== undefined ? getRigStrategy(opts.rigStrategy) : undefined;
  const engine = opts?.targetEngine ?? "spine";
  const { width: w, height: h } = rgba;
  const backdrop = detectBackdropKind(rgba);

  let analysisRgba = rgba;
  if (backdrop.kind === "chroma_green" || backdrop.kind === "chroma_blue" || backdrop.kind === "solid_paper") {
    const extracted = extractChromaKey(rgba, { padPx: 0, bleedDepth: 0 });
    analysisRgba = extracted.rgba;
  }

  const total = w * h;
  const fgMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (analysisRgba.data[i * 4 + 3]! >= 16) fgMask[i] = 255;
  }

  const { bbox, margins } = computeBBoxAndMargins(fgMask, w, h);
  const symmetryScore = measureSymmetryScore(fgMask, w, bbox);
  const limbSeparationScore = measureLimbSeparation(fgMask, w, bbox);
  const outlineThicknessPx = measureOutlineThickness(analysisRgba, fgMask, bbox);
  const grainProfile = measureTextureGrain(analysisRgba, fgMask);
  const lowerDeltaE = measureLowerBodyDeltaE(analysisRgba, fgMask, bbox);

  const checks: PreflightCheckItem[] = [];
  const recommendations: string[] = [];
  let score = 100;

  // 1. 背景检测 & 假棋盘格检测
  const fakeChecker = detectFakeCheckerboard(rgba);
  if (fakeChecker.detected) {
    score -= 35;
    checks.push({
      id: "fake_checkerboard",
      label: "假透明棋盘格检测",
      status: "fail",
      detail: fakeChecker.reason ?? "检测到绘制在 RGB 中的假透明棋盘格底图",
    });
    recommendations.push("请导出真正带 Alpha 通道的 RGBA PNG，或先清除假棋盘格背景后再拆图");
  }
  if (backdrop.kind === "transparent") {
    checks.push({ id: "backdrop", label: "背景通道", status: "pass", detail: "已为纯净透明背景，可直接进入拆图" });
  } else if (backdrop.kind === "complex") {
    score -= 35;
    checks.push({
      id: "backdrop",
      label: "背景通道",
      status: "fail",
      detail: `检测到非均匀复杂背景（均匀度 ${backdrop.borderUniformity}），拒绝盲抠`,
    });
    recommendations.push("更换为纯透明 PNG 或均匀色度键背景（#00FF00 绿幕 / #0000FF 蓝幕）后再执行拆图");
  } else {
    score -= 10;
    const kindName = backdrop.kind === "chroma_green" ? "绿幕" : backdrop.kind === "chroma_blue" ? "蓝幕" : "纯色纸底";
    checks.push({
      id: "backdrop",
      label: "背景通道",
      status: "warn",
      detail: `检测到${kindName}背景（均匀度 ${backdrop.borderUniformity}），拆图前需先去底与溢色净化`,
    });
    recommendations.push("先执行 extractChromaKey 完成边界连通抠图、溢色净化（Despill）与 Color Bleed");
  }

  // 2. 分辨率检测
  const minDim = Math.min(w, h);
  if (minDim < 700) {
    score -= 30;
    checks.push({ id: "resolution", label: "画布分辨率", status: "fail", detail: `${w}x${h} 低于最低安全线 700px` });
    recommendations.push("重新出图或超分至 2048–4096px（最低 ≥ 1024px），避免网格绑定锯齿与纹理发虚");
  } else if (minDim < 1536) {
    score -= 8;
    checks.push({ id: "resolution", label: "画布分辨率", status: "warn", detail: `${w}x${h} 可用但低于推荐 2048px 标准` });
    recommendations.push("生产级角色建议采用 2048–4096px 8-bit sRGB RGBA 源图");
  } else {
    checks.push({ id: "resolution", label: "画布分辨率", status: "pass", detail: `${w}x${h} 满足高清绑定分辨率标准` });
  }

  // 3. 四周留白检测
  if (margins.minPct < 5) {
    score -= 25;
    checks.push({ id: "margins", label: "画布安全留白", status: "fail", detail: `最小边距仅 ${margins.minPct}%（<5% 贴边/裁切风险）` });
    recommendations.push("为源图四周补齐 ≥10% 透明安全留白（如 extractChromaKey padPx=64），防止旋转与变形裁切");
  } else if (margins.minPct < 10) {
    score -= 8;
    checks.push({ id: "margins", label: "画布安全留白", status: "warn", detail: `最小边距 ${margins.minPct}%（推荐 ≥10%）` });
    recommendations.push("建议扩边至四周 ≥10% 安全留白，为高举双臂与头部歪转留出画布空间");
  } else {
    checks.push({ id: "margins", label: "画布安全留白", status: "pass", detail: `最小边距 ${margins.minPct}% 满足 ≥10% 安全区要求` });
  }

  // 4. 左右对称性（按建模策略自适应阈值，避免 3/4 微侧或多视图构图被正面标准误判）
  const symRule = strategy?.preflightSymmetry ?? {
    passMin: 0.72,
    warnMin: 0.55,
    note: "改用正面或轻 3/4（≤15°）对称站姿重出立绘，降低远端肢体遮挡补画成本",
  };
  const symLabel = strategy ? `站姿对称性（${strategy.shortLabel}）` : "正面站姿对称性";
  if (symmetryScore < symRule.warnMin) {
    score -= 15;
    checks.push({
      id: "symmetry",
      label: symLabel,
      status: "fail",
      detail: `对称度 ${symmetryScore} 偏低（低于策略下限 ${symRule.warnMin}），存在大透视遮挡风险`,
    });
    recommendations.push(symRule.note);
  } else if (symmetryScore < symRule.passMin) {
    score -= 6;
    checks.push({
      id: "symmetry",
      label: symLabel,
      status: "warn",
      detail: `对称度 ${symmetryScore}（轻度偏转或不对称装饰，策略放行线 ≥ ${symRule.passMin}）`,
    });
  } else {
    checks.push({
      id: "symmetry",
      label: symLabel,
      status: "pass",
      detail: strategy
        ? `对称度 ${symmetryScore} 符合策略阈值（≥ ${symRule.passMin}）`
        : `对称度 ${symmetryScore} 良好`,
    });
  }

  // 5. 肢体分离度（A-Pose 腋下与双腿留空）
  const isSpineLike = engine === "spine" || engine === "spine-editor";
  const passLimb = isSpineLike ? 0.55 : 0.45;
  const warnLimb = isSpineLike ? 0.30 : 0.25;
  if (limbSeparationScore < warnLimb) {
    score -= 20;
    checks.push({
      id: "limb_separation",
      label: "肢体分离度（A-Pose）",
      status: "fail",
      detail: `肢体分离度仅 ${limbSeparationScore}，双臂与躯干或双腿疑似粘连`,
    });
    recommendations.push(`调整为标准 A-Pose（${isSpineLike ? "45°–75°" : "35°–55°"}），拉开腋下与双腿留空`);
  } else if (limbSeparationScore < passLimb) {
    score -= 8;
    checks.push({ id: "limb_separation", label: "肢体分离度（A-Pose）", status: "warn", detail: `肢体分离度 ${limbSeparationScore}，拆臂时需补充腋下遮挡` });
    recommendations.push("拆离左右手臂时为肩部/腋下预留 15–25px 重叠裕量并补齐躯干底图");
  } else {
    checks.push({ id: "limb_separation", label: "肢体分离度（A-Pose）", status: "pass", detail: `肢体分离度 ${limbSeparationScore}，A-Pose 留空清晰` });
  }

  // 6. 描边粗细与手绘肌理
  const maxOutline = Math.max(12, Math.round(minDim * 0.015));
  if (outlineThicknessPx > maxOutline) {
    score -= 5;
    checks.push({ id: "outline", label: "轮廓描边粗细", status: "warn", detail: `描边约 ${outlineThicknessPx}px 偏粗，关节内切边须清理暗线` });
  } else {
    checks.push({ id: "outline", label: "轮廓描边粗细", status: "pass", detail: outlineThicknessPx > 0 ? `描边约 ${outlineThicknessPx}px，粗细适中` : "无硬描边/厚涂风格" });
  }

  if (grainProfile.textureKind === "chalk_crayon") {
    score -= 6;
    checks.push({
      id: "grain",
      label: "手绘材质颗粒",
      status: "warn",
      detail: `检测到明显蜡笔/粉笔颗粒（grainStd=${grainProfile.grainStd}），AI 局部补底易出现光滑补丁`,
    });
    recommendations.push("所有局部补底与遮挡修补完成后须执行 matchGrainAndTone 恢复同方差手绘颗粒与色温");
  } else {
    checks.push({ id: "grain", label: "手绘材质颗粒", status: "pass", detail: `肌理类型 ${grainProfile.textureKind}（grainStd=${grainProfile.grainStd}）` });
  }

  // 7. 下身服饰边界 vs 一体化分支网格建议
  if (lowerDeltaE !== null && lowerDeltaE < 14) {
    score -= 5;
    checks.push({
      id: "joint_boundary",
      label: "下身关节分界策略",
      status: "warn",
      detail: `肚皮与双腿色差极小（ΔE=${lowerDeltaE}），缺少裤腰/服饰自然分界`,
    });
    recommendations.push("下身无裤装毛绒连体区域推荐保留一体化 lower_body 分支网格（Unified Branch-Mesh），避免硬切双腿产生髋部黑线与白缝");
  } else {
    checks.push({
      id: "joint_boundary",
      label: "下身关节分界策略",
      status: "pass",
      detail: lowerDeltaE !== null ? `腰髋存在清晰服饰色界（ΔE=${lowerDeltaE}），可沿服饰边自然拆分` : "下身区域采样跳过，按常规服饰结构规划",
    });
  }

  if (strategy) {
    recommendations.push(`当前策略「${strategy.name}」：${strategy.recommendedInputs}`);
    if (strategy.id === "front-25d") {
      recommendations.push("正面 2.5D 策略禁止硬做奔跑/行走/转身动作；若需移动步态请改选 three-quarter-sd 或 multi-view-turnaround");
    } else if (strategy.id === "three-quarter-sd") {
      recommendations.push("3/4 微侧策略须严格分离远侧与近侧肢体/耳层 drawOrder，并启用双脚 IK 锁定地面");
    } else if (strategy.id === "multi-view-turnaround") {
      recommendations.push("多朝向分片策略须按 Skin/Slot 路由正侧分片，严禁混入同一变形网格");
    } else if (strategy.id === "hybrid-pose-swap") {
      recommendations.push("骨骼+局部换件策略对超过 ±45° 或透视翻转的手势须通过 variant/prop 插槽切换");
    }
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const hasFail = checks.some((c) => c.status === "fail");
  const hasWarn = checks.some((c) => c.status === "warn");
  const readiness: PreflightReadiness = hasFail || finalScore < 55 ? "high_risk" : hasWarn || finalScore < 85 ? "needs_prep" : "ready";

  return {
    ...(strategy ? { rigStrategy: strategy.id } : {}),
    score: finalScore,
    readiness,
    canvas: { width: w, height: h },
    backdrop,
    margins,
    symmetryScore,
    limbSeparationScore,
    outlineThicknessPx,
    grainProfile,
    checks,
    recommendations,
  };
}
