"use strict";

const { Menu } = require("electron");
const { RUNTIME_ENV_REF } = require("./constants.cjs");

/**
 * 按目标平台组装原生中文应用菜单模板，统一对齐 macOS / Windows 系统标准角色与快捷键。
 */
function buildAppMenuTemplate(handlers, platform = process.platform) {
  const isMac = platform === "darwin";

  const dispatch = (cmd) => handlers.dispatchCommand(cmd);

  const appSubmenu = [
    {
      label: "关于 SekiLive",
      click: () => dispatch({ type: "open-settings", tab: "about" }),
    },
    {
      label: "检查更新…",
      click: () => dispatch({ type: "check-update" }),
    },
    {
      label: "设置…",
      accelerator: "CmdOrCtrl+,",
      click: () => dispatch({ type: "open-settings" }),
    },
    { type: "separator" },
    { role: "services", label: "服务" },
    { type: "separator" },
    { role: "hide", label: "隐藏 SekiLive" },
    { role: "hideOthers", label: "隐藏其他" },
    { role: "unhide", label: "全部显示" },
    { type: "separator" },
    {
      label: "重启本地后端",
      click: () => handlers.restartBackend(),
    },
    { role: "quit", label: "退出 SekiLive" },
  ];

  const fileSubmenu = [
    {
      label: "新建项目…",
      accelerator: "CmdOrCtrl+N",
      click: () => dispatch({ type: "new-project" }),
    },
    {
      label: "快速切换项目…",
      accelerator: "CmdOrCtrl+K",
      click: () => dispatch({ type: "quick-switch" }),
    },
    {
      label: "导入文件…",
      accelerator: "CmdOrCtrl+O",
      click: () => dispatch({ type: "import-files" }),
    },
    {
      label: "导入文件夹…",
      accelerator: "CmdOrCtrl+Shift+O",
      click: () => dispatch({ type: "import-folder" }),
    },
    {
      label: "打开本机素材文件夹",
      click: () => dispatch({ type: "open-local-folder" }),
    },
    { type: "separator" },
    {
      label: "返回项目列表",
      accelerator: "CmdOrCtrl+Shift+H",
      click: () => dispatch({ type: "navigate-home" }),
    },
    { type: "separator" },
    {
      label: "打开数据目录",
      click: () => handlers.openDataDir(),
    },
    {
      label: "打开日志目录",
      click: () => handlers.openLogDir(),
    },
    {
      label: "打开运行时目录",
      click: () => handlers.openRuntimeDir(),
    },
  ];

  // Windows/Linux 无独立首项应用菜单，将设置、重启与退出归入「文件」菜单保持快捷键一致
  if (!isMac) {
    fileSubmenu.push(
      { type: "separator" },
      {
        label: "设置…",
        accelerator: "CmdOrCtrl+,",
        click: () => dispatch({ type: "open-settings" }),
      },
      {
        label: "重启本地后端",
        click: () => handlers.restartBackend(),
      },
      { type: "separator" },
      {
        label: "退出 SekiLive",
        accelerator: "CmdOrCtrl+Q",
        click: () => handlers.quitApp(),
      },
    );
  }

  // 保留标准编辑角色，确保桌面端所有输入框与画布编辑器的剪贴板和撤销快捷键生效
  const editSubmenu = [
    { label: "撤销", role: "undo" },
    { label: "重做", role: "redo" },
    { type: "separator" },
    { label: "剪切", role: "cut" },
    { label: "复制", role: "copy" },
    { label: "粘贴", role: "paste" },
    { label: "全选", role: "selectAll" },
  ];

  const aiMcpSubmenu = [
    {
      label: "复制本地 /mcp 地址",
      click: () => handlers.copyMcpUrl(),
    },
    { type: "separator" },
    {
      label: "模型与 Key 设置",
      click: () => dispatch({ type: "open-settings", tab: "providers" }),
    },
    {
      label: "MCP 与本地 Agent 配置",
      click: () => dispatch({ type: "open-settings", tab: "mcp" }),
    },
    {
      label: `环境依赖 (${RUNTIME_ENV_REF})`,
      click: () => dispatch({ type: "open-settings", tab: "environment" }),
    },
  ];

  // 视图与开发者快捷键按平台对齐，避免 Windows Ctrl+Alt+I 与输入法/显卡热键冲突
  const viewSubmenu = [
    { label: "重新加载", role: "reload", accelerator: "CmdOrCtrl+R" },
    { label: "强制重新加载", role: "forceReload", accelerator: "CmdOrCtrl+Shift+R" },
    { type: "separator" },
    { label: "重置缩放", role: "resetZoom", accelerator: "CmdOrCtrl+0" },
    { label: "放大", role: "zoomIn", accelerator: "CmdOrCtrl+Plus" },
    { label: "缩小", role: "zoomOut", accelerator: "CmdOrCtrl+-" },
    { type: "separator" },
    {
      label: "切换全屏",
      role: "togglefullscreen",
      accelerator: isMac ? "Ctrl+Command+F" : "F11",
    },
    {
      label: "开发者工具",
      role: "toggleDevTools",
      accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I",
    },
  ];

  // macOS 补齐标准窗口管理角色，Windows 仅保留最小化与关闭窗口（不混入 macOS 专用角色）
  const windowSubmenu = isMac
    ? [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        { type: "separator" },
        { role: "front", label: "前置全部窗口" },
        { type: "separator" },
        { role: "close", label: "关闭窗口" },
      ]
    : [
        { role: "minimize", label: "最小化" },
        { role: "close", label: "关闭窗口", accelerator: "Ctrl+W" },
      ];

  const template = [];
  if (isMac) {
    template.push({ label: "SekiLive", submenu: appSubmenu });
  }
  template.push(
    { label: "文件", submenu: fileSubmenu },
    { label: "编辑", submenu: editSubmenu },
    { label: "AI 与 MCP", submenu: aiMcpSubmenu },
    { label: "视图", submenu: viewSubmenu },
    { label: "窗口", submenu: windowSubmenu },
  );

  // Windows/Linux 将关于与更新入口归入「帮助」菜单，贴合桌面端用户习惯
  if (!isMac) {
    template.push({
      label: "帮助",
      submenu: [
        {
          label: "检查更新…",
          click: () => dispatch({ type: "check-update" }),
        },
        {
          label: "关于 SekiLive",
          click: () => dispatch({ type: "open-settings", tab: "about" }),
        },
      ],
    });
  }

  return template;
}

/**
 * 构建并安装原生中文应用菜单，替代 Electron 默认英文菜单，
 * 并将设置、导航、更新等业务入口统一派发到渲染层处理。
 */
function createAppMenu(handlers) {
  const template = buildAppMenuTemplate(handlers, process.platform);
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  return menu;
}

module.exports = {
  buildAppMenuTemplate,
  createAppMenu,
};
