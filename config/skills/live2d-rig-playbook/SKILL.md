---
name: live2d-rig-playbook
description: 高效 Live2D 拆层与建模执行剧本：优先使用 Nano Banana (gemini-interactions) 分级 DAG 拆层（ming-image 默认禁用），守住双向阶段边界与四姿态滞后验收（只读手册）。
---

# Live2D 拆层与建模高效执行剧本（Playbook）

本剧本指导单张原画的高质量拆层与动画制作，避免把大量时间耗死在局部盲修，也避免未经确认跨阶段抢跑建模。

## 阶段边界（必读）

- 若画师仅要求拆层/分层/修图，或当前停在 `stageMode="decompose"` 且未明确授权全流程建模：**完成 Step 1–2 并通过 `decompose_verify_rsi` 后立即停手汇报图层清单与指标，严禁擅自调用 `l2d_auto_rig` / `l2d_sync_psd` / `l2d_motion_ops` / `l2d_render_video`**。
- **反向阶段边界（建模/动画期禁擅自改图）**：当画师要求建模/绑骨/制作或重做动画且 `psd-doc` 已有清晰多层结构（如 Nano Banana / `decompose_auto_pipeline` 或画师已整理分层）时，**默认现有图层即为认可底盘，直接进入建模与动画，严禁擅自像素修图或追逐静态 RMSE**（外围细发丝/飘羽差异可能抬高静态 RMSE，不构成阻断门禁）；发现空层或严重重影硬伤时先汇报并等待确认。即便明确要求修图，单轮连续像素精修循环上限 `<= 3` 轮。
- **旧图层大换血起步**：当旧工程残留大量废弃网格时，优先直接调用 `l2d_auto_rig(preset="full")`（自动备份检查点）或 `l2d_sync_psd({ createMeshesForNew: true, pruneMissing: true })` 清理旧网格，勿手工逐个隐藏。
- 下方时间预算仅在画师明确要求端到端全流程成片时适用。

## 时间与步数预算（仅全流程成片）

- **阶段 1 · 拆层与补底（<= 35% 步数）**：快速拿下高质量多层底盘。
- **阶段 2 · 骨架、形变与物理（~45% 步数）**：真正决定观感与灵动度的核心投入。
- **阶段 3 · 有机曲线、4 姿态验收与导出（~20% 步数）**：把塑料感打磨成呼吸感并验证闭环。

## 标准化 6 步流程

### Step 1：探测算力并启动分级 DAG 拆层
1. 调用 `decompose_accelerators_health` 确认 `imageProvider`（Nano Banana / `gemini-interactions`）可达与 `sandbox` 就绪状态。
2. 平面 PNG 二次元角色默认调用 **`decompose_auto_pipeline`**（`tier="standard"` 实战 18–28 层或 `"commercial"` 精修 40+ 层，`backend="auto"` 优先级 **`gemini-interactions`（Nano Banana 原生 RGBA）> `ming-image`（当前默认禁用）**），流水线默认自动执行 C 层确定性自愈（漂移审计、`|原画 - face_base|` 鼻口差分重抠、假描边壳抑制、保护底层的保守去重与残差无损打捞）。
3. 完成后调用 **`decompose_audit_l2d`** 核查双影重叠、后发覆盖与蒙版针孔，再进入 Step 2 细拆或停手等待画师确认。

### Step 2：二阶段并发补底、Code Mode 分组精修与动态出血预算
1. **先盘点再并发补底（`decompose_batch_inpaint_layers`）**：首轮 `P1–P4` 完成后先汇总全部高遮挡缺口（斜跨胸衣的长道具/武器、肩袖、右上臂、翼根、颈部与脸底），用 **`decompose_batch_inpaint_layers`**（1..6 个不重复 `target_lyid`，内置 Occluder-Lock 与乐观并发校验）**一次并发补齐并原子提交 1 条修订**，取代串行逐层修补。如遇生图网关 `ETIMEDOUT` / `ECONNREFUSED` / 5xx，**立即停止补底并如实向画师汇报网关状态**，严禁用离线延拓硬糊大面积色块，也严禁用 `psd_checkout` 回退旧修订掩盖 `decompose_pose_stress_rsi` 失败。
2. **Code Mode 批处理与商业目录分组（`decompose_run_script`）**：确定性像素操作（擦除、还原、遮罩重分配、去晕、克隆、接缝柔化、针孔自愈与自定义 CV 测量）及多束发丝/挂件切分与 **PSD 商业目录分组**（`ctx.createGroup` / `ctx.addLayer(..., { group })` / `ctx.moveLayers`；Python 同构 `create_group` / `add_layer(..., group=...)` / `move_layers`）统一在 **1 次 `decompose_run_script(lang="ts" | "py")`** 内批处理完成并附 `ctx.preview(...)` 验证图，显式 `ctx.commit(summary)` 提交 1 条修订；严禁多边形硬切重叠发束、刘海、脸底或眼部。同属整体呼吸形变的连体躯干/衣裙及紧锁耦合的握持手+道具保持一体，不硬切锯齿拼图。
3. 按画布短边预留**动态范围出血**（颈→领下 `>= 3%`、翼根→背后 `>= 4.5%`、肩袖→躯干 `>= 3%`、后发覆盖脸核+外扩 `>= 2%`、斜跨胸衣的长道具必须生成式剥离补清底图）；离线细缝延拓仅限 `<=48px / <=40000px`。
4. 必要时用 `decompose_inspect_layer` 在绿幕/棋盘视角复核前中后遮挡与羽尖轮廓，随后做终检。

### Step 3：一键构建正交多级骨架
调用 **`l2d_auto_rig(preset="full")`** 一次建立：
- `BodyZ(Rot) -> BodyXY(Warp) -> ChestBreath / ArmL / ArmR / WingL(+Tip) / WingR(+Tip) / Skirt / Ribbon / HeadZ(Rot) -> HeadXY(Warp) -> Facial_XY / HairFront / HairSide / HairBack / EarL / EarR`
- 中文 `ParameterGroups` 与基础关键形、物理预设。

### Step 4：按材质精雕形变与物理
- **羽翼**：用肩根旋转 + 翼腕/羽尖子级 `Warp` 做出先后滞后，平时保持自然抬翼中心，小角度轻展（相对摆幅约 15%–25%），不把长羽纵向压扁。
- **头发与飘带**：发根固定、发梢自由；分组错相施加 `apply_wave_field` / `apply_sway` / `bend_spine`，避开把交叉遮挡点锁成发根。
- **呼吸与弹性**：给胸廓、兽耳、脸颊和挂坠补上 Y 向呼吸起伏与 `elastic_bounce` / `ear_bounce` 回弹。
- **五官**：完善眨眼弧度、瞳孔 XY 与口型基础动作。

### Step 5：编写有机变速循环曲线
- 拒绝全片匀速正弦波！用多拍错落轻重与不同相位滞后（羽尖晚于翼根、发梢晚于发根、右翼与左翼微错峰）。
- 若用户附带参考视频，先调 `video_measure_motion` 提取反转点与滞后，再喂给 `l2d_motion_ops(generate_organic_curve)`。
- 摄像机保持克制（主角本身必须生动），不要靠大幅拉镜凑动感。

### Step 6：4 姿态 + 闭环速度验收与导出
1. 检查 **上扬、下压途中、最低点、回程途中** 4 姿态，重点确认同高度去程/回程有滞后差异、没有漏底或异色描边。
2. 调用 `l2d_render_pose_grid` 核对极值多姿态无翻转穿帮（`flippedTriangles=0`）。
3. 调用 `l2d_curve_ops(check_loop)` / `l2d_analyze_motion` 验证 `末帧 → 首帧` 位置与速度连续无急刹。
4. 按需求导出视频（`webm` 透明预览 / `mov` AE 透明母版 / `mp4` 分享）及 `l2d_export_cubism53`（如实汇报所有 `losses`）。
