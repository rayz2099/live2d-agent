# `shino369/live2d-from-image` 补全（Inpainting / Occlusion & Layer Completion）机制深度源码调研

> 调研日期：2026-12-16  
> 目标仓库：<https://github.com/shino369/live2d-from-image>  
> 调研基线 `HEAD`：`151370d86e8ae969c827e16e540b6d611adbcd30`  
> 调研目标：基于仓库一手源码，完整拆解其“补全（遮挡补画 / 缺失部件修复 / 图层补全）”在流水线中的位置、触发条件、遮挡掩码生成、补全后端与 API、后处理回贴策略以及已知局限性，提炼对 `live2d-agent` 可复用的工程模式与避坑点。

---

## 1. 核心结论（Executive Summary）

1. **核心范式：“外部生成补画 + 本地原像素回贴”混合管线（仓库自身不托管本地扩散/Inpaint 权重推理）**：
   - `live2d-from-image` 本身**不包含** LaMa、SD Inpaint 或 ControlNet 等本地图像修补模型的推理代码；所有像素级“遮挡补画（hidden-area completion）”均外包给两类外部生成后端：
     1. **本地分解路径（See-through）**：通过子进程调用外部开源项目 `shitagaki-lab/see-through`（`inference/scripts/inference_psd.py`），在 1280×1280 方形空间一次性输出含隐含遮挡补全的 23 层 PSD（[`studio.py#L239-L250`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L239-L250)）。
     2. **云端生成路径（Nano Banana 3 / NB3）**：调用 Google `gemini-nano-banana-3` Interactions API（支持直连 Gemini API 或经 `--adapter` 走 Vertex AI），按 `split`（1 次最多 6 层带隐含根部补全）与 `repair`（显式白色掩码局部修复）两阶段生成全画布透明 PNG（[`studio.py#L379-L500`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L379-L500)）。
   - 此外包含两类**非深度学习的确定性补全/找回机制**：① 针对 See-through 易漏掉的顶部帽饰与底部鞋履，基于原图 Alpha 残差做几何区域扣回（[`build_single_image_layout`#L482-L545](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L482-L545)）；② 针对闭合单线嘴型，用 4× 超采样解析几何绘制张嘴三件套（[`fit_mouth`#L186-L225](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L186-L225)）。

2. **对“补全图只用被遮挡部分、可见区域严格还原原画”的工程化落地最为成熟**：
   - 生成模型普遍存在线稿变糊（See-through 1280px 扩散降采样）或色彩/轮廓漂移（NB3 典型 6–9/255 RGB 漂移）问题。该仓库的核心工程护城河在于**像素级逆向回贴管线**：
     - **先线性调色（NB3 路径）**：用可见区（`>= 2000` 像素）最小二乘拟合通道级 `gain ∈ [0.8, 1.25]` 与 `offset` 并作用于**整张图层**，消除可见原画与隐藏补画之间的色差断层（[`_colour_match`#L742-L761](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L742-L761)）。
     - **再按遮挡掩码边界羽化回贴**：按绘制顺序从前向后累积上层不透明遮挡掩码 `occ`，经形态学膨胀（防接缝渗入）后，仅在**未遮挡区域**回贴原画原生像素，在**遮挡边缘**用高斯羽化过渡到生成像素；且 NB3 路径额外启用 `feather_occluders_only=True`，确保图层**自身外轮廓（silhouette）不与生成像素混合**，100% 保持原画锐利外轮廓（[`reproject_visible_pixels`#L142-L186](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L142-L186)）。
     - **显式 `repair` 掩码硬隔离**：NB3 局部补全要求输入全不透明灰度图（白=补全，黑=保留），并在返回后用 `Image.composite(fill, image, mask)` 硬合成，同时校验掩码内必须存在非零 Alpha（防止模型返空图抹除原线条）（[`nb3`#L455-L495](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L455-L495)）。

3. **对 `live2d-agent` 的核心借鉴**：
   - `live2d-agent` 正在构建面向画师的“PSD / 原图 + 意图 → 实时预览 + 原生 Live2D 导出”管线。`shino369/live2d-from-image` 中的 **ECC 仿射精配准门控、可见区最小二乘色彩对齐、`feather_occluders_only` 原像素回贴、`check=false` / `layout=false` 闭嘴-张嘴遮挡语义解耦**，均可直接作为 `live2d-agent` 补画后处理的标准算法模块参考；而其 **手工编写灰白 Mask、全局线性调色对局部阴影/高光失效、以及不支持 PSD 原生图层混合模式** 的短板，则是 `live2d-agent` 需要重点改进的方向。

---

## 2. 总体数据流与源码调用链

整个仓库将“补全与图层重建”分布在两条主 CLI 路径（`studio.py` 与 `live2d_pipeline.py`）和三条业务分支（See-through 单图/双通道、NB3 分割与局部修复、程序化闭嘴生成）中，最终统一汇入 `psd2live-layout` v1 格式的 `layout.json` 交给 PSD2Live Headless MCP 绑定导出。

```mermaid
flowchart TD
    In["输入：原画 RGBA / 多Look参考图 / 已有PSD / 部件计划"] --> Route{"选择预处理/补全路径"}

    Route -->|"Case 2B: 本地See-through"| ST["子进程 inference_psd.py<br/>1280x1280 23层语义分解+隐含补全"]
    ST --> Rec["live2d_pipeline.build_single_image_layout<br/>unpad映射回原生分辨率"]
    Rec --> ReprojA["reproject_visible_pixels<br/>(feather_occluders_only=False)"]
    Rec --> AlphaRes["Alpha残差找回<br/>top/bottom 22% 扣回 hat/shoes"]
    ReprojA --> Layout["layout.json + parts/*.png"]
    AlphaRes --> Layout

    Route -->|"Case 3 / Studio: NB3 生成与修复"| Split{"缺省file字段?"}
    Split -->|"是 (<=6层)"| API1["gemini() / adapter.py<br/>mode=split (2K透明PNG)"]
    Split -->|"否 (本地回放/已有层)"| Stage["直接加载 split_<id>.png"]
    API1 --> HasRep{"存在 repair 配置?"}
    Stage --> HasRep
    HasRep -->|"是且无 repair.file"| API2["gemini() / adapter.py<br/>mode=repair (图+白黑Mask+参考图)"]
    HasRep -->|"是且有 repair.file"| Comp["校验Mask内非空Alpha<br/>Image.composite(fill, image, mask)"]
    API2 --> Comp
    HasRep -->|"否"| NB3Imp["nb3_parts.import_parts"]
    Comp --> NB3Imp
    NB3Imp --> Reg["register_parts<br/>拉伸 + ECC仿射精配准/组中位数"]
    Reg --> Occ["从前向后累积 occluder_mask<br/>(alpha > 25)"]
    Occ --> Col["fit_colour 全局线性调色<br/>(gain in 0.8~1.25)"]
    Col --> ReprojB["reproject_visible_pixels<br/>(feather_occluders_only=True)"]
    ReprojB --> Layout

    Route -->|"Plan含 closed_stroke"| Mouth["studio.fit_mouth<br/>4x超采样程序化生成张嘴三层"]
    Mouth --> Layout

    Layout --> P2L["live2d_pipeline.run_p2l_pipeline<br/>PSD2Live MCP 绑定 & 多目标导出"]
```

---

## 3. 五大技术维度源码深度剖析

### 3.1 流水线位置与触发条件（Pipeline Placement & Trigger Conditions）

补全发生在 **图层进入 `layout.json` 之前、PSD2Live MCP 自动绑定（`run_p2l_pipeline`）之前的预处理与素材准备阶段**，各分支的入口与触发条件如下表：

| 补全/找回机制 | 所在函数与文件 | 触发条件 | 跳过条件 / 适用对象 |
| :--- | :--- | :--- | :--- |
| **See-through 隐含遮挡补全** | [`studio.py: build()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L228-L251) | 输入非 `.json` 且未传入 `--psd` 时，触发 `inference_psd.py --save_to_psd` | 传入 `.json`（`parts.json` 已注册图层）或传入 `--psd` 复用缓存时跳过本地推理 |
| **See-through 原像素回贴 + Alpha 残差部件找回** | [`live2d_pipeline.py: build_single_image_layout()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L391-L555) | CLI 执行 `l2d recover-single` 或 `studio build` 单图路径 | 传 `--no-reproject` 时关闭可见区原像素回贴（`L2143`, `L2206`）；残差找回仅在顶部/底部 22% 区域存在超阈值未覆盖像素时生成 `hat_recovered` / `shoes_recovered`（`L509-L545`） |
| **NB3 生成式拆层隐含补全 (`mode="split"`)** | [`studio.py: nb3()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L437-L477) | `nb3` 任务的 `layers` 中存在缺少 `"file"` 字段的条目（`pending` 非空，且 `len(pending) <= 6`） | 所有图层均已显式提供 `"file"` 时跳过 `split` 请求 |
| **NB3 局部掩码补全 (`mode="repair"`)** | [`studio.py: nb3()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L455-L495) | 图层配置含 `"repair": {"mask": ..., "description": ...}`；若 `repair` 中缺少 `"file"` 且传入 `--gemini` 或 `--adapter`，则发请求生成 | 若 `repair` 中已提供 `"file"`（本地回放模式），直接读取该文件与原图合成，不触发外部生成（`L485-L494`）；若两者均缺且无 `--gemini`/`--adapter`，写出请求 JSON 后报错退出（`L470`） |
| **NB3 颜色对齐与原像素回贴** | [`nb3_parts.py: import_parts()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L863-L906) | CLI 执行 `l2d nb3-import`，默认对所有 `check=True` 且 `reproject=True` 的部件按 painter order（后向前）计算遮挡并执行颜色对齐+回贴 | `check: false`（原画不存在的部件如张嘴/闭眼）跳过遮挡统计、颜色匹配与回贴；`reproject: false`（如半透明腮红或多 Look 共享差分件）跳过颜色匹配与回贴；`--no-color-match` 跳过调色（`L742-L748`, `L894-L895`） |
| **闭嘴转张嘴程序化补全** | [`studio.py: fit_mouth()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L186-L225) | `studio build` 的 `--plan` JSON 中包含 `"closed_stroke"` 字段（且未同时配置 `"mouth"`） | 配置了手绘/生成式 `"mouth"` 映射或未配置 `"closed_stroke"` 时不运行（`L255-L257`） |

**逐部件执行顺序约束**：
1. 在 `nb3` 任务中，先校验所有静态输入与掩码（`L440-L462`，确保任意依赖错误不会浪费前面付费 API 调用，见测试 [`test_bad_repair_prevents_first_paid_split`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/__tests__/test_studio.py#L321-L333)），再合并发一次 `split` 请求，最后按 `layers` 顺序逐层执行 `repair` 并合成。
2. 在 NB3 人工/提示词工作流（[`references/nb3-parts.md#L46-L48`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/nb3-parts.md#L46-L48)）中，规范的拆分顺序是：**无发素体（Base body）→ 脸底（Face base）→ 后发顶盖/后发/侧发/前发 → 耳尾 → 眉/腮红/鼻 → 眼部四件套 → 嘴部 → 服装前后片/手臂/鞋袜配饰**。
3. 在两通道混合模式（Case 1B v2，[`SKILL.md#L107-L108`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/SKILL.md#L107-L108) 与 [`references/rig-patterns.md#L9-L11`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/rig-patterns.md#L9-L11)）中，先对**去臂身体**跑一次 See-through 获取后发/躯干补全，再对**紧裁头部**在 1280px 跑第二次 See-through，避免 1280px 整身分辨率浪费导致五官模糊。

---

### 3.2 遮挡与掩码生成（Occlusion / Mask Generation）

仓库没有自动推断动态运动时“应当向外延展多少出血区”的推理算法，而是采用**两套互补的掩码机制**：**自动层次遮挡掩码**（用于像素回贴保护）与**人工/外部提供的静态修复掩码**（用于 NB3 局部补画）。

#### 1) 自动遮挡掩码计算（Painter Order 反向累积）

- **Case 2B（See-through 路径）**：在 [`build_single_image_layout()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L447-L463) 中，假定 `psd` 图层列表按从底到顶（painter order）排列。代码使用 `reversed(raw_layers)` **从最前景向最背景遍历**：
  - 初始 `occ = np.zeros((oh, ow), dtype=bool)`。
  - 对当前层调用 `reproject_visible_pixels()` 时传入当前累积的 `occ`。
  - 处理完当前层后，将其二值不透明区域并入遮挡掩码：`occ[y0:y1, x0:x1] |= out_arr[:, :, 3] > 120`（Alpha 阈值 **`120`**）。
- **Case 3（NB3 路径）**：在 [`_fill_occluders()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L721-L730) 中按每个 Look 独立统计：
  - 同样从 `reversed(placed)` 遍历，跳过不属于该 Look 或 `check == False` 的部件（例如闭嘴层设为 `layout: false, check: true` 仍计入遮挡，而张嘴层设为 `check: false` 不计入遮挡，确保脸底在嘴位置保留 NB3 皮肤而非被原画闭嘴像素覆盖，见 [`nb3-parts.md#L168-L172`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/nb3-parts.md#L168-L172)）。
  - 遮挡阈值更为严格：`covered[y0:y1, x0:x1] |= p.image[..., 3] > VISIBLE_ALPHA`（[`VISIBLE_ALPHA = 25`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L51)，即 `alpha > 0.1` 即视为遮挡）。
  - 每个部件仅保存其自身外接框 `p.box` 内的局部布尔遮挡图 `p.occluders[look]`，其可见像素掩码定义为 `(self.image[..., 3] > 25) & ~self.occluders[look]`（[`Placed.visible`#L617-L618](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L617-L618)）。

#### 2) 遮挡边缘膨胀与分辨率自适应缩放

在 [`reproject_visible_pixels()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L165-L174) 中，为了避免上层半透明抗锯齿边缘导致原画中的上层轮廓/阴影渗漏到下层（bleed-in）：
- 先对 `occ_patch` 执行形态学膨胀：`occ_dil = ndimage.binary_dilation(occ_patch, iterations=dilate_iters)`。
- **NB3 路径**：固定 `REPROJECT_DILATE = 3`、`REPROJECT_FEATHER = 1.5`（[`nb3_parts.py#L61-L62`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L61-L62)）。
- **See-through 路径**：由于 See-through 内部工作在 `res = 1280` 网格，若原图尺寸更大，固定像素容差会失效。因此通过 `to_native_len(3)`（[`L426-L427`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L426-L427)，[`L456-L457`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L456-L457)）按 `1 / scale` 放大：`dilate_iters = max(3, ceil(3 * native_per_grid))`，`feather_sigma = 1.5 * max(1.0, native_per_grid)`。

#### 3) 缺失部件 Alpha 残差检测掩码

在 [`build_single_image_layout()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L482-L515) 中：
- 合并所有 PSD 图层在原生画布上的最大 Alpha `cov`，令 `cov_bool = binary_dilation(cov > 80, iterations=to_native_len(2))`，将原图 `orig_bool = orig_arr[:, :, 3] > 20` 减去 `cov_bool` 得到残差掩码 `missing = orig_bool & (~cov_bool)`。
- 限定顶部 22%（`top_zone_ratio=0.22`）与底部 22%（`bottom_zone_ratio=0.22`）两个 ROI 区域，用 4-连通域（`ndimage.label`）过滤掉小于换算面积阈值（顶 `min_top_px=150`、底 `min_bottom_px=100` 乘以 `(1/scale)^2`）的边角毛刺，再对保留连通域膨胀 `to_native_len(3)` 并用 `& orig_bool` 截断回原画轮廓内。测试 [`test_build_single_image_layout_scales_thresholds_to_native_resolution`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/__tests__/test_live2d_pipeline.py#L634-L674) 专门验证了 1–2 grid-px 腐蚀在 4× 分辨率下不会被误判为丢失部件。

#### 4) NB3 `repair` 掩码规范（显式外部输入）

在 [`studio.py: nb3()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L458-L462) 与 [`references/studio.md#L44,#L86`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/studio.md#L44) 中：
- 仓库不自动生成 `repair` 掩码（仅在测试夹具 [`e2e/fixture.py#L43-L45`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/e2e/fixture.py#L43-L45) 中示范了矩形遮罩构造），要求外部传入与 `reference.png` 同尺寸的 PNG 灰度掩码，且 Alpha 通道必须全为 `255`（`(255, 255)`，`opaque grayscale mask`），白色（255）标记需要补全的遮挡/缺失区域并需稍微跨过切线进入接缝区，黑色（0）锁定保留原有可见线条。

#### 5) 部件裁剪框（ROI / Bounding Box Padding）

- `nb3_parts.py` 的 [`_crop_box()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L670-L680) 先清除 `alpha < 16`（`ALPHA_EMPTY = 16`）的残留弱透明噪点（注释 `L710-L711` 明确指出 NB3 会遗留 1–15 alpha 噪点把裁剪框撑到全画布），再按 `alpha > 0` 外扩 `CROP_PAD = 8` px 并钳位到画布边界。
- `rig_tools.py` 的 [`register()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/rig_tools.py#L45-L47) 对已配准 PNG 做 `1 px` 外扩裁剪。

---

### 3.3 补全后端、模型、API 与提示词策略（Completion Backend / Model / API）

#### 1) 云端生成式后端：Google Nano Banana 3 (`gemini-nano-banana-3`)

[`studio.py: gemini()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L379-L426) 与 [`examples/vertex-ai/adapter.py`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/examples/vertex-ai/adapter.py#L28-L120) 采用了几乎完全一致的请求协议：

| 配置项 | 具体源码取值 | 说明与约束 |
| :--- | :--- | :--- |
| **Endpoint** | Gemini: `https://generativelanguage.googleapis.com/v1beta/interactions`<br>Vertex AI: `https://aiplatform.googleapis.com/v1beta1/projects/{project}/locations/global/interactions` | Header 均带 `"Api-Revision": "2026-05-20"`，超时 `600s`；不使用传统 `generateContent`，而是 Interactions API |
| **Model ID** | `"gemini-nano-banana-3"` | 无 `temperature`、`seed`、`steps`、`CFG` 参数暴露；使用 `store: False` |
| **Thinking Config** | `"generation_config": {"thinking_level": "high"}` | 开启高深度思考以增强空间结构与层间一致性 |
| **Response Format** | `{"type": "image", "mime_type": "image/png", "image_size": "2K", "background": ..., "aspect_ratio": f"{x}:{y}"}` | `split` 模式 `background="auto"`；`repair` 模式强制 `background="transparent"`；分辨率固定请求 `"2K"` |
| **宽高比白名单** | `[(1,1),(2,3),(3,2),(3,4),(4,3),(4,5),(5,4),(9,16),(16,9)]` | 校验 `abs(x/y/ratio - 1) < 0.01`，不支持的宽高比直接报错，要求用户先行 padding |
| **输入多模态序列** | `split`: `[input_png, text_prompt]`<br>`repair`: `[isolated_part_png, white_mask_png, full_reference_png, text_prompt]` | `repair` 同时将**待补全孤立部件、黑白掩码、完整立绘参考图**三张全画布图作为上下文输入 |
| **Prompt 模板** | `split` 系统前缀：`Separate into full-canvas transparent PNGs in source coordinates. Complete hidden roots. Preserve visible linework. No labels or contact sheet. Return exactly N separate PNG images in order:...`<br>`repair` 系统前缀：`Images: isolated part, white repair mask, full reference. Return one aligned transparent PNG of the completed isolated part only. <patch.description>` | 强约束原坐标、透明背景、仅补全遮挡根部/内部、保留可见线稿、不返回拼图（contact sheet） |
| **重试与安全性** | **无自动重试，不跟随 HTTP 重定向** | 检查 `status == 200`；一旦非 200 或网络中断立即抛错，防止重复计费 |

同时，[`references/nb3-parts.md#L29-L87`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/nb3-parts.md#L29-L87) 与 [`references/nano-banana-workflow.md#L34-L49,#L156-L161`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/nano-banana-workflow.md#L34-L49) 总结了一套细粒度 Prompt 工程规范：
- 每个部位 Prompt **显式指名遮挡物**（如 *“complete where the body, arms, and front hair hide it”*、*“Restore the hair hidden by the pin”*），让模型明确知道“应该往哪里画”。
- **眼白与虹膜防污染约束**：显式禁止绘制瞳孔/暗中心与上下眼睑（*“Do not draw irises, pupils, lids, or lashes”* / *“Do not add pupils or any dark centre”*），否则 NB3 会把睫毛或瞳孔画进虹膜/眼白，导致眨眼穿帮。
- **局部修补结束条件**：要求明确给出解剖终点（如 *“Continue the root behind the ear to the marked hairline with a rounded end, matching the surrounding gradient and stroke width”*、*“Extend this neck straight up under the chin to y=46% of canvas height”*）。

#### 2) 本地生成式后端：See-through (`shitagaki-lab/see-through`)

由 [`SKILL.md#L21-L26`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/SKILL.md#L21-L26)、[`references/psd2live-mcp.md#L5-L21`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/psd2live-mcp.md#L5-L21) 与 [`studio.py#L241-L249`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L241-L249) 确认：
- 依赖 HuggingFace 权重：`layerdifforg/seethroughv0.0.2_layerdiff3d`（3D 感知多层扩散分解与补全）、`24yearsold/seethroughv0.0.1_marigold`（伪深度估计）、`24yearsold/l2d_sam_iter2`（二次元身体语义分割）。
- `studio.py` 通过 `runpy.run_path('inference/scripts/inference_psd.py')` 调用外部仓库（`bf16` 下需约 12–16 GB CUDA VRAM，固定输出居中 padding 的 1280×1280 PSD，最多 23 个预设语义层，映射表见 [`DEFAULT_SEETHROUGH_TAG_MAP`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L54-L79)）。

#### 3) 确定性程序化补全：`fit_mouth()`（闭合嘴型 → 张嘴 4× 贴图）

当原图只有一条闭合嘴线（无张嘴素材、也不愿走云端生成）时，[`studio.py: fit_mouth()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L186-L225) 采用纯 NumPy/PIL 解析数学生成：
- 保留原闭合嘴图作为 `["mouth", "closed"]`。
- 以原嘴矩形宽度的 `0.65` 倍（可配）作为高度，按 **`4×` 超采样**（`(width*4, height*4)`）建立归一化网格 `t`，用抛物线曲线 `top = h4*(0.22 - 0.08*t2)` 与 `bottom = h4*(0.22 + 0.67*sqrt(t2))` 在两端共享交点（避免 `ParamMouthOpenY` 张开时嘴角撕裂）。
- 依次生成带椭圆舌头填充的口腔 `open`（默认 `#bf4756` / `#ff9494`）、下唇线 `lowerline` 和上唇线 `upperline`（默认线色 `#802e33`，线宽比例 `width * 0.125`），`rect` 仍保持 1× 画布逻辑尺寸，实现纹理 4 texels/px 抗锯齿。

---

### 3.4 后处理、配准与合成（Post-Processing & Compositing）

这是本仓库工程质量最高的部分，围绕 **“消除几何偏移、消除色彩断层、保留原画锐利像素”** 设计了 5 道流水线工序：

1. **几何配准与防畸变门控（`nb3_parts.py`）**：
   - 针对 NB3 返回画布尺寸偏移（如 1530×2720 输入返回 1504×2695）与局部偏移：[`register_parts()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L534-L594) 先拉伸对齐，再在双方不透明区（`alpha > 229` 且像素数 `>= 1000`）的外接框（外扩 2% 画布宽/高）上执行 OpenCV [`ecc_refine()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L488-L519)（`MOTION_AFFINE`）。
   - [`refine_rejection()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L471-L485) 严格限制：缩放 `±3%`、旋转 `< 1°`、剪切 `< 1°`、位移 `< 2%`、且匹配像素比（`mean(|RGB|) < 16/255`）净提升 `>= +0.5%`。失败则回退到同尺寸组中位数仿射变换（若中位数更差则退回纯拉伸）。
   - 经由 [`warp_rgba()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L424-L443) **预乘 Alpha 后再执行 `INTER_CUBIC` 仿射重采样**（缩小时先用 `INTER_AREA`），最后反除 Alpha，彻底杜绝透明像素黑边/白边污染（defringe）。
2. **`repair` 局部补全的 Mask 硬合成（`studio.py`）**：
   - [`nb3()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/studio.py#L490-L495) 在合并 `fill` 与原图层 `image` 时，先校验 `fill` 在白色掩码内必须有可见像素（`ImageChops.multiply(fill.getchannel("A"), mask).getbbox()`），随后执行 `Image.composite(fill, image, mask)`——仅替换白色掩码区域，黑色区域保持像素比特级不变。
3. **跨遮挡可见区-隐藏区全局色彩对齐（`nb3_parts.py`）**：
   - [`fit_colour()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L649-L660) 与 [`_colour_match()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L742-L761) 利用可见且双方不透明像素（`alpha > 229`，样本数 `>= 2000`）按 RGB 三通道独立求最小二乘线性映射 `source ≈ gain * part + offset`（`gain` 钳位在 `[0.8, 1.25]`，方差过平 `<= 1e-6` 时只做偏移平移），然后将该映射应用到**整个部件（含被遮挡的补画区域）**。这样被遮挡的皮肤/发色能平滑匹配即将回贴上去的原画颜色。
4. **原像素回贴与单侧羽化（`live2d_pipeline.py` & `nb3_parts.py`）**：
   - 在 [`reproject_visible_pixels()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L142-L186) 中：
     - 通用路径（See-through）：`w = gaussian_filter((st_alpha & orig_alpha & ~occ_dil).astype(float32), sigma)`；
     - NB3 路径（`_reproject()` [`L764-L776`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L764-L776)）：设 `feather_occluders_only=True`，权重变为 `w = gaussian_filter((~occ_dil).astype(float32), sigma) * (st_alpha & orig_alpha)`，**仅向遮挡物方向羽化，部件外轮廓边缘保持 100% 原画像素无混合**。
     - Alpha 恢复：`outer_vis = (~occ_dil) & (orig_patch[..., 3] > 0) & st_alpha`，取 `np.maximum(out[:, :, 3], orig_patch[:, :, 3])` 避免生成图边缘半透明发虚。
     - 多 Look 部件按 `canvas` 主 Look 排在最后依次回贴，以主 Look 像素作为共享可见区的最终真值。
5. **合成校验与导出集成（`nb3_parts.py` & `live2d_pipeline.py`）**：
   - `nb3_parts.import_parts()` 使用预乘 Alpha 从后向前合成所有 `check=True` 图层（[`_composite()`#L788-L802](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L788-L802)），检查整体 `alpha_iou >= 0.98`、回贴前可见区匹配率 `>= 0.80`，并输出 `qa/look_<name>.png`（原图 | 合成图 | 4× 放大红通道差异热图）和 `qa/parts_sheet.png` 供人工核对隐藏补画质量（[`_qa_look()`#L834-L851](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L834-L851)）。
   - 最后写出标准 `psd2live-layout` v1 `layout.json` 与 `parts/<nn>_<id>.png`，由 `run_p2l_pipeline()` 调用 `project_import_layout` → `rig_generate` → `apply_post_rig` → 导出 `.moc3` / VTube Studio / WebGL / GIF。

---

### 3.5 已知局限性、失效模式与对 `live2d-agent` 的启示

#### 源码中暴露的局限性与失效模式

1. **生成式补全本身依赖人工质检，无自动语义缺陷检测**：
   - `README.md` `L53` 与 `references/nano-banana-workflow.md` `L53-L57` 直接指出了典型失效：即使整体轮廓 IoU 达到 **99.83%**，NB3 仍可能把同一撮卷发同时画进 `back_hair` 和 `front_hair`（重影），只有隐藏前景图层或拖动刘海才能发现；See-through 也存在双鼻子阴影漂移、领结误并入后发的问题（[`rig-patterns.md#L17-L20`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/references/rig-patterns.md#L17-L20)），`polish-playbook.md` §7 记录了切件后的多余色块（flaps）和 1px 硬边（rims），但**这些清理动作均未自动化进 `live2d_pipeline.py` 或 `nb3_parts.py` 中**。
2. **Alpha 残差找回的硬编码局限**：
   - [`build_single_image_layout()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/live2d_pipeline.py#L509-L545) 仅扫描顶部 22%（硬归类 `hat_recovered`）和底部 22%（硬归类 `shoes_recovered`），对中部丢失的手持道具、翅膀、长裙摆或侧边饰品无法找回；且 `fox.json` (`L7`) 实测显示 `hat_recovered` 有时会把兽耳也兜进来，仍需人工改 `tags`。
3. **Mask 与局部修复交互门槛高且为刚性边界**：
   - `studio.py: nb3()` 的 `repair` 要求用户**事先手动绘制**全不透明灰白掩码图，且最终采用纯二值/硬性 `Image.composite(fill, image, mask)` 合成，缺少泊松融合（Poisson blending）或自适应色彩过渡；一旦 Mask 边缘压到明暗交界线或发丝渐层上，容易产生色块接缝。
4. **全局线性调色的假设边界**：
   - [`fit_colour()`](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L649-L660) 假设生成图相对原图是全局统一线性的 `gain * p + offset`，但在实际立绘中，高光、阴影或局部渐变若在生成时发生非线性色偏（或可见像素 `< 2000` 被跳过），隐藏区仍可能与可见回贴区出现色差台阶。
5. **外接画布/分辨率与成本硬约束**：
   - NB3 `gemini()` / `adapter.py` 强制 9 种固定宽高比（容差 `< 1%`），非标准画布必须手动补白；返回固定 `"2K"` PNG 再 LANCZOS 缩放到原图尺寸，对 4K+ 高精度原生 PSD 会损失补画区细节；且不支持自动重试、缺乏原 PSD 混合模式（`Multiply`/`Additive`）与剪贴蒙版保留（所有层统一按普通 `opacity: 1.0` RGBA 合成，见 [`_composite()`#L788-L802](https://github.com/shino369/live2d-from-image/blob/151370d86e8ae969c827e16e540b6d611adbcd30/scripts/nb3_parts.py#L788-L802)）。
   - **（推断）** 当部件被完全或几乎完全遮挡时（`visible_fraction < 0.01`，触发 `tiny-visible` 标记），由于无法提供足够的可见样本做 ECC 配准（`< 1000` px）和颜色拟合（`< 2000` px），该部件基本退化为“无配准、无调色的盲贴”，极易在转头露出时产生位置与色彩跳变。

#### 对 `live2d-agent` 的可借鉴设计建议

1. **直接复用其“遮挡感知的原画保真回贴算法”**：
   - 在 `live2d-agent` 的补图/修补管线中，强烈建议引入 `nb3_parts.py` 的组合拳：**上层 Painter-Order 反向累积遮挡掩码 → 膨胀 `dilate_iters` 防上层边缘渗色 → `fit_colour` 可见区线性色偏校准 → `feather_occluders_only=True` 单侧羽化回贴**。这能从根源上保证“画师原画可见部分 1 像素都不被生成模型改坏，同时被补全的遮挡部位接缝自然”。
2. **复用 `check: false` / `layout: false` 与 `opaque-rect` / `tiny-visible` 质检设计**：
   - 对“原图闭嘴 + 补画张嘴”或“面部底层需要干净皮肤但原图有闭嘴”的场景，`layout: false`（参与遮挡统计但不输出到最终工程）和 `check: false`（不参与原图对比与回贴）是非常优雅的数据模型设计；`opaque-rect` 检测也能有效自动拦截 AI 生成“带矩形皮肤底块的五官”。
3. **补足 `live2d-agent` 面向画师的差异化优势**：
   - **自动计算“需补全掩码”**：相比 `live2d-from-image` 让用户手绘 `repair` 黑白 Mask，`live2d-agent` 可直接利用已有 PSD 图层树，自动计算 `上层遮挡区域 ∩ (本层边界膨胀 N px)` 或结合意图参数（如转头/眨眼位移估算的出血需求）自动生成精确的 Repair Mask，做到画师零手绘门槛。
   - **原生 PSD 混合模式保留与局部调色**：处理输入 PSD 时需保留剪贴蒙版与 `Multiply`/`Screen` 等混合模式（或仅在生成参照图时烘焙、回贴时还原），并在回贴前考虑遮挡边界邻域的局部色彩匹配（而非整层全局线性拟合）。
   - **可分离的语义级重影检查**：除了静态合图 IoU，应按部件在前端 WebGL/Canvas 预览中提供“一键隐藏上层检视下层补全”和“差异热图（类似 `_qa_look`）”交互，直接让画师确认后发/被遮挡皮肤是否存在重影或脏块。
