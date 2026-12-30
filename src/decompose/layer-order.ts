/**
 * Live2D 语义前后层级（Z-order）分档与稳定自动校正。
 *
 * 为何独立成模块：第三方拆层模型（如 Ming-Image 等）常把蝶翼、披风等大轮廓误排在人物前方，
 * 这里用可审计的语义分档词典与稳定排序，将明确可识别的图层按底到顶顺序归位，并保留同档内相对顺序。
 */

import type { LayerOrderMove, RgbaBuffer } from "./types";

interface TierRule {
  tier: number;
  label: string;
  pattern: RegExp;
}

/** 由底（0）到顶（100）的严格词典顺序：越具体的语义规则排在越前面，避免「前头纱」误命中「头纱」。 */
const TIER_RULES: readonly TierRule[] = [
  // 前景特效（98）
  {
    tier: 98,
    label: "前景特效",
    pattern: /(前景特效|飘雪|花瓣|星光|光尘|泡泡|光效|foreground|fx|effect|sparkle|petal|bubble|snow)/i,
  },
  // 发饰 / 前头纱 / 头饰（93）
  {
    tier: 93,
    label: "发饰/前头纱",
    pattern: /(前头纱|front[\s_-]*veil|发饰|头饰|皇冠|发卡|发箍|蝴蝶结|头花|冠饰|项链|choker|accessory|crown|tiara|hairpin|ribbon|bow|necklace|headwear|hat|ornament|earring)/i,
  },
  // 前发 / 侧发 / 刘海（86）
  {
    tier: 86,
    label: "前发/刘海",
    pattern: /(前发|刘海|侧发|鬓发|额发|front[\s_-]*hair|bangs|fringe|side[\s_-]*hair|hair[\s_-]*side|hair[\s_-]*front|hair[\s_-]*bangs)/i,
  },
  // 五官（78）
  {
    tier: 78,
    label: "五官",
    pattern: /(五官|眼睛|左眼|右眼|瞳孔|眼白|睫毛|眼睑|眉毛|眉|鼻子|嘴唇|嘴巴|口腔|腮红|eyebrow|brow|eyelash|lash|pupil|iris|sclera|eye|nose|mouth|lip|blush|expression)/i,
  },
  // 脖颈 / 头部 / 脸 / 耳（68）
  {
    tier: 68,
    label: "头脸/脖颈",
    pattern: /(脖颈|脖子|头底|脸底|脸部|面部|头部|耳朵|左耳|右耳|head|face|neck|ear)/i,
  },
  // 手臂 / 手 / 手指 / 袖 / 道具（58）
  {
    tier: 58,
    label: "手臂/手/道具",
    pattern: /(左手|右手|手掌|手指|手部|手臂|左臂|右臂|前臂|大臂|小臂|袖口|衣袖|道具|玩偶|武器|持物|arm|hand|finger|sleeve|cuff|prop|doll|weapon|item)/i,
  },
  // 躯干 / 衣服 / 裙摆 / 腿鞋 / 人物主体（45）
  {
    tier: 45,
    label: "主体/服饰/腿部",
    pattern: /(人物主体|角色主体|主体|裙摆|裙子|婚纱|衣服|上衣|下装|躯干|身体|抹胸|腰封|双腿|左腿|右腿|腿部|脚部|鞋子|袜子|character|body|torso|dress|skirt|gown|clothes|outfit|topwear|bottomwear|leg|foot|shoe|sock)/i,
  },
  // 后发（30）
  {
    tier: 30,
    label: "后发",
    pattern: /(后发|长发后|发尾后|back[\s_-]*hair|hair[\s_-]*back|rear[\s_-]*hair)/i,
  },
  // 后翅膀 / 蝶翼 / 后头纱 / 披风 / 尾巴（20）
  {
    tier: 20,
    label: "翅膀/后纱/披风",
    pattern: /(后头纱|back[\s_-]*veil|蝶翼|翅膀|左翼|右翼|羽翼|翼|披风|斗篷|尾巴|wing|wings|cape|cloak|tail|rear[\s_-]*veil)/i,
  },
  // 背景（5）
  {
    tier: 5,
    label: "背景",
    pattern: /(背景|底图|环境|天空|舞台|画布底|background|backdrop|bg|sky|environment|stage)/i,
  },
];

export interface LayerCoverageInfo {
  canvasWidth: number;
  canvasHeight: number;
  left: number;
  top: number;
  rgba: RgbaBuffer;
}

export interface TierClassification {
  tier: number | null;
  reason: string;
}

/** 计算单层相对整画布的不透明像素覆盖率，仅用于未命名底图层的兜底识别。 */
function computeOpaqueCoverage(info: LayerCoverageInfo): number {
  const total = info.canvasWidth * info.canvasHeight;
  if (total <= 0) return 0;
  const d = info.rgba.data;
  let opaque = 0;
  for (let i = 3; i < d.length; i += 4) {
    if (d[i]! >= 220) opaque++;
  }
  return opaque / total;
}

/** 识别单个图层所属的 Live2D Z-order 语义分档；无法确定语义时返回 tier=null 以保留原相对顺序。 */
export function classifyLayerZTier(name: string, coverage?: LayerCoverageInfo): TierClassification {
  const clean = name.trim();
  for (const rule of TIER_RULES) {
    if (rule.pattern.test(clean)) {
      return { tier: rule.tier, reason: `语义匹配:${rule.label}` };
    }
  }
  // 无明确语义命名的满画布高不透明层（>=85%）通常为底图背景。
  if (coverage) {
    const cov = computeOpaqueCoverage(coverage);
    if (cov >= 0.85) {
      return { tier: 5, reason: `高覆盖率背景(${(cov * 100).toFixed(0)}%)` };
    }
  }
  return { tier: null, reason: "未匹配语义分档" };
}

export interface OrderableLayerItem {
  name: string;
  rgba: RgbaBuffer;
  left: number;
  top: number;
}

/**
 * 将底到顶顺序的图层列表按语义分档稳定重排：
 * - 同分档图层保持原相对顺序；
 * - 未匹配语义分档的图层固定在其前一个已定档图层附近（保持原相对位次），避免意外乱序。
 */
export function autoOrderLayersBottomToTop<T extends OrderableLayerItem>(
  layers: readonly T[],
  canvasWidth: number,
  canvasHeight: number,
): { ordered: T[]; moves: LayerOrderMove[] } {
  if (layers.length <= 1) {
    return { ordered: [...layers], moves: [] };
  }

  const tagged = layers.map((layer, origIdx) => {
    const cls = classifyLayerZTier(layer.name, {
      canvasWidth,
      canvasHeight,
      left: layer.left,
      top: layer.top,
      rgba: layer.rgba,
    });
    return { layer, origIdx, tier: cls.tier, reason: cls.reason };
  });

  // 未识别分档的层沿用最近已识别层（前向或后向）的分档，保证不跨越无关联语义区间。
  const effectiveTiers = tagged.map((t) => t.tier);
  if (effectiveTiers.every((t) => t === null)) {
    return { ordered: [...layers], moves: [] };
  }
  let lastKnown = 50;
  for (let i = 0; i < effectiveTiers.length; i++) {
    if (effectiveTiers[i] !== null) {
      lastKnown = effectiveTiers[i]!;
    } else {
      effectiveTiers[i] = lastKnown;
    }
  }

  const entries = tagged.map((t, i) => ({
    ...t,
    sortTier: effectiveTiers[i]!,
  }));
  entries.sort((a, b) => (a.sortTier !== b.sortTier ? a.sortTier - b.sortTier : a.origIdx - b.origIdx));

  const ordered = entries.map((e) => e.layer);
  const moves: LayerOrderMove[] = [];
  for (let newIdx = 0; newIdx < entries.length; newIdx++) {
    const e = entries[newIdx]!;
    if (e.origIdx !== newIdx) {
      moves.push({
        name: e.layer.name,
        fromIndex: e.origIdx,
        toIndex: newIdx,
        tier: e.sortTier,
        reason: e.reason,
      });
    }
  }
  return { ordered, moves };
}
