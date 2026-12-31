---
name: sekilive-live2d
description: SekiLive Live2D Cubism 5.3 建模工作流。对齐商业拆层与绑定剧本，在同一 Session 完成网格、正交变形器、物理摆动、9 宫格质检（≥ 80 分），导出 `.cmo3`/`.can3`/`.moc3` 与 WebM Alpha / MP4 / GIF 视频。
---

# SekiLive Live2D Cubism 5.3 建模工作流

标准对齐工作台内置 `live2d-commercial-craft` 与 `live2d-rig-playbook`（需要细则时调 `skill_read` 读取）。前置条件：已通过 `sekilive` 就绪且工程位于 `live2d-editor` 引擎，SekiLive GUI 已打开该工程标签页（保持编辑写租约在线）。

## 反向阶段边界

当 `psd-doc` 已具备清晰多层结构时，默认其为已认可底盘，**直接进入同步与建模**，严禁擅自重跑拆层或修改像素追逐静态 RMSE；若发现空层或严重重影硬伤，先汇报用户确认。

## 1. 同步 PSD 与建基础骨架

1. 调 `l2d_get_context` 获取当前图层、变形器与参数概况。
2. 同步图层：`l2d_sync_psd({ createMeshesForNew: true, pruneMissing: true })`（废弃旧工程重做时优先清理旧残留网格）。
3. 一键搭建正交父子骨架与基础参数组：`l2d_auto_rig({ preset: "full", createPhysics: true, createBlinkLip: true })`（替换非空工程前自动保存检查点）。
   标准层级：
   `BodyZ(Rot) -> BodyXY(Warp) -> ChestBreath / ArmL / ArmR / WingL(+Tip) / WingR(+Tip) / Skirt / Ribbon / HeadZ(Rot) -> HeadXY(Warp) -> Facial_XY / HairFront / HairSide / HairBack / EarL / EarR`

## 2. 同 Session 精细网格、变形器与物理

在同一 `project_id` 会话内闭环完成以下操作：

- **网格与权重**：`l2d_mesh_ops`、`l2d_weight_ops`、`l2d_sculpt_ops`、`l2d_path_ops`（精细发束与羽翼沿骨架方向加细边；眨眼时虹膜/瞳孔被眼白正确裁切）。
- **正交变形器**：`l2d_deformer_ops`、`l2d_parameter_ops`（头控 `ParamAngleX/Y/Z` 做鼻/口/眼深度视差与前后发反向错位；口型用 `ParamMouthOpenY × ParamMouthForm` 2D 网格）。
- **材质力学与物理**（`l2d_physics_ops`）：
  - **刚性**（发卡、皇冠、宝石、武器）：仅挂父级跟随，不加软扭曲。
  - **半刚性**（羽翼、披肩、折扇）：翼根旋转 + 翼腕/羽尖子级滞后变形，相对摆幅 **15%–25%**。
  - **弹性**（脸颊、胸廓呼吸、兽耳、坠饰）：补 Y 向呼吸起伏与回弹。
  - **流体**（刘海、长发、飘带、裙纱）：发根固定、发梢自由、分组错相；**切勿把交叉遮挡点误锁成发根**。
- **有机循环曲线**（`l2d_motion_ops`、`l2d_curve_ops`）：避免全片匀速正弦波，加入多拍轻重错落与相位滞后；用 `l2d_analyze_motion` 与 `l2d_curve_ops` 核验 `末帧 → 首帧` 位置和速度连续无急刹。

## 3. 9 宫格质检门禁（≥ 80 分）

1. 调 `l2d_render_pose_grid`（默认 `ParamAngleX × ParamAngleY` 3×3 九宫格：四角 + 四向 + 中心，可按需开启 `includePhysics: true` / `includeBreath: true` / `includeBlink: true`）。
2. 必要时用 `l2d_render_region` 渲染眼/口/翼根特写、分镜接触表（`storyboard: true`）或对比检查点（`compareCheckpoint: "latest"`）。
3. 重点核查并按满分 100 分自评（**达标线 ≥ 80 分**）：
   - 拓扑零穿帮：`flippedTriangles = 0`、无网格撕裂与越界。
   - 遮挡完整性：4 动态姿态（上扬、下压途中、最低点、回程途中）无漏底、无异色毛边且去程/回程有滞后差异。
   - 灵动度与循环：呼吸/物理错相自然，闭环无顿挫。
   - 低于 80 分必须针对扣分项迭代精修并复检，通过后调 `l2d_undo_redo({ action: "checkpoint" })` 存检查点。

## 4. 交付导出（Cubism 5.3 + 三格式视频）

1. （可选）图集无损重排：`l2d_optimize_atlases({ allowRotate: true })`。
2. **Cubism 5.3 工程与运行包**：调 `l2d_export_cubism53({ runtime: "Cubism53" })`，产出包含 `.cmo3`、`.can3`、`.moc3` 与 `.model3.json` 的 ZIP，并如实汇报全部 `losses` 提示。
3. **三格式动作视频**：
   - **`WebM Alpha`（默认透明预览）**：`l2d_render_video({ format: "webm", background: "transparent", async: true })`，再用 `action: "status"` 轮询取回成品。
   - **`MP4`（通用分享预览）**：`l2d_render_video({ format: "mp4", background: "dark", async: true })`。
   - **`GIF`（轻量动图预览）**：从导出的 `webm`/`mp4` 使用本地 `ffmpeg` 调色板转换（如 `palettegen` + `paletteuse`）；如需 AE/PR 后期透明母版，也可直接调 `l2d_render_video({ format: "mov", background: "transparent", async: true })`。
