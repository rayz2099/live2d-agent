"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Menu, Tray, nativeImage } = require("electron");

/** 加载托盘图标，macOS 自动设置 template image 适配深浅状态栏。 */
function loadTrayIcon() {
  const iconPath = path.join(__dirname, "assets", "tray-icon.png");
  try {
    let img = fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createEmpty();
    if (!img.isEmpty()) {
      img = img.resize({ width: 18, height: 18 });
      if (process.platform === "darwin") {
        img.setTemplateImage(true);
      }
    }
    return img;
  } catch (err) {
    console.error(
      `[desktop] 加载托盘图标失败 (${iconPath}):`,
      err instanceof Error ? err.message : String(err),
    );
    return nativeImage.createEmpty();
  }
}

/**
 * 创建系统托盘与上下文菜单，提供一键打开工作台、复制 /mcp 地址、
 * 打开数据/日志目录、检查更新、重启后端与安全退出入口。
 */
function createAppTray(handlers) {
  const tray = new Tray(loadTrayIcon());
  tray.setToolTip("SekiLive");

  const rebuildMenu = () => {
    const mcpUrl = handlers.getMcpUrl() || "http://127.0.0.1:10800/mcp";
    const menu = Menu.buildFromTemplate([
      {
        label: "打开工作台",
        click: () => handlers.openWorkbench(),
      },
      {
        label: `复制本地 /mcp 地址`,
        sublabel: mcpUrl,
        click: () => handlers.copyMcpUrl(),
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
      { type: "separator" },
      {
        label: "检查更新",
        click: () => handlers.checkUpdate(),
      },
      {
        label: "重启后端",
        click: () => handlers.restartBackend(),
      },
      { type: "separator" },
      {
        label: "退出 SekiLive",
        click: () => handlers.quitApp(),
      },
    ]);
    tray.setContextMenu(menu);
  };

  rebuildMenu();
  tray.on("click", () => {
    if (process.platform !== "darwin") {
      handlers.openWorkbench();
    }
  });

  return {
    tray,
    refresh: rebuildMenu,
  };
}

module.exports = {
  createAppTray,
};
