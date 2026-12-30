/**
 * Clean-Room Live2D 分级 DAG 拆层拓扑与提示词模板定义。
 *
 * 所有提示词均为针对 live2d-agent 独立编写（Clean-Room），
 * 命名严格对齐 Live2D 角色自身左右视角（_R = 角色右侧/画面左，_L = 角色左侧/画面右）
 * 与 src/live2d-editor/auto-rig-builder.ts 的语义分类桶。
 */

export type PipelineTier = "standard" | "commercial";
export type PipelineBackend = "auto" | "ming-image" | "gemini-interactions" | "hybrid";

export interface DagPassSpec {
  id: "p1_body" | "p2_face" | "p3_hair" | "p4_eyes" | "commercial_mouth_ref" | "commercial_mouth_split" | "commercial_eyes_closed";
  expectedLayers: number;
  layerNames: string[];
  prompt: string;
}

/** 构造 Pass 1（全身宏观拆分）规格，支持传入自定义部件清单覆盖默认人形拓扑。 */
export function buildBodyPassSpec(customParts?: string[]): DagPassSpec {
  if (customParts && customParts.length > 0) {
    const clean = customParts.map((s) => s.trim()).filter(Boolean).slice(0, 11);
    const layerNames = ["background", ...clean];
    const lines = layerNames.map((nm, idx) => `Layer ${idx + 1}: ${nm}. Isolated transparent layer aligned to the original framing.`);
    return {
      id: "p1_body",
      expectedLayers: layerNames.length,
      layerNames,
      prompt: [
        `Decompose this illustration into ${layerNames.length} aligned layers preserving exact scale, linework, colors, and silhouette.`,
        "Keep every foreground layer strictly transparent (RGBA PNG) outside its own pixels and reconstruct naturally occluded underlay areas.",
        ...lines,
      ].join("\n"),
    };
  }
  const layerNames = [
    "background",
    "back_wings",
    "back_hair",
    "body_torso",
    "arms_hands",
    "head_whole",
    "headwear",
  ];
  return {
    id: "p1_body",
    expectedLayers: 7,
    layerNames,
    prompt: [
      "Split this anime character artwork into 7 pixel-aligned PNG layers for 2D skeletal rigging.",
      "Preserve exact character position, framing, colors, and line art. Every layer after Layer 1 must have a genuine transparent alpha background (no fake grid or solid backdrop).",
      "Layer 1 (background): Clean backdrop with the character removed; if the input image already has a transparent or plain empty background, leave Layer 1 fully transparent.",
      "Layer 2 (back_wings): Wings, capes, cloaks, tails, or rear silhouettes sitting behind the character and behind the rear hair (leave fully transparent if none exist).",
      "Layer 3 (back_hair): Rear hair only (excluding wings/capes/tails). Continue hair texture solidly behind the jawline, neck, and shoulders so turning the head reveals no empty gap.",
      "Layer 4 (body_torso): Torso, outfit, skirt, legs, and footwear without arms or head. Extend the upper neck smoothly upward slightly past the chin boundary.",
      "Layer 5 (arms_hands): Both arms, sleeves, hands, and held objects (such as staves, weapons, or books), capping hidden shoulder joints smoothly.",
      "Layer 6 (head_whole): Complete head including face, ears, eyebrows, eyes, nose, mouth, bangs, and side hair strands (excluding rear hair, wings, and headwear).",
      "Layer 7 (headwear): Hats, crowns, tiaras, hairpins, ribbons, hair chains, or top ornaments (leave fully transparent if none exist).",
    ].join("\n"),
  };
}

/** 构造 Pass 2（头部放大框：五官与干净脸底）规格。 */
export function buildFacePassSpec(): DagPassSpec {
  return {
    id: "p2_face",
    expectedLayers: 5,
    layerNames: ["remainder", "face_base", "brows_pair", "eyes_whole", "nose_mouth"],
    prompt: [
      "Separate this head crop into 5 pixel-aligned PNG layers preserving the exact original expression and art style.",
      "Do not crop, zoom, or shift any feature. Layers 2 to 5 must use true RGBA transparency.",
      "Layer 1 (remainder): Remaining surrounding hair and background regions.",
      "Layer 2 (face_base): Clean skin face oval, ears, and soft cheek blush with eyebrows, eyes, nose, mouth, and front hair completely removed and painted over smoothly.",
      "Layer 3 (brows_pair): Both left and right eyebrows only.",
      "Layer 4 (eyes_whole): Both complete eyes (whites, irises, highlights, upper and lower lashes).",
      "Layer 5 (nose_mouth): Nose mark and mouth strictly matching the original artwork's exact mouth openness, shape, size, and soft painterly/line style — do NOT redraw a closed or slightly parted mouth into a wider open mouth, and do NOT invent dark outline contours that are not in the input.",
    ].join("\n"),
  };
}

/** 构造 Pass 3（头部放大框：前刘海、左右鬓发与脸后暗面发片衬底）规格。 */
export function buildHairPassSpec(): DagPassSpec {
  return {
    id: "p3_hair",
    expectedLayers: 5,
    layerNames: ["remainder", "hair_bangs", "hair_side_R", "hair_side_L", "rear_hair_underlay"],
    prompt: [
      "Separate the hair regions in this head crop into 5 pixel-aligned PNG layers for layered swaying physics.",
      "Keep exact framing and linework; layers 2 to 5 must use true transparent RGBA backgrounds.",
      "Layer 1 (remainder): Face, eyes, and everything except foreground hair (fill covered forehead skin underneath removed bangs).",
      "Layer 2 (hair_bangs): Front bangs, forehead strands, and cowlick ahoge.",
      "Layer 3 (hair_side_R): Side hair lock framing the viewer-left side of the face (character right).",
      "Layer 4 (hair_side_L): Side hair lock framing the viewer-right side of the face (character left).",
      "Layer 5 (rear_hair_underlay): Continuous dark shaded interior hair mass sitting behind the head and jawline to prevent gaps during head rotation.",
    ].join("\n"),
  };
}

/** 构造 Pass 4（眼部放大框：眼白 / 完整虹膜 / 高光 / 上睫毛 / 下睫毛）规格。 */
export function buildEyesPassSpec(): DagPassSpec {
  return {
    id: "p4_eyes",
    expectedLayers: 6,
    layerNames: ["bare_skin", "sclera_pair", "iris_pair", "eye_highlights", "lashes_upper_pair", "lashes_lower_pair"],
    prompt: [
      "Decompose this close-up pair of eyes into 6 pixel-aligned PNG layers for blinking and gaze rigging.",
      "Maintain exact framing and line art. Layers 2 to 6 must have genuine transparent alpha backgrounds.",
      "Layer 1 (bare_skin): Skin background around the eyes with eye contents removed.",
      "Layer 2 (sclera_pair): Solid opaque eye-white shapes for both eyes with no holes where irises or lashes were.",
      "Layer 3 (iris_pair): Complete circular colored irises and pupils for both eyes, with highlights painted over using matching iris gradients.",
      "Layer 4 (eye_highlights): Crisp specular highlight dots and catchlights only.",
      "Layer 5 (lashes_upper_pair): Upper lash lines and eyelid crease strokes.",
      "Layer 6 (lashes_lower_pair): Lower lash lines and inner corner ticks.",
    ].join("\n"),
  };
}

/** 商业精修档 Step A：在头部框上先生成对齐的张嘴参考帧。 */
export function buildMouthRefPassSpec(): DagPassSpec {
  return {
    id: "commercial_mouth_ref",
    expectedLayers: 1,
    layerNames: ["mouth_open_ref"],
    prompt: [
      "Keep the exact framing, eyes, hair, skin tone, and style of this anime head crop, but change only the mouth to a clean neutral open oval speaking pose showing dark interior cavity, subtle upper teeth, and tongue.",
      "Return 1 aligned PNG image.",
    ].join("\n"),
  };
}

/** 商业精修档 Step B：附带 Step A 张嘴参考图拆分口腔 4 件套。 */
export function buildMouthSplitPassSpec(): DagPassSpec {
  return {
    id: "commercial_mouth_split",
    expectedLayers: 5,
    layerNames: ["mouth_ref_base", "mouth_cavity", "mouth_teeth", "mouth_tongue", "mouth_lip_open"],
    prompt: [
      "Using the second reference image showing the open mouth, split the mouth into 5 pixel-aligned PNG layers (layers 2 to 5 strictly transparent RGBA):",
      "Layer 1 (mouth_ref_base): Reference base image unchanged.",
      "Layer 2 (mouth_cavity): Dark interior mouth shape only.",
      "Layer 3 (mouth_teeth): Upper teeth strip slightly taller than the opening so a mask clips it cleanly.",
      "Layer 4 (mouth_tongue): Tongue shape extending slightly past the bottom rim for clipping.",
      "Layer 5 (mouth_lip_open): Outer lip contour outline around the open mouth.",
    ].join("\n"),
  };
}

/** 商业精修档：在眼部框生成闭眼替换变体。 */
export function buildClosedEyesPassSpec(): DagPassSpec {
  return {
    id: "commercial_eyes_closed",
    expectedLayers: 2,
    layerNames: ["closed_eyes_ref", "eyes_closed_pair"],
    prompt: [
      "Produce 2 pixel-aligned PNG layers showing both eyes gently closed with matching lashes and skin tone (do not alter framing or head shape):",
      "Layer 1 (closed_eyes_ref): The eye region with both eyes closed smoothly.",
      "Layer 2 (eyes_closed_pair): Only the curved closed upper eyelash strokes on a transparent RGBA background.",
    ].join("\n"),
  };
}
