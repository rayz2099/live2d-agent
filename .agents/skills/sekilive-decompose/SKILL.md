---
name: sekilive-decompose
description: SekiLive 商业级拆图工作流（30–40 层）。支持内置 `/v1beta/interactions` 自动识别生图拆层与外部 Agent 自产 PNG 逐层写入编辑态 PSD，包含遮挡补全、L2D/RSI 审计自愈与 `decompose_publish` 发布。
---

# SekiLive 商业级拆图工作流

前置条件：已完成 `sekilive` 健康探测、桌面端拉起与 `project_create`（获得 `project_id`）。全部子工具通过 `project_call` 调用；如需工艺细则，可先 `skill_read("live2d-commercial-craft")`。

## 1. 商业级 30–40 层拆层标准

按**运动自由度与遮挡层级**拆分（避免把主体留成单块，也不要硬切本应连体呼吸的躯干/裙面或紧锁握持道具）：

| 分组 | 必拆核心层 | 典型层数 | 关键规范 |
| --- | --- | ---: | --- |
| 头部与脸 | 脸底、红晕、颈部/颈影、左右耳、鼻/高光 | 5–8 | 颈部独立并向领下出血 ≥ 短边 3% |
| 眼部 | 上/下睫毛、眼白、虹膜、瞳孔、主/副高光、双眼皮、左右眉 | 10–16 | 瞳孔与高光裁切到眼白；避免封闭针孔 |
| 口部 | 上/下唇、口腔内底、上/下牙、舌头 | 4–8 | 留出张合与嘴角形变空间 |
| 头发 | 前刘海主/细束、鬓发、呆毛/侧卷、后发主/尾束、高光/发影 | 8–20 | 前后发彻底分离；发间空气缝保持 `Alpha = 0`；发根固定、发梢自由；后发覆盖脸核 + 外扩 ≥ 2% |
| 躯干与服饰 | 上衣/胸廓、领结、袖/臂/手、外套/披肩、裙表/褶/内衬、飘带 | 8–16 | 前景飘带压发/斜跨长道具必须独立，补全被遮底面（肩袖 ≥ 3%、翼根 ≥ 4.5%） |
| 饰品与特效 | 发卡、皇冠、宝石、挂件、光效粒子 | 2–8 | 刚性饰品独立，不与软发合并 |

## 2. 两条拆层路径（二选一或组合）

### 路径 A：内置 `/v1beta/interactions` 自动识别生图拆层

1. 探测算力：`decompose_accelerators_health`（确认 `gemini-interactions` 原生多图 RGBA 后端可用）。
2. 执行分级 DAG 拆层：
   ```json
   {
     "tier": "commercial",
     "backend": "auto"
   }
   ```
   调用 `decompose_auto_pipeline`（`async: true` 后用 `job_wait` 取回结果）。`backend: "auto"` 自动识别已配置的 `/v1beta/interactions` 接口直出原生透明 RGBA，内置非 PNG / 假棋盘格 / 全不透明前景门禁与 C 层确定性自愈。
3. 盘点高遮挡缺口后，用 `decompose_batch_inpaint_layers`（1–6 个不重复 `target_lyid`）一次并发补齐底面并原子提交 1 条修订；确定性像素清理与目录归组集中在 `decompose_run_script`（`lang: "ts" | "py"`）内完成并 `ctx.commit(summary)`。

### 路径 B：外部 Agent 自产多层 PNG 逐层写入

若当前 Agent 自行生成或切分了多层透明 PNG，可直接通过 `psd_edit_doc` 逐层写入编辑态 PSD 并原子形成不可变修订：

- 新增图层：`{ "op": "add_layer", "name": "...", "file_path": "/abs/path/layer.png" }` 或使用 `"pixels_base64": "<base64 或 data URI>"`。
- 原位替换像素（保留既有 `lyid`、顺序与属性）：`{ "op": "replace_layer_pixels", "lyid": 12, "file_path": "/abs/path/fixed.png" }` 或 `"pixels_base64": "..."`。
- 同批次配合结构算子：`create_group`、`move_nodes`、`rename_node`、`set_layer_props`（透明度、混合模式、剪贴蒙版、隐藏状态）。
- 像素红线：严禁写入全透明空层、假棋盘格底纹或带异色抠图毛边的素材；保持与原画画布坐标对齐。

## 3. 审计、自愈与发布

1. **静态审计**：调用 `decompose_audit_l2d`，检查 256 网格双影重叠、脸后后发覆盖（青绿底 4 联图）及眼白/口腔封闭针孔。
2. **局部高清视检**：对异常 `lyid` 调 `decompose_inspect_layer`（`view: "rgba" | "alpha" | "overlap" | "composite_diff"`）。
3. **RSI 与姿态压测自愈**：
   - 调用 `decompose_verify_rsi` 与 `decompose_pose_stress_rsi`（检查颈/肩/髋透明撕裂缝 `tearSlitPixels` 与五官残影）。
   - 针对问题项使用 `decompose_smart_inpaint` 或 `decompose_run_script` 修复；若生图网关返回 `ETIMEDOUT` / `ECONNREFUSED` / 5xx，**立即停手并如实汇报**，严禁用大面积涂抹模糊硬糊缺口，也不要用 `psd_checkout` 回退掩盖失败。
4. **阶段停手检查**：若用户仅要求拆图/分层，完成以上验证并汇报图层清单、审计结果后**立即停手等待确认**。
5. **发布到建模引擎**：调用 `decompose_publish`（默认 `allow_single_layer: false`，防止误用单层原画覆盖多层历史），将 HEAD 物化为标准 8-bit RGBA PSD 并同步给 Live2D 或 Spine 工程。
