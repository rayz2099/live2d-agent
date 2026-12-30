# 分层素材与 agent 难度示例

> 工作台已将开发素材分为 `data/input/examples/`（PSD）、`data/example/`（参考工程与运行包）、
> `data/output/`（制作导出）。机器可读入口以 `config/examples.json` 为准。
> 本页下文的 `data/examples/` 路径是保留的解压/提取归档，不再自动作为首页扫描根。
> 规范目录由 `scripts/prepare-library.ts` 非破坏性复制生成；产品界面统一称为项目，不暴露数据集分类。
> 首页与官方 runtime 的配置、限制及验收记录见 [workbench.md](workbench.md)。

## 先从这里开始

**首个制作样例：`data/examples/momose_starter/input.psd`，★☆☆☆☆。**

它由教程原始 PSD 合并成 6 层，画布仍为 2976 × 4175；首次只制作轻微呼吸，不做完整角色。
制作意图和验收要点在 `data/examples/momose_starter/intent.md`，初始主帧为同目录 `preview.png`。
目前只是准备好素材，**尚未完成建模、尚未由画师验收**。

不要以压缩包大小或 FREE / PRO 命名判断难度。教程原始 PSD 也有 72 个节点，直接追求完整角色仍然偏难。

## 评分口径

评分衡量 **agent 从可用分层素材制作到指定效果的预计难度**，不是导入或播放现成模型的难度，也不是模型质量。
这是基于素材结构和参考模型配置的预估，尚无逐例成功率数据。

| 星级 | 制作范围与主要难点 |
|---|---|
| ★☆☆☆☆ | 单参数、小幅形变，如呼吸；不处理五官、视角变化与物理 |
| ★★☆☆☆ | 在原始分层上单独验证眨眼、口型等一种局部能力；不叠加完整角色目标 |
| ★★★☆☆ | 面部与身体多参数协作、简单头发；需要处理遮挡、边缘与组合姿态 |
| ★★★★☆ | 全身、多个次级运动、表情或肢体协作；参数组合与物理调试显著增多 |
| ★★★★★ | 多段辫子、复杂手部/姿势和多物理链；跨参数联动及极端姿态验证成本最高 |

同一份 PSD 可以用于不同星级的制作目标；降低范围不意味着可以省略接缝、遮挡和主帧验收。
不为凑齐星级而虚构独立素材包。

## 本批素材的难度

`参数` 和 `部件` 是运行包 `.cdi3.json` 的声明数量，**不是 PSD 图层数**；
`物理组` 来自 `.physics3.json`。它们是复杂度证据，不是单独决定星级的公式。

| 样例 | 星级 | 参考配置：参数 / 部件 / 物理组 | 建议用途 |
|---|---|---|---|
| Momose starter（6 层简化版） | ★☆☆☆☆ | 新建，仅计划 1 个呼吸参数 | **第一个制作样例**；验证导入→形变→主帧验收 |
| Momose tutorial（原始分层） | ★★★☆☆ | 尚无绑定；57 个像素层节点、15 组，其中 1 个像素层为空 | 在同一 PSD 上逐项做眨眼、口型；每次只做一项时按 2 星子任务推进 |
| Epsilon FREE | ★★★☆☆ | 30 / 22 / 2 | 简单角色的成品结构参考；**本包没有可可靠恢复的原始分层 PSD，不作为从零制作输入** |
| Epsilon PRO | ★★★★☆ | 37 / 26 / 2 | 更细的头发、表情和左右联动参考；同样缺少可用的原始分层 PSD |
| Hiyori FREE | ★★★★☆ | 29 / 17 / 7 | 全身、发饰、辫子、裙摆与肩部连接；参数少不代表物理简单 |
| Tsumiki | ★★★★☆ | 46 / 21 / 7 | 眼部裁切、表情切换、手指与腿部动作、多个物理输出 |
| Hiyori PRO | ★★★★★ | 70 / 26 / 11 | 双侧多段辫子与侧发、手部和全身动作；暂不作为首轮制作目标 |

Epsilon 和 Tsumiki 的说明标注由 Cubism 2.1 数据转换而来；旧参数命名与格式兼容也是额外成本。
导入成品 CMO3 后修改或播放，不能计为“agent 从 PSD 完成建模”。

## 素材目录与真实性

四个原 ZIP 保留在 `data/tmp/`，解压到各自独立的新目录：

```text
data/examples/
  momose_tutorial01/       # 原始日文 PSD，文件名已按 CP932 正确解码
    assets/
      input.psd           # 原 PSD 的逐字节副本，SHA-256 校验一致
      layers/             # 56 张非空像素层 RGBA PNG，文件名使用稳定编号
      layers.json         # 全部 72 节点：分组、名称、定位、叠放与混合信息
      provenance.json     # 原始文件名、来源包、SHA-256
      preview.png
  momose_starter/
    input.psd             # 6 层合并衍生版，不冒充原始 PSD
    provenance.json       # 各层合并来源及与原图的误差
    preview.png
    intent.md
  epsilon_ja/             # 原包结构：FREE / PRO 成品工程和运行包
  hiyori_zh-Hans/          # 原包结构：FREE / PRO 成品工程和运行包
  tsumiki_ja/             # 原包结构：成品工程和运行包
```

教程入门版保留 BackHair、Legs、LeftArm、RightArm、Body、Head 六层。
原始尺寸、叠放次序和视觉效果保留，合并后重新打开 PSD 验证，合成最大通道误差为 1/255。
五官已经并入 Head，**精细面部制作必须回到原始 PSD**。

### 从 CMO3 实际恢复的 PSD

| 素材 | PSD 路径（相对 `data/examples/`） | 画布 | 像素层 / 组 |
|---|---|---|---|
| Hiyori FREE | `hiyori_zh-Hans/derived/hiyori_free_t08/source-01/reconstructed.psd` | 2976 × 4175 | 83 / 15 |
| Hiyori PRO | `hiyori_zh-Hans/derived/hiyori_pro_t11/source-02/reconstructed.psd` | 2976 × 4175 | 106 / 17 |
| Tsumiki | `tsumiki_ja/derived/tsumiki_t01/source-01/reconstructed.psd` | 2800 × 4500 | 86 / 0 |

每份 PSD 同目录有 `layers/`、`provenance.json` 和 `preview.png`。图层 PNG 是工程内嵌原始字节，
元数据保留原画坐标、分组、层序、可见性、透明度、混合与裁切信息。三份均无全透明空层。
其元数据坐标为 `bounds=[x,y,width,height]`、图层顺序为自顶向下；与教程 `layers.json` 的
`bbox=[left,top,right,bottom]`、自底向上不同，后续统一适配时必须显式转换，不能直接混读。

三份 PSD 均通过 umamo PsdReader 逐层像素与结构回读校验，再由独立 psd-tools 重开并解码全部图层。
Hiyori PRO 的 `source-01` 只有背景，因此真正的分层角色在 `source-02`。

五份 CMO3 均没有嵌入完整 PSD 字节；恢复的是工程导入／更新时保留的原画，
**只能称“从工程内原画重建的 PSD”，不是画师最初的 PSD 文件**。
Photoshop 智能对象、调整图层、原始蒙版、色彩配置和编辑历史没有恢复；文件夹穿透合成语义
无法确认，写为隔离组并在元数据中明确记录。合成预览也不是原文件预览，图层像素才是权威来源。

Epsilon FREE 只提取到 1 张 2048² atlas，PRO 提取到 4 张 1024² 素材贴图，保存在各自 `derived/` 下；
没有生成 PSD。打包贴图不等于分层立绘，不把 atlas 包装成原始分层 PSD。

## 为 PSD → Spine 保留的内容

素材层与绑定层分离，类比后端将**源数据**与**某个消费者的投影**分开：PSD/PNG 是源数据，
Live2D 参数和未来 Spine 骨骼是不同的绑定结果，不应互相成为素材读取前提。

`momose_tutorial01/assets/layers.json` 保留：

- 原画布宽高与图层包围盒；原点左上，x 向右、y 向下。
- 原始名称、稳定编号、父组以及每个父组内的自底向上顺序。
- 可见性、有效可见性、不透明度、混合模式和裁切标志。
- 裁剪 RGBA PNG 的相对路径；空图层只保留记录，不伪造透明图片。

PNG 是独立的原始图层像素，不是烘焙后的角色截图；不透明度和混合等语义另存于元数据。
这些是 **Spine 的候选输入素材**，还不是可直接播放的 Spine 工程；后续需要定义骨骼、插槽、枢轴、
网格、坐标转换和裁切规则。PNG 本身不包含 PSD 的全部编辑信息，完整 PSD 始终保留。

## 本地复现（fish 可直接调用）

脚本在项目根目录执行，解释器不在解压目录运行；不需要提权。
所有输出目录必须不存在，重跑不会覆盖手工修改后的素材。Python 需要 3.11 或更新版本。

```fish
# 解压到一个新的素材根目录；保留原 ZIP，验证路径并拒绝链接与异常体积。
python3 -I scripts/unpack_examples.py data/tmp data/examples-new

# 提取教程原始分层素材，并生成新的六层入门版。
uv run --with psd-tools==1.26.0 python -I scripts/prepare_tutorial_assets.py \
  'data/examples-new/momose_tutorial01/桃瀬ひより_インポート_チュートリアル1.psd' \
  data/examples-new/momose_tutorial01/assets \
  data/examples-new/momose_starter
```

教程脚本只适用于已核对过分组结构的这份教程 PSD，不是任意 PSD 的通用合并器。
新目录内的制作意图可参考本页及现有 `momose_starter/intent.md`。

从 CMO3 恢复原画使用子模块现有 umamo 编解码器，不从网格或 atlas 猜测原图。
需要已按 `docs/development.md` 生成 `vendor/psd2live/build/run/jvm.args`，Java 由 mise 提供；
本机实测使用 Java 25。缺少构建产物时明确失败，不临时替换解析器。

```fish
python3 -I scripts/extract_cmo3_artwork.py \
  data/examples-new/hiyori_zh-Hans/hiyori_free/hiyori_free_t08.cmo3 \
  data/examples-new/hiyori_zh-Hans/derived/hiyori_free_t08
python3 -I scripts/extract_cmo3_artwork.py \
  data/examples-new/hiyori_zh-Hans/hiyori_pro/hiyori_pro_t11.cmo3 \
  data/examples-new/hiyori_zh-Hans/derived/hiyori_pro_t11
python3 -I scripts/extract_cmo3_artwork.py \
  data/examples-new/tsumiki_ja/tsumiki_t01.cmo3 \
  data/examples-new/tsumiki_ja/derived/tsumiki_t01
```

提取脚本自带逐层回读验证；此次额外的独立 psd-tools 验证结果已写入现有素材的 provenance。
当前三份 `preview.png` 是另外用 psd-tools 合成的浏览用预览，不由上述 Java 提取命令生成。
机器可读评分与输入路径见 `config/examples.json`，其中路径以仓库根目录为基准。

## Spine 官方示例与分层 PSD

除上述 Live2D 示例外，`config/examples.json` 还收录了基于 Spine 4.3 官方示例包整理的 8 个条目（均标注 `"engine": "spine"`），供首页运行包实时预览与分层 PSD → Spine 4.2 工作台建模起步。

### Spine 示例难度与用途

| 样例 ID | 名称 | 星级 | 运行包 / 源工程 | 对应分层 PSD 与建议用途 |
|---|---|---|---|---|
| `spine_owl` | Owl 猫头鹰 | ★★☆☆☆ | `owl-pro.json` + `owl-pro.spine` | `data/input/examples/spine_owl/input.psd`；适合先练眨眼、头部微转与羽毛呼吸 |
| `spine_spineboy_ess` | Spineboy 标准动作 | ★★★☆☆ | `spineboy-ess.json` + `spineboy-ess.spine` | `data/input/examples/spine_spineboy/input.psd`；干净初始姿态，适合做全身骨骼与走/跑/跳/射击动作 |
| `spine_spineboy_pro` | Spineboy PRO 进阶参考 | ★★★★☆ | `spineboy-pro.json` + `spineboy-pro.spine` | 不单独提供 PSD（`psd: null`），专作双足 IK、网格变形与传送门特效动作对照参考 |
| `spine_windmill` | Windmill 风车场景 | ★★★☆☆ | `windmill-ess.json` + `windmill-ess.spine` | `data/input/examples/spine_windmill/input.psd`；多植物树叶、花朵与风车扇叶联动场景 |
| `spine_dragon` | Dragon 飞龙 | ★★★★☆ | `dragon-ess.json` + `dragon-ess.spine` | `data/input/examples/spine_dragon/input.psd`；多翼节与长尾链骨骼练习（**仅限本地学习预览，禁止再分发**） |
| `spine_raptor` | Raptor 迅猛龙骑手 | ★★★★☆ | `raptor-pro.json` + `raptor-pro.spine` | `data/input/examples/spine_raptor/input.psd`；骑手双足奔走、拔枪与吼叫，含加权网格（预览阶段自动跳过 `manual-maps/` 法线贴图） |
| `spine_chibi_stickers` | Chibi Stickers 二头身表情角色 | ★★★☆☆ | `chibi-stickers.json` + `chibi-stickers-pro.spine` | `data/input/examples/spine_chibi_stickers/input.psd`；10 套二头身角色多皮肤示例，PSD 取 `default + erikari` 组合并仅收录 `erikari/`、`common/` 隐藏替换图 |
| `spine_mix_and_match` | Mix and Match 换装少女 | ★★★★☆ | `mix-and-match-pro.json` + `mix-and-match-pro.spine` | `data/input/examples/spine_mix_and_match/input.psd`；全身换装多皮肤示例，PSD 取 `default + full-skins/girl` 组合（剔除纯路径附件并过滤 `girl/`、`base-head` 隐藏层） |

### 1:1 原图初始姿态重建规则

Spine 官方示例包中的 `export/*-pma.png` / `export/*.png` 通常经过图集缩略（如 `scale: 0.5`）或 PMA 预乘，不能直接用作原画建模底图。生成 `data/input/examples/spine_*/input.psd` 时遵循以下规则：

1. **只取 1:1 原始部件图**：递归读取原始包 `images/` 下全部 `.png`（保留 `erikari/arm`、`girl/hat` 等相对路径作为虚拟图集区域名，跳过 `pack.json` 等非图片文件），构建 1:1 虚拟图集以保留完整画师分辨率与像素锐度。
2. **按 4.3 `setupPose` 几何配准**：利用 `spine-core-43` 读取皮肤并计算世界变换，跳过 `PathAttachment` 等非渲染曲线，将每个可见 `RegionAttachment` 与 `MeshAttachment`（通过最小二乘仿射拟合或 3×3 子像素并集重心光栅化）精确映射到统一画布坐标系（四周保留 `32px` 边距）。
3. **多皮肤组合与隐藏层前缀过滤**：对 `chibi-stickers`（`erikari`）、`mix-and-match`（`full-skins/girl`）等多皮肤工程，先以 `Skin` 合并 `default` 基础槽位与目标角色皮肤再求值初始姿态，确保通用底座（如阴影、基础头部）不缺失；未激活的隐藏替换件按 `hiddenImagePrefixes` 过滤收录，防止把其他 9 个角色或其余换装部件百余张贴图混入同一 PSD，并将图层名中的 `/` 规范化为 `_`。
4. **槽位着色烘焙与隐藏件隔离**：对 `windmill` 等带槽位预置色（`slot.pose.color`）的部件直接乘算烘焙进像素 RGBA，保证所有可见图层为标准 `blendMode: "normal"`、`opacity: 1`；非 `normal` 混合特效层（如 `additive`/`screen`）单独归入顶层 `hidden: true` 隐藏组，既完整保留原图素材又不触发 128 层可见限制。
5. **运行包与源工程去重配对**：资源库按确定性优先级匹配 `-pma.atlas`（必要时剥离 `-pro` / `-ess` 后缀），将同目录同名 `.skel` 收录进 `companionFiles`，并将 `.spine`（支持精确 `stem` 及剥离 `-pro` / `-ess` 后的唯一 `baseStem` 匹配，如 `chibi-stickers-pro.spine` → `export/chibi-stickers.json`）绑定至对应运行包的 `editableEntry`；同时示例库通过 `config/examples.json` 的 `mtimeMs` 实现免重启热刷新。

### Spine 示例版权与许可边界

- **Esoteric Software LLC 示例（`owl`、`spineboy`、`windmill`、`raptor`、`chibi-stickers`、`mix-and-match`）**：各包内 `.spine` 工程文件以 Public Domain 发布，可作为衍生工作基础；但 **`images/` 与导出贴图仅限非商业用途**，任何再分发均须随附原目录 `license.txt` 声明，不得用于任何商业目的。
- **Thiago Brayner 示例（`dragon`）**：根据其 `license.txt`（`Copyright (c) 2013, Thiago Brayner`），工程文件与全套图片**仅供演示与本地学习预览使用，严禁出于任何原因进行再分发，也不得用作衍生作品的基础**。

## 许可与版本控制

原包 ReadMe 保留不动。Epsilon、Hiyori、Tsumiki 的说明指向 Live2D 官方素材许可，且区分普通/小规模
使用者与中大型企业；**不能据“免费示例”就认定可以任意商用或再分发**。
教程 ZIP 未附许可证，复用或分发前需要确认其原始下载页条款；衍生素材仍受原素材条款约束。

仓库现有 `.gitignore` 忽略 `data/examples/` 与 `data/tmp/`。本次保留此边界：素材已在本地整理，
索引与复现脚本可版本管理，但没有自动提交、上传或开放分发第三方素材。
