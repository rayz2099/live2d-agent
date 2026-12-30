# Live2D / Spine 角色立绘与拆图源图规范（Artwork Standard）

本文档面向画师与 AI 生图工作流，定义进入 `live2d-agent` 拆图与绑定管线前的立绘构图、姿态、关节遮挡、肌理与画布标准。高质量源图可消除 80% 以上的后期补画伪影、旋转撕裂与接缝黑边。

---

## 1. 姿态规范：A-Pose 优先与中位旋转力学

| 指标 | Live2D 推荐标准 | Spine 推荐标准 | 说明 |
| --- | --- | --- | --- |
| **双臂张角（相对躯干中轴）** | **35°–55°**（标准 A-Pose） | **45°–75°**（宽展 A-Pose） | 腋下清晰留空，手臂与躯干不粘连 |
| **手掌与指尖** | 自然舒展微张，掌心轻朝内/前 | 同左，避免手指遮挡衣摆或腰带 | 便于单独拆分袖口与手部旋转 |
| **双腿站姿** | 与肩同宽自然站立，内侧留缝 | 自然微开（约 10°–20°） | 便于迈步、跳跃与下蹲压缩形变 |

### 为什么选 A-Pose 而非垂直垂臂或 90° T-Pose？

- **中位旋转力学（Mid-Range Rotation Mechanics）**：角色实际动作通常覆盖「垂臂（0°~15°）」到「欢呼高举（105°~135°）」。A-Pose 恰好处于运动区间中点，将向上抬臂与向下垂臂的网格形变幅度各减半，显著抑制肩袖过度拉伸或挤压折叠。
- **对比垂直垂臂（0°）**：垂臂会导致大臂紧贴躯干、腋下遮挡严重，拆图必须大面积 AI 补画衣身与手臂内侧，极易产生纹理断层与抬臂撕裂。
- **对比纯 90° T-Pose**：水平平举在自然垂臂时需向下旋转近 80°，会引发肩峰隆起畸变、衣褶重力方向完全反向，且 Q 版/毛绒吉祥物在 90° T-Pose 下极易失真。

---

## 2. 朝向与中性表情规范

1. **标准朝向**：优先纯正面（Front）或轻 3/4 正面（偏转 ≤ 15°），双肩与髋部基本保持水平，避免大角度侧身导致远端手臂或耳朵被遮挡。
2. **中性基础表情**：
   - 双眼自然睁开、视线正前、左右瞳孔对称，禁止以单眼 Wink、紧闭眼或夸张泪眼作为默认基础层。
   - 嘴巴保持自然微闭或轻微笑，严禁夸张大张嘴遮挡下巴轮廓线。
   - 表情变体（闭眼、开心弯眼、好奇 O 嘴、闭嘴等）与道具（如灵感小灯泡）统一作为独立隐藏替换层叠加在干净的 `head_base` 上。

---

## 3. 自然关节遮挡与一体化分支网格规则

### 3.1 优先用服饰天然分界遮盖旋转轴

在角色设计阶段尽量用服装边缘自然覆盖骨骼旋转节点，旋转时无需强行修补裸露接缝：

- **颈部 / 下巴**：衣领、红领巾、围巾、领结遮盖头部歪转（`±20°`）与点头旋转轴。
- **肩部 / 腋下**：背带（如黄色肩带）、袖口接缝、披肩边缘遮盖大臂高举（`+105°`）旋转轴；大臂顶端需向袖口或背带内侧预留 **15–25 px** 重叠裕量。
- **腰部 / 髋部**：上衣下摆、腰带、裤腰天然覆盖躯干与双腿分界。

### 3.2 一体化分支网格规则（Unified Branch-Mesh Rule）与反几何作弊规范

当角色属于 **短袖连体软布料上衣**、**无裤子毛绒吉祥物（肚皮与双腿同色连续毛绒）** 或 **耳朵与头皮无缝生长** 时，严禁沿直线强行硬切：

- **短袖软布料上衣一体化**：`torso_shirt + sleeve_L + sleeve_R` 必须保留为单一连续软布料图层，在 Spine 中通过分支蒙皮网格（Branch Skinned Mesh）驱动肩袖随动弯曲——**严禁将短袖强行硬切为硬纸板梯形独立片**，导致抬臂时肩头出现开放三角缺角。仅当存在明确物理遮挡袖口（如长袖/宽松袖口）时，才将 `arm_L` / `arm_R` 独立拆分并藏于袖口内侧。
- **下身连体结构与刚性颅骨 + 独立耳层（Rigid Cranium + Independent Ears）**：保留单一连续的 `lower_body`（包含肚皮与双腿整体轮廓），通过 Spine / Live2D 自由网格与多骨骼权重实现迈步与下蹲，彻底杜绝髋部 1px 刀切黑线与白缝撕裂；**但 `head_base` 必须保持刚性颅骨（仅归属单一头部控制骨/变形器，严禁混绑耳骨或 ≥3 根躯干/肢体骨，也严禁非均匀缩放 `|sx - sy| > 0.18` 压扁头型），`ear_L` / `ear_R` 必须拆分为独立图层垫在脑后随各自耳骨独立摆动**，五官采用 2.5D 视差位移与独立变体切换，彻底杜绝“橡皮头”拉扯。
- **严禁平涂几何补丁与刀切缺角**：关节延展与补底必须使用颗粒对齐的 AI 原位补全（`matchGrainAndTone`）与平滑轮廓补齐，**严禁贴平涂纯色圆形/矩形块应付压测**；确需拆分的无缝毛绒接缝必须使用 `featherSeamEdge` 对内嵌边施加 **12–20 px 余弦/Hermite 羽化渐变**并先中和硬切暗边再 Color Bleed。
- **补图重算与埋深工程细则**（实证详情见 [Front-2.5D 拆图与 12fps RSI 实战沉淀](front25d-rsi-tuning.md)）：
  1. **不可变基线重算**：涉及扩边、重拆耳或补底的脚本每次必须从**未拆分的只读基线修订**重新派生，严禁对已被裁切羽化的中间图层循环二次剥皮或跳过重切分支；
  2. **耳根埋深与纵向边界解耦**：独立 `ear_L`/`ear_R` 埋入 `head_base` 脑后的透明渐隐仅置于最内侧收口末端（保留极端耳角 `>= 25px` 实心深度），确保横跨颅骨切线处始终保持全不透明垫底，避免双层半透叠加在摆耳时漏白洞；
  3. **非对称颈领与浮点平滑防闸刀边**：衣物/颈领清理严禁使用宽窗口滑动 `Math.min`（会把台阶压成 `>= 32px` 轴向硬切直边）或盲目向左右对称外扩顶开静息接触带；须先用窄窗跨越 2–4px 描边接缝，再做 `Float64Array` 三角加权平滑并叠加手绘噪点抖动羽化。

---

## 4. 描边、肌理与画布技术规格

| 参数 | 推荐规格 | 硬性底线 / 风险阈值 |
| --- | --- | --- |
| **画布分辨率** | **2048×2048 ~ 4096×4096 px** | 最低 ≥ 1024 px；`< 700 px` 判定为 `high_risk` |
| **色彩格式** | **8-bit sRGB RGBA（直通 Alpha）** | 禁用 CMYK、16-bit 非标准通道与预乘脏黑底 |
| **背景类型** | 纯透明 PNG（首选）或纯净色度键（`#00FF00` 绿幕 / `#0000FF` 蓝幕） | 严禁复杂渐变/场景/投影背景（`complex` 拒绝盲抠） |
| **四周留白** | 四边均 **≥ 10%** 画布宽高 | `< 5%` 判定为贴边风险，需补透明安全留白 |
| **外轮廓描边** | 线条闭合均匀（约画布宽度的 0.25%–0.6%），无背景反光溢色 | 色度键出图须走 `extractChromaKey` 溢色净化（despill） |
| **手绘颗粒肌理** | 保持全局统一笔触（蜡笔/粉笔/彩铅等） | `grainStd ≥ 6` 时，局部 AI 补底后必须走 `matchGrainAndTone` 还原颗粒 |

> **色度键选色原则**：若角色含大量绿色元素则改用纯蓝幕 `#0000FF`；若含蓝色领口与黄色背带则优先纯绿幕 `#00FF00`。切勿让背景色与角色服饰主色重合，且禁止在地面绘制投影或角色外发光。

---

## 5. AI 生图标准 Prompt 模板（即拿即用）

### 中文提示词模板

```text
单人全身立绘，标准正面 A-Pose 站姿，双臂自然向两侧斜下方张开 45 度、腋下清晰留空、手指自然微张不遮挡躯干，双腿自然微微分开站立。中性放松表情，双眼睁开平视前方，自然微笑。角色完整居中，四周保留至少 15% 纯净留白，头顶、指尖与脚底均不被裁切。纯色 #00FF00 均匀绿幕背景（或纯透明背景），无地面阴影、无环境反光、无外发光、无文字水印。清晰统一的暖棕色手绘蜡笔轮廓线，服饰领口/背带/袖口边界明确，2D 平面插画无透视畸变。
```

### English Prompt Template

```text
Full-body single character design sheet, symmetrical front-facing A-pose, arms relaxed outward at 45-55 degrees with clear armpit gap, fingers slightly spread away from torso, legs slightly apart. Neutral calm expression, eyes open looking straight ahead, gentle smile. Entire character centered with at least 15% clean margin on all four sides, nothing cropped. Flat uniform pure chroma green (#00FF00) backdrop, zero cast shadow, zero ambient bounce light, zero glow, no text or watermark. Clean consistent outline, flat 2D rigging-ready illustration, crisp clothing seam boundaries.
```

### Negative Prompt（反向避坑词）

```text
cropped, touching border, arms pressed to body, crossed arms, extreme perspective, dynamic action pose, wink, closed eyes, wide open mouth, drop shadow, floor shadow, gradient background, complex scenery, green spill, rim light, text, watermark, multiple views
```

---

## 6. 拆图前 Pre-flight 验收清单（对照 `runArtworkPreflight`）

在启动拆图与绑定前，须通过 `runArtworkPreflight` 自动化预检并核对以下各项：

| 检查项 (`id`) | 通过标准 (`pass`) | 需预处理 (`warn`) | 阻断重出 (`fail`) |
| --- | --- | --- | --- |
| `backdrop` 背景类型 | 纯透明背景（`transparent`） | 纯净绿/蓝幕或纯色纸底（先跑 `extractChromaKey`） | 非均匀复杂场景（`complex`） |
| `resolution` 画布分辨率 | 短边 ≥ 1536 px | 700–1535 px | 短边 `< 700 px` |
| `margins` 四周留白 | 四边最小留白 ≥ 10% | 5%–10%（建议补透明边） | `< 5%`（贴边或疑似裁切） |
| `symmetry` 左右对称度 | 默认 / `front-25d` ≥ 0.72；`three-quarter-sd` ≥ 0.38；`multi-view-turnaround` ≥ 0.35；`hybrid-pose-swap` ≥ 0.45 | 介于 `warnMin` 与 `passMin` 之间（轻度偏转） | 低于策略 `warnMin`（大透视遮挡风险） |
| `limb_separation` 肢体分离度 | 腋下与双腿留空清晰（A-Pose 达标） | 局部接近躯干，拆臂需加补画 | 双臂紧贴躯干粘连 |
| `grain` 手绘肌理检测 | 肌理均匀或平涂 | 粗蜡笔/粉笔肌理（局部补底后须 `matchGrainAndTone`） | — |
| `joint_boundary` 关节分界策略 | 腰髋服饰色界清晰，可自然分拆 | 下身色块连续（按一体化 `lower_body` 分支网格处理） | — |

### 绑定前 1:1 独立部件审计与姿态压力测试门禁

完成拆层后、进入骨骼绑定与发布前，必须依次通过以下两项审图门禁：

1. **1:1 独立可动结构审计（`auditStandaloneJointParts` → `joints-audit.png`）**：剥离层叠遮挡后逐件检查 `sleeve`、`arm`、`torso`、`lower_body`、`leg`、`tail`、`head_base`、`backpack`、`ribbon`、`neckerchief`，确认无零颗粒平涂几何假补丁（`flatPatchRatio`）、无 `>= 32px` 未羽化刀切直边（`razorEdgePx`）且无外轮廓锐利内凹缺角（`openNotchDepthPx`）。
2. **4 面板姿态压力测试（`renderPoseStressRsi` → `pose-stress.png`）**：
   - **头部歪转 `+20°`**：验证颈部/衣领补底与耳朵接缝无透明撕裂与露底。
   - **双臂高举与袖口差动压测**：验证高举（`+105°`/袖 `+35°`）与水平/下摆差动摆臂（袖滞后约 `35%`）时腋下/肩带遮挡与大臂上端全袖口宽圆顶覆盖充足，无袖口内部透明三角空洞，且腋下/袖口外轮廓无开放三角形缺角（琥珀色高亮预警）。
   - **下身迈步 / 下蹲压测**：验证分离双腿 `±22°` 或一体化 `lower_body` 挤压形变无髋部黑线与白缝。
   - **表情与道具切换**：验证替换闭眼/开心眼、闭嘴/好奇嘴与道具层时，`head_base` 无残留底眼/底嘴重影。

---

## 7. 游戏级 Spine 动作时长交付标准

为保证商用 2D 游戏预览节奏清晰、循环流畅且表情节拍可读，所有交付动作必须满足以下时长规范：

| 动作类型 | 推荐时长 | 最低底线 | 节奏与闭合要求 |
| --- | --- | --- | --- |
| **全局硬性底线** | `>= 1.50s` | **`1.50s`** | 严禁导出 `< 1.00s` 闪烁短片段 |
| `idle`（待机呼吸） | **`3.00s`** | `2.40s` | 2 个完整呼吸周期 + 1 次自然眨眼，首尾严格闭合 |
| `run`（奔跑循环） | **`1.60s`** | `1.50s` | 2 个完整无缝步态周期 × `0.80s`，`t=0 == t=duration` 零跳变 |
| `walk`（行走循环） | **`2.00s`** | `1.60s` | 2 个完整无缝步态周期 × `1.00s`，`t=0 == t=duration` 零跳变 |
| `jump_cheer`（跳起欢呼） | **`2.00s`** | `1.80s` | 蓄力下蹲 -> 起跳升空 -> 滞空停留 -> 落地缓冲 -> 开心回弹收势 |
| `curious` / 叙事表情动作 | **`3.20s`** | `2.60s` | 预留充足的情绪停顿阅读节拍（歪头观察 -> 探身好奇 -> 灵感回正） |

---

## 8. 行业四大建模策略与视角边界（Rig Strategies）

`live2d-agent` 在建项与预检阶段支持以下 4 种显式建模策略（与 `src/rig-strategy/catalog.ts` 一一对应），避免用单张平面原画强行制作跨视角动作造成穿帮：

| 策略 ID | 名称 | 推荐输入 | 对称预检阈值 (`passMin` / `warnMin`) | 视角边界与适用动作 |
| --- | --- | --- | --- | --- |
| `front-25d` | 正面 2.5D · 立绘/互动 | 1 张对称正面 A-Pose | `0.72 / 0.55` | 仅限正面 ±25° 视差互动（待机/眨眼/说话/好奇/挥手）；**预警并禁止**硬做 `run/walk/sprint/奔跑/行走/转身` |
| `three-quarter-sd` | 3/4 微侧通用 · Q 版首选 | 1 张 3/4 微侧（30°~45°）A-Pose（FlipX 可复用） | `0.38 / 0.25` | 支持 `idle/walk/run/jump/attack/curious`；必须严格分离远近侧 `drawOrder` 与双脚 IK 锁地 |
| `multi-view-turnaround` | 多朝向分片 · 正+3/4 侧 | 2+ 张多朝向设定图 | `0.35 / 0.20` | 按 Skin/Slot 分组路由各朝向分片；**严禁**将正面与侧面像素混入同一可形变 Mesh |
| `hybrid-pose-swap` | 骨骼+局部换件 · A-Pose+姿态图 | 1 张 A-Pose + 1 张姿态参考图/视频 | `0.45 / 0.28` | 旋转超 `±45°` 或发生透视翻转时走 `variant`/`prop` 插槽换件，严禁暴力硬转 |
