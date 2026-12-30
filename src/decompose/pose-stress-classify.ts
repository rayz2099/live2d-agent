/**
 * 姿态压测图层语义分类与成对表情变体挑选（从 pose-stress-rsi.ts 拆出以保持单文件紧凑）。
 */
import type { PoseStressLayerInput } from "./pose-stress-rsi";

export interface LayerBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  empty: boolean;
}

export interface PoseStressClassification {
  baseIndices: number[];
  head: number[];
  headCore: number[];
  headBase: number[];
  baseEye: number[];
  baseMouth: number[];
  armLeft: number[];
  armRight: number[];
  sleeveLeft: number[];
  sleeveRight: number[];
  armOnlyLeft: number[];
  armOnlyRight: number[];
  legLeft: number[];
  legRight: number[];
  lowerBody: number[];
  torsoStatic: number[];
  staticAux: number[];
  wings: number[];
  wingLeft: number[];
  wingRight: number[];
  eyeVariants: number[];
  mouthVariants: number[];
  props: number[];
}

const LEFT_SIDE_RE = /(?:^|[_-])l(?:$|[_-])|left|左|near/;
const RIGHT_SIDE_RE = /(?:^|[_-])r(?:$|[_-])|right|右|far/;

const ANATOMY_TOK_RE =
  /arm|hand|sleeve|cuff|paw|leg|foot|head|face|hair|wing|torso|chest|shirt|skirt|dress|neck|collar|手臂|手掌|前袖|手腕|袖口|臂|袖|腿|脚|头|脸|头发|后发|前发|侧发|刘海|发束|鬓发|翼|躯干|身体|裙|衣|颈/;
const PROP_TOK_RE = /\b(prop|bulb|lightbulb|sparkle|item|effect)\b|灯泡|道具|特效/;
const AMBIENT_FX_RE = /glow|particle|sparkle|stardust|floating_?feather|光效|星芒|星屑|光珠|散光|粒子|浮羽|飘羽|落羽/;

// 局部部件命名允许带 ·/_/-/空格 分隔符，防止「后发·主体衬底」或「口部·原画微张」被钉死在躯干。
const PART_SUB_BODY_RE =
  /(?:后发|前发|侧发|刘海|鬓发|头发|头|脸|臂|手|袖|腿|脚|翼|翅膀|发|耳|眼|嘴|口|唇|鼻|眉|颈|脖|肩)[\s·•・/|_-]{0,3}(?:部|片|束|层|底|衬)?[\s·•・/|_-]{0,3}(?:主体|底图|原画)/;
const MAIN_BODY_RE = /(?:主体|底图|main_?body|full_?body|character_?body|body_?base|^(?:整身|全身)?原画$|原画底图)/;

const NECK_ACC_RE = /collar|scarf|neckerchief|strap|tie|bow|衣领|领口|围巾|红领巾|背带|肩带|领结/;
const HEAD_ACC_RE = /headwear|hairpin|crown|tiara|halo|头饰|发饰|发卡|头冠|皇冠|王冠|光环/;
const EYE_TOK_RE = /eye|pupil|iris|lash|眼|瞳|睫/;
const MOUTH_TOK_RE = /mouth|lip|嘴|口/;
const HAIR_OR_HAT_RE = /hair|bang|hat|crown|头发|后发|前发|侧发|发束|鬓发|刘海|帽|冠/;
const MOUTH_KIT_RE = /口腔|牙齿|舌|唇缘|cavity|teeth|tongue|\blip\b/;

/**
 * 启发式归类解剖部位、隐藏表情变体与道具层，实现引擎无关的自动姿态压测分组。
 * 规则重点规避中文分组前缀（如「道具·画右托书手」）与间隔符命名（如「后发·主体衬底」）造成的误判。
 */
export function classifyPoseStressLayers(
  layers: PoseStressLayerInput[],
  boxes: LayerBox[],
  charCx: number,
): PoseStressClassification {
  const baseIndices: number[] = [];
  const head: number[] = [];
  const headBase: number[] = [];
  const headCore: number[] = [];
  const headAux: number[] = [];
  const staticAux: number[] = [];
  const baseEye: number[] = [];
  const baseMouth: number[] = [];
  const armLeft: number[] = [];
  const armRight: number[] = [];
  const legLeft: number[] = [];
  const legRight: number[] = [];
  const sleeveLeft: number[] = [];
  const sleeveRight: number[] = [];
  const armOnlyLeft: number[] = [];
  const armOnlyRight: number[] = [];
  const lowerBody: number[] = [];
  const torsoStatic: number[] = [];
  const wings: number[] = [];
  const wingLeft: number[] = [];
  const wingRight: number[] = [];
  const eyeVariants: number[] = [];
  const mouthVariants: number[] = [];
  const props: number[] = [];

  const isLeftSide = (tok: string, cx: number): boolean => {
    const expL = LEFT_SIDE_RE.test(tok);
    const expR = RIGHT_SIDE_RE.test(tok);
    return expL || (!expR && cx < charCx);
  };

  for (let i = 0; i < layers.length; i++) {
    const l = layers[i]!;
    const box = boxes[i]!;
    if (box.empty) continue;
    const tok = [l.name, ...(l.tags ?? [])].join(" ").toLowerCase();

    if (l.variantRole === "reference" || /\b(ref|reference|guide)\b|参考|原图/.test(tok)) continue;
    // 显式 prop 角色、隐藏道具或无解剖词的纯道具仍跳过基础姿态；可见持物手/前袖保留在基础层参加手臂压测。
    if (l.variantRole === "prop" || (PROP_TOK_RE.test(tok) && (l.hidden || !ANATOMY_TOK_RE.test(tok)))) {
      props.push(i);
      continue;
    }
    if (l.hidden || l.variantRole === "variant") {
      if (/eye|blink|wink|lash|眼|闭眼|开心眼|睫/.test(tok)) eyeVariants.push(i);
      else if (/mouth|smile|curious|open|closed|cavity|teeth|tongue|嘴|口|张嘴|闭嘴|好奇|牙|舌|唇/.test(tok)) {
        mouthVariants.push(i);
      }
      continue;
    }

    baseIndices.push(i);
    if (EYE_TOK_RE.test(tok)) baseEye.push(i);
    if (MOUTH_TOK_RE.test(tok)) baseMouth.push(i);

    // 前景散光/浮羽粒子继续留在基础渲染，但剥离至 staticAux 避免混入躯干锚点拉偏翼根与颈领测距。
    if (AMBIENT_FX_RE.test(tok) && !ANATOMY_TOK_RE.test(tok)) {
      staticAux.push(i);
      continue;
    }

    // 整身主体层优先归入躯干锚点；允许部件名与「主体/底图」之间带 ·/_/- 等分隔符，防「后发·主体衬底」被钉死在躯干。
    const isPartSubBody = PART_SUB_BODY_RE.test(tok);
    const isMainBody = !isPartSubBody && MAIN_BODY_RE.test(tok);
    if (isMainBody) {
      torsoStatic.push(i);
      continue;
    }

    // 翅膀属于背部独立附着件而非手臂，放入 staticAux 不拉偏躯干枢轴；非静态翅膀同步纳入 ±12° 根部扇动压测。
    const isStaticTag = /static|fixed|固定/.test(tok);
    const isWing = /wing|feather|翼|羽翼|蝶翼|翅膀/.test(tok);
    if (isWing) {
      staticAux.push(i);
      if (!isStaticTag) {
        wings.push(i);
        (isLeftSide(tok, box.cx) ? wingLeft : wingRight).push(i);
      }
      continue;
    }

    const isNeckAcc = NECK_ACC_RE.test(tok);
    const isHeadAcc = HEAD_ACC_RE.test(tok);
    const isSleeve = /sleeve|cuff|袖/.test(tok);
    const isArm = isSleeve || /arm|hand|paw|臂|手|爪/.test(tok);
    // 躯干与衣裙一体层应作为躯干锚点（而非下身摆动件），保障半身立绘稳定与翅膀锚点完整。
    const isTorsoCore = /torso|chest|shirt|upper_?body|bodice|躯干|身体|上衣|胸廓|衣身/.test(tok);
    const isLower =
      !isTorsoCore &&
      /lower_?body|belly|hip|pelvis|skirt|pants|shorts|下身|下半身|肚|臀|裤|裙/.test(tok);
    const isLeg = !isLower && /leg|foot|shoe|thigh|calf|腿|脚|鞋/.test(tok);
    const isHeadCore = !isNeckAcc && !isHeadAcc && /head|face|头|脸/.test(tok);
    const isHeadAux =
      !isNeckAcc &&
      !isHeadCore &&
      (isHeadAcc || /ear|eye|lash|brow|snout|nose|mouth|lip|cheek|hair|hat|horn|耳|眼|睫|眉|鼻|嘴|口|唇|腮|发|帽|角/.test(tok));

    if (isArm) {
      const left = isLeftSide(tok, box.cx);
      (left ? armLeft : armRight).push(i);
      if (isSleeve) (left ? sleeveLeft : sleeveRight).push(i);
      else (left ? armOnlyLeft : armOnlyRight).push(i);
    } else if (isLeg) {
      (isLeftSide(tok, box.cx) ? legLeft : legRight).push(i);
    } else if (isLower) {
      (isStaticTag ? torsoStatic : lowerBody).push(i);
    } else if (isHeadCore) {
      headCore.push(i);
    } else if (isHeadAux) {
      headAux.push(i);
    } else {
      torsoStatic.push(i);
    }
  }

  // 仅在存在独立核心头部层时才将发束/头饰/五官并入头部压测；headBase 只取干净脸底（保留含「耳」脸底，剔除发/帽/冠/五官）。
  if (headCore.length > 0) {
    for (const idx of [...headCore, ...headAux]) head.push(idx);
    for (const idx of headCore) {
      const l = layers[idx]!;
      const tok = [l.name, ...(l.tags ?? [])].join(" ").toLowerCase();
      if (!EYE_TOK_RE.test(tok) && !MOUTH_TOK_RE.test(tok) && !HAIR_OR_HAT_RE.test(tok)) {
        headBase.push(idx);
      }
    }
  } else {
    staticAux.push(...headAux);
  }

  return {
    baseIndices,
    head,
    headCore,
    headBase,
    baseEye,
    baseMouth,
    armLeft,
    armRight,
    sleeveLeft,
    sleeveRight,
    armOnlyLeft,
    armOnlyRight,
    legLeft,
    legRight,
    lowerBody,
    torsoStatic,
    staticAux,
    wings,
    wingLeft,
    wingRight,
    eyeVariants,
    mouthVariants,
    props,
  };
}

/**
 * 挑选面板 4 表情切换变体集合：
 * 闭眼若成对出现显式左/右层则成对返回，避免只替换单眼造成误报；
 * 嘴部若无单层闭嘴/好奇变体但存在多部件张口套件（口腔/牙齿/舌/唇缘），则返回完整套件。
 */
export function pickExpressionVariants(
  layers: PoseStressLayerInput[],
  eyeVariants: number[],
  mouthVariants: number[],
): { eyeVars: number[]; mouthVars: number[] } {
  const eyePref = /closed|happy|blink|闭眼|开心/;
  let eyeVars: number[] = [];
  if (eyeVariants.length > 0) {
    const preferred = eyeVariants.filter((idx) => eyePref.test(layers[idx]!.name.toLowerCase()));
    const pool = preferred.length > 0 ? preferred : eyeVariants;
    const closedPool = pool.filter((idx) => /closed|blink|闭眼/.test(layers[idx]!.name.toLowerCase()));
    const pickPool = closedPool.length >= 2 ? closedPool : pool;
    const leftEye = pickPool.find((idx) => LEFT_SIDE_RE.test(layers[idx]!.name.toLowerCase()));
    const rightEye = pickPool.find((idx) => RIGHT_SIDE_RE.test(layers[idx]!.name.toLowerCase()));
    eyeVars = leftEye !== undefined && rightEye !== undefined && leftEye !== rightEye
      ? [leftEye, rightEye]
      : [pickPool[0]!];
  }

  const mouthPref = /closed|curious|o_?mouth|闭嘴|好奇/;
  let mouthVars: number[] = [];
  if (mouthVariants.length > 0) {
    const singlePref = mouthVariants.find((idx) => mouthPref.test(layers[idx]!.name.toLowerCase()));
    if (singlePref !== undefined) {
      mouthVars = [singlePref];
    } else {
      const kit = mouthVariants.filter((idx) => MOUTH_KIT_RE.test(layers[idx]!.name.toLowerCase()));
      mouthVars = kit.length >= 2 ? kit : [mouthVariants[0]!];
    }
  }

  return { eyeVars, mouthVars };
}
