/**
 * Procrustes 去刚体内部曲率审计、网格语义运动角色分类与画师交接规范静态检查器。
 *
 * - solveProcrustesRigid2D：求解最优 2D SO(2) 纯旋转 + 平移对齐，供曲率审计与局部特写消除父级刚体运动复用。
 * - classifyMeshMotionRole：将高光/阴影/小花/珍珠等附着层与柔性主材分离，避免刚体木板误报。
 * - auditArtistHandoverRules：对照画师建模测试规范检查头身 XY/Z 祖先链、保形旋转类型与中文显示名清晰度。
 */

import type { Live2dProject } from './model';
import type { ValidationIssue } from './validate';

export type MotionRole =
  | 'flexible'
  | 'surface_detail'
  | 'attached'
  | 'rigid'
  | 'facial'
  | 'background'
  | 'variant'
  | 'articulated';

const VARIANT_RE =
  /(差分|表情|闭眼|笑眼|半闭|泪|汗|脸红|腮红|生气|惊讶|光斑|粒子|花瓣特效|星尘|泡泡|雪花|blink|wink|smile|sweat|blush|tear|sparkle|bubble|snow|variant)/i;
const SURFACE_DETAIL_RE =
  /(高光|反光|发影|花影|底影|阴影|投影|亮片|纹样|纹理|暗影|遮蔽|highlight|specular|shadow|gleam|gloss)/i;
const ATTACHED_RIGID_RE =
  /(小花|花朵|玫瑰|花饰|花戒|花边饰|珍珠|珠串|珠链|串珠|宝石|钻石|水晶|发卡|发饰|头饰|发夹|发簪|步摇|皇冠|王冠|耳环|耳坠|项链|手链|脚链|铃铛|金属|胸针|扣子|纽扣|蝴蝶结|饰品|挂件|flower|rose|pearl|gem|jewel|hairpin|crown|tiara|earring|necklace|bracelet|bell|metal|brooch|ribbonbow|bow|ornament|charm)/i;
const FACIAL_RE =
  /(眼白|眼球|眼珠|瞳孔|瞳|虹膜|眼睑|睫毛|眼线|眼|眉|嘴唇|嘴|唇|舌|牙|鼻|脸部|脸|面部|腮|eye|pupil|iris|brow|lash|mouth|lip|tongue|teeth|nose|face|cheek)/i;
const BACKGROUND_RE =
  /(背景|底图|场景|前景|相框|边框|画框|远景|天空|云|moon|bg|backdrop|background|frame|scenery)/i;
const FLEXIBLE_MATERIAL_RE =
  /(发|刘海|鬓|卷发|呆毛|马尾|头纱|薄纱|裙|衣摆|下摆|袖|丝绸|绸|飘带|丝带|流苏|尾|披风|斗篷|hair|bang|ahoge|veil|skirt|sleeve|silk|ribbon|tail|cape|cloak|tassel)/i;
const ARTICULATED_RE =
  /(大臂|上臂|小臂|前臂|手臂|臂|手掌|手指|手腕|手|腕|肘|肩|腿|脚|颈|脖|躯干|上身|身体|身|胸|腰|arm|hand|finger|wrist|elbow|shoulder|leg|foot|neck|torso|chest|waist|body)/i;

const DIRTY_NAME_RE = /^(图层\s*\d+|layer\s*\d+|副本(\s*\d+)?|copy(\s*\d+)?|未命名|untitled|temp|tmp)$/i;
const ROTATION_INTENT_RE = /(侧倾|歪头|AngleZ|BodyZ|肩|肘|腕|臂|finger|elbow|wrist|shoulder|headz|bodyz)/i;

export interface RigidCardboardIssue {
  meshId: string;
  name: string;
  maxDispPct: number;
  nonRigidPct: number;
}

export interface ProcrustesRigid2D {
  cos: number;
  sin: number;
  restCx: number;
  restCy: number;
  curCx: number;
  curCy: number;
  diag: number;
  count: number;
}

/** 按语义优先级归类网格运动角色，防止高光、小花、珍珠等表面细节被误判为需要独立弯曲的柔性木板。 */
export function classifyMeshMotionRole(name: string): MotionRole {
  if (VARIANT_RE.test(name)) return 'variant';
  if (SURFACE_DETAIL_RE.test(name)) return 'surface_detail';
  if (ATTACHED_RIGID_RE.test(name)) return 'attached';
  if (FACIAL_RE.test(name)) return 'facial';
  if (BACKGROUND_RE.test(name)) return 'background';
  if (FLEXIBLE_MATERIAL_RE.test(name)) return 'flexible';
  if (ARTICULATED_RE.test(name)) return 'articulated';
  return 'rigid';
}

/** 判定网格是否属于期望展现受风内部曲率的柔性材质层。 */
export function isFlexibleMaterialMeshName(name: string): boolean {
  return classifyMeshMotionRole(name) === 'flexible';
}

/** 求解将 restPos 对齐到 curPos 的最优 2D SO(2) 刚体变换（纯旋转 + 平移，禁缩放）。 */
export function solveProcrustesRigid2D(
  restPos: Float32Array | readonly number[],
  curPos: Float32Array | readonly number[],
): ProcrustesRigid2D | null {
  const count = Math.min(Math.floor(restPos.length / 2), Math.floor(curPos.length / 2));
  if (count < 3) return null;

  let mx = 0;
  let my = 0;
  let nx = 0;
  let ny = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < count; i++) {
    const rx = restPos[i * 2]!;
    const ry = restPos[i * 2 + 1]!;
    const cx = curPos[i * 2]!;
    const cy = curPos[i * 2 + 1]!;
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    mx += rx;
    my += ry;
    nx += cx;
    ny += cy;
    if (rx < minX) minX = rx;
    if (ry < minY) minY = ry;
    if (rx > maxX) maxX = rx;
    if (ry > maxY) maxY = ry;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY);
  if (diag < 1e-4) return null;
  mx /= count;
  my /= count;
  nx /= count;
  ny /= count;

  let dotSum = 0;
  let crossSum = 0;
  for (let i = 0; i < count; i++) {
    const px = restPos[i * 2]! - mx;
    const py = restPos[i * 2 + 1]! - my;
    const qx = curPos[i * 2]! - nx;
    const qy = curPos[i * 2 + 1]! - ny;
    dotSum += px * qx + py * qy;
    crossSum += px * qy - py * qx;
  }
  const norm = Math.hypot(dotSum, crossSum);
  const cos = norm > 1e-12 ? dotSum / norm : 1;
  const sin = norm > 1e-12 ? crossSum / norm : 0;
  return { cos, sin, restCx: mx, restCy: my, curCx: nx, curCy: ny, diag, count };
}

/**
 * 计算 2D Kabsch / Procrustes 刚体对齐（纯旋转 + 平移，禁缩放）后的残余非刚性形变 RMS（占静止对角线 %）。
 * 对刚体平移/旋转返回接近 0%，对 S 形弧弯、卷曲舒展、波浪变形返回显著正值。
 */
export function computeProcrustesNonRigidPct(
  restPos: Float32Array | readonly number[],
  curPos: Float32Array | readonly number[],
): number {
  const fit = solveProcrustesRigid2D(restPos, curPos);
  if (!fit) return 0;
  let errSq = 0;
  for (let i = 0; i < fit.count; i++) {
    const px = restPos[i * 2]! - fit.restCx;
    const py = restPos[i * 2 + 1]! - fit.restCy;
    const qx = curPos[i * 2]! - fit.curCx;
    const qy = curPos[i * 2 + 1]! - fit.curCy;
    const tx = fit.cos * px - fit.sin * py;
    const ty = fit.sin * px + fit.cos * py;
    const dx = qx - tx;
    const dy = qy - ty;
    errSq += dx * dx + dy * dy;
  }
  const rms = Math.sqrt(errSq / fit.count);
  return Math.round((rms / fit.diag) * 10000) / 100;
}

/** 检查画师交接规范（reverse）：头身 XY/Z 祖先链方向、保形旋转禁用 Warp 冒充、显示名清晰度。 */
export function auditArtistHandoverRules(project: Live2dProject): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const defById = new Map(project.deformers.map((d) => [d.id, d]));

  const isAncestor = (ancestorId: string, nodeId: string): boolean => {
    const seen = new Set<string>();
    let cur = defById.get(nodeId)?.parent ?? null;
    while (cur && !seen.has(cur)) {
      if (cur === ancestorId) return true;
      seen.add(cur);
      cur = defById.get(cur)?.parent ?? null;
    }
    return false;
  };

  const findByPattern = (re: RegExp) => project.deformers.filter((d) => re.test(d.id) || re.test(d.name));
  const bodyZs = findByPattern(/(Body.*Z|身体.*侧倾|身体.*Z)/i);
  const bodyXYs = findByPattern(/(Body.*XY|身体.*(转向|俯仰|XY))/i);
  // 排除「头&脖子-身体xy」等身体层级及「头发/头饰/头纱」配饰变形器，避免误判为头部 XY/Z。
  const isBodyTagged = (d: { id: string; name: string }) => /(身体|Body)/i.test(d.id) || /(身体|Body)/i.test(d.name);
  const isHairOrHeadwear = (d: { id: string; name: string }) =>
    /(头发|头饰|头纱|后发|前发|侧发|刘海|鬓|hair|veil)/i.test(d.id) ||
    /(头发|头饰|头纱|后发|前发|侧发|刘海|鬓)/i.test(d.name);
  const headZs = findByPattern(/(Head.*Z|头.*(侧倾|歪头|Z))/i).filter((d) => !isBodyTagged(d) && !isHairOrHeadwear(d));
  const headXYs = findByPattern(/(Head.*XY|头.*(转向|俯仰|XY))/i).filter((d) => !isBodyTagged(d) && !isHairOrHeadwear(d));

  for (const bz of bodyZs) {
    for (const bxy of bodyXYs) {
      if (isAncestor(bxy.id, bz.id)) {
        issues.push({
          code: 'ARTIST_HEAD_BODY_CHAIN_ORDER',
          severity: 'warning',
          targetId: bxy.id,
          message: `层级顺序违背画师规范：${bxy.name}(XY) 不应作为 ${bz.name}(Z) 的父级（应为 身体Z -> 身体XY）`,
        });
      }
    }
  }
  for (const hz of headZs) {
    for (const hxy of headXYs) {
      if (isAncestor(hxy.id, hz.id)) {
        issues.push({
          code: 'ARTIST_HEAD_BODY_CHAIN_ORDER',
          severity: 'warning',
          targetId: hxy.id,
          message: `层级顺序违背画师规范：${hxy.name}(XY) 不应作为 ${hz.name}(Z) 的父级（应为 头部Z -> 头部XY）`,
        });
      }
    }
  }

  for (const d of project.deformers) {
    if (d.kind === 'warp' && ROTATION_INTENT_RE.test(d.name) && !/袖|衣|裙|摆|披风|兜帽|飘带|发|随动|修形|XY/i.test(d.name)) {
      const boundZ = d.lattice?.axes.some((a) => /(AngleZ|BodyZ|Rot)/i.test(a.parameter)) ?? false;
      if (boundZ) {
        issues.push({
          code: 'ARTIST_ROTATION_USING_WARP',
          severity: 'warning',
          targetId: d.id,
          message: `变形器「${d.name}」为弯曲变形器但绑定了旋转轴，建议改用 RotationDeformer 保形旋转`,
        });
      }
    }
  }

  let dirtyNames = 0;
  const dirtySamples: string[] = [];
  const checkName = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || DIRTY_NAME_RE.test(trimmed)) {
      dirtyNames++;
      if (dirtySamples.length < 4) dirtySamples.push(trimmed || '(空)');
    }
  };
  for (const p of project.parameters) checkName(p.name);
  for (const d of project.deformers) checkName(d.name);
  if (dirtyNames > 0) {
    issues.push({
      code: 'ARTIST_DISPLAY_NAME_CLARITY',
      severity: 'warning',
      message: `检测到 ${dirtyNames} 个含糊显示名（如 ${dirtySamples.join('、')}），建议改为明确中文语义名`,
    });
  }

  return issues;
}
