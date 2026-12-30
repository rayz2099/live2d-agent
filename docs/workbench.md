# 项目首页与双编辑器工作台

## 产品边界

产品统一使用 **Project（项目）**，引擎收敛为 `live2d-editor` 与 `spine-editor` 两种交互式编辑器：

- `/`：项目与资源首页（Dashboard）。浏览最近项目、回收站、素材库及只读原生预览；不会为预览启动 Agent。顶栏显示当前应用版本徽章（如 `v0.0.1`）。
- `/projects/:id`：按项目引擎直接进入 `Live2dEditorWorkbench` 或 `SpineEditorWorkbench`，共享拆图、对话、参考图与视频附件能力。
- `/s/:id`：兼容历史深链，路由语义与 `/projects/:id` 一致。

## 新建与导入

- 支持上传分层 `.psd`、单张或多张原画 `.png/.jpg/.jpeg/.webp`、`.cmo3` 以及空白建项。
- 首页「打开本机文件夹」登记绝对路径，「导入文件夹」保留目录结构上传；所有资源读取严格按引用白名单隔离。
- 资源库中独立的 `.cmo3` + `.can3` 由纯 TS `L2dPreviewCompiler`（`src/library/l2d-preview.ts`）临时编译为只读 Cubism 5.3 运行包并缓存预览，零 Java/JVM 依赖。

## 官方 runtime 预览

- **Live2D**：依赖本地提供的 `web/vendor/live2dcubismcore.min.js`（不包含在仓库中）；缺失时明确提示错误，不以静态图替代。
- **Spine**：按 JSON/skel 版本头加载对应的官方 Spine 4.2 / 4.3 WebGL runtime。
- **PSD**：由 `ag-psd` 在独立 worker 中解析图层树与像素，避免阻塞 HTTP 与交互线程。

## 构建与运行

```sh
just players-build
just web-build
just dev
```

更多目录约定与部署方式见 [development.md](development.md)。
