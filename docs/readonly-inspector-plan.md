# 只读资源检查器

面向 2D 建模工作流的只读预览与结构检查组件，挂载在首页资源库区域，不创建会话、不修改源文件、不占用制作进程。

## 1. 工序映射与详细预览

| 建模工序 | 对应格式 | 检查内容 | 组件详细预览 |
| --- | --- | --- | --- |
| 素材核对 | PSD | 图层树、命名、边界、拆层边缘、遮挡余量、上下层重叠关系 | 画布 100%~3200% 硬边像素放大与像素网格；临时显隐与单独显示；点击拾取重叠图层列表；右侧**单层独立像素裁剪图** |
| 结构 / 网格 | Live2D / Spine | 部件树（Cubism）、骨骼与插槽（Spine）、ArtMesh / 网格附件拓扑与绑定骨骼 | 画面叠加真实 MVP 网格线与骨骼，支持连续点击穿透重叠网格；右侧 **UV 贴图裁剪与三角形拓扑图** |
| 参数 / 关键形 | Live2D | 参数范围、默认值、端点与组合姿态变形效果 | 参数滑杆实时求值预览（双击归位 / 全部归位，仅改内存） |
| 物理 / 动画 | Live2D / Spine | 动作、表情、物理摆锤、约束与变形时间线 | 一键切回官方 runtime「播放」模式查看成品动态 |

## 2. 接口与边界

共享类型定义在 `src/inspection/types.ts`，后端路由定义在 `src/inspection/routes.ts`：

- `GET /api/library/assets/:id/psd`：返回 `PsdDoc`（画布尺寸、下标路径图层树、无法重合成的语义提示）。
- `GET /api/library/assets/:id/psd/composite`：PSD 保存的原始全尺寸合成 PNG。
- `GET /api/library/assets/:id/psd/layer?id=<path>`：应用栅格蒙版后的单层原始尺寸 PNG（不预乘层/组不透明度）。

**绘制诚实边界**：
- 未覆盖显隐时直接展示 PSD 保存的合成图；改动显隐或单独显示时切换为浏览器端离屏重合成（`normal` 组先离屏合成再整体乘组不透明度）。
- 遇到特殊混合模式、剪贴蒙版、调整层、图层样式、矢量蒙版或蒙版羽化等浏览器无法等价重算的语义，明确列出原因并拒绝单层重合成，不用扁平叠加误导拆层判断。
- Live2D `moc3` 运行包不公开编辑器的弯曲/旋转变形器层级；Spine 区域附件不冒充作者网格。两者均由官方 runtime 实例直接生成快照。

## 3. 现场链接

观察状态保存在同页 URL：

```text
/?asset=<assetId>#v=<json>
```

- `?asset=<id>` 定位资源并支持浏览器前进/后退切换资源。
- `#v=<json>` 保存当前缩放、中心坐标、临时显隐/单独显示或运行包模式/选中节点，通过节流 `replaceState` 更新，避免拖拽缩放污染历史栈；「复制链接」立即落盘并写入剪贴板。

## 4. 模块结构

- `src/inspection/`：`types.ts`（契约）、`psd-decode.ts`（PSD 解析与蒙版合成）、`psd-worker.ts` + `psd.ts`（常驻单实例缓存解码队列）、`routes.ts`（只读 HTTP 路由）。
- `web/features/inspector/`：`psd-view.tsx` / `psd-canvas.tsx` / `psd-pixels.tsx` / `psd-model.ts`（PSD 素材检查）、`runtime-view.tsx`（运行包播放与结构切换）、`mesh-preview.tsx`（UV 网格详情图）、`link.ts`（URL 现场同步）。
- `web/players/`：`inspect-snapshot.ts`（Cubism / Spine 4.2 & 4.3 快照）、`inspect-overlay.ts`（WebGL 矩阵对齐覆盖层与穿透点选），以及全量 TypeScript 化的播放器封装（`asset-player.ts`、`live2d.ts`、`live2d-runtime.ts`、`spine.ts`、`psd.ts`）。
