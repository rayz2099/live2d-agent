---
name: sekilive-spine
description: SekiLive Spine 4.2 骨骼动画工作流。完成 PSD 导入、Auto-Rig 脚底接地、权重与 IK、8 相位 0 穿地/0 警告审计，导出 Spine 4.2 运行包与动作视频。
---

# SekiLive Spine 4.2 骨骼动画工作流

前置条件：已通过 `sekilive` 就绪且工程位于 `spine-editor` 引擎，SekiLive GUI 已打开该工程标签页（保持编辑写租约在线）。全部子工具经 `project_call` 调用。

## 1. PSD 导入与同步

1. 调 `editor_get_context` 读取工程骨骼、插槽与动画概况。
2. 调 `editor_sync_psd({ includeHidden: true, bindNewLayers: false })`，按稳定 `lyid` 幂等导入/更新编辑态 PSD 图层贴图与扩边 UV，不破坏既有骨骼、权重与动画。

## 2. Auto-Rig 与脚底接地

调用 `editor_auto_rig` 一键建立人体/Q版标准骨骼层级、插槽绑定与双腿/双臂 IK（并默认把 setup 脚底对齐到地面 `y = 0`）：

```json
{
  "legIk": true,
  "armIk": true,
  "faceBones": true,
  "alignGround": true,
  "groundY": 0
}
```

若部位命名不规范导致识别偏差，可显式传 `choices` 数组（`slot`/`part`/`side`）；完成后调 `editor_inspect` 复核骨骼层级与地面基准。

## 3. 权重、网格与 IK 约束精修

- 使用 `editor_bone_ops`、`editor_slot_ops` 调整层级、父子关系与渲染顺序（Draw Order）。
- 使用 `editor_mesh_ops` 建立柔和变形网格（裙摆、长发、手臂弯折、躯干呼吸）并微调顶点权重，避免关节塌陷或扩边裁切。
- 使用 `editor_constraint_ops` 细调双脚/双臂 IK、Transform、Path 或物理约束。
- 修改后调 `editor_validate` 排查缺失绑定、无效引用或约束环路。

## 4. 动画制作与 8 相位审计（0 穿地 / 0 警告）

1. 使用 `editor_animation_ops` 编写待机/行走/技能等动作关键帧（合理运用 Bezier 缓动、重心起伏、摆臂错相与次级摆动）。
2. 运行 8 相位锁定相机分镜审计：
   ```json
   {
     "animation": "<动画 ID 或名称>",
     "phaseCount": 8,
     "showGround": true,
     "showBones": false
   }
   ```
   调用 `editor_render_motion_sheet`。
3. **硬性验收门禁**：对照红色虚线 `GND` 接地参考线与返回的量化指标，必须同时满足：
   - **0 穿地**：支撑脚底不低于地面基准线，无滑步/浮空硬伤。
   - **0 警告**：闭环误差、步幅、摆臂、错相与 Bezier 曲线统计零异常告警。
   - 未达标时针对问题相位修关键帧/IK/权重并重跑审计，直到 0 穿地 / 0 警告。

## 5. Spine 4.2 运行包与动作视频交付

1. **Spine 4.2 运行包**：调用 `editor_export_spine42({ trim: true, pma: true, strict: true })`，产出经 `spine-core-42` 二次解析校验的交付 ZIP（含 `.json` + `.atlas` + PMA 预乘 PNG 图集）。严格模式遇到 4.2 降级告警会阻断导出，须修正后再导出。
2. **动作视频交付**：通过 SekiLive 编辑器导出的 WebM Alpha / MP4（或 MOV）交付动作预览视频；如需轻量 GIF，使用本地 `ffmpeg` 从导出的视频转换。
