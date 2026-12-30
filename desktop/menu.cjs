"use strict";

const { Menu } = require("electron");
const { RUNTIME_ENV_REF } = require("./constants.cjs");

/**
 * 构建并安装原生中文应用菜单，替代 Electron 默认英文菜单，
 * 并将设置、导航、更新等业务入口统一派发到渲染层处理。
 */
function createAppMenu(handlers) {
  const isMac = process.platform === "darwin";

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
    { type: "separator" },
    {
      label: "设置…",
      accelerator: "CmdOrCtrl+,",
      click: () => dispatch({ type: "open-settings" }),
    },
    { type: "separator" },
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
  ];

  const fileSubmenu = [
    {
      label: "新建项目…",
      accelerator: "CmdOrCtrl+N",
      click: () => dispatch({ type: "new-project" }),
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

  const viewSubmenu = [
    { label: "重新加载", role: "reload" },
    { label: "强制重新加载", role: "forceReload" },
    { type: "separator" },
    { label: "重置缩放", role: "resetZoom" },
    { label: "放大", role: "zoomIn" },
    { label: "缩小", role: "zoomOut" },
    { type: "separator" },
    { label: "切换全屏", role: "togglefullscreen" },
    {
      label: "开发者工具",
      role: "toggleDevTools",
      accelerator: "CmdOrCtrl+Alt+I",
    },
  ];

  const windowSubmenu = [
    { label: "最小化", role: "minimize" },
    {
      label: "隐藏到托盘",
      accelerator: "CmdOrCtrl+W",
      click: () => handlers.hideToTray(),
    },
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

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  return menu;
}

module.exports = {
  createAppMenu,
};
