"use strict";

const { contextBridge, ipcRenderer } = require("electron");
const { RUNTIME_ENV_REF } = require("./constants.cjs");

/**
 * 通过 contextBridge 向工作台与引导页暴露受控的 window.live2dDesktop 桥接对象。
 * 所有方法签名与 web/features/settings/desktop-bridge.ts 严格对齐，禁止暴露原始 ipcRenderer。
 */
const versionArg = process.argv.find((a) => a.startsWith("--l2d-app-version="));
const appVersion = versionArg ? versionArg.slice("--l2d-app-version=".length) : "0.0.0";

contextBridge.exposeInMainWorld("live2dDesktop", {
  isDesktop: true,
  platform: process.platform,
  arch: process.arch,
  appVersion,
  runtimeEnvRef: RUNTIME_ENV_REF,

  getEnvState: () => ipcRenderer.invoke("desktop:get-env-state"),

  installEnvPack: (opts) => ipcRenderer.invoke("desktop:install-env-pack", opts || {}),

  onEnvInstallProgress: (cb) => {
    if (typeof cb !== "function") return () => {};
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on("desktop:env-install-progress", listener);
    return () => {
      ipcRenderer.removeListener("desktop:env-install-progress", listener);
    };
  },

  /** 订阅主进程原生菜单派发的业务命令，返回取消订阅函数防止组件卸载后泄漏监听。 */
  onCommand: (cb) => {
    if (typeof cb !== "function") return () => {};
    const listener = (_event, cmd) => cb(cmd);
    ipcRenderer.on("l2d:desktop-command", listener);
    return () => {
      ipcRenderer.removeListener("l2d:desktop-command", listener);
    };
  },

  openPath: (target) => ipcRenderer.invoke("desktop:open-path", target),

  openExternal: (url) => ipcRenderer.invoke("desktop:open-external", url),

  restartBackend: () => ipcRenderer.invoke("desktop:restart-backend"),

  checkUpdate: () => ipcRenderer.invoke("desktop:check-update"),

  installUpdate: (opts) => ipcRenderer.invoke("desktop:install-update", opts || {}),

  /** 订阅应用内覆盖更新进度事件，返回取消订阅函数防止组件卸载后泄漏监听。 */
  onUpdateProgress: (cb) => {
    if (typeof cb !== "function") return () => {};
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on("desktop:update-progress", listener);
    return () => {
      ipcRenderer.removeListener("desktop:update-progress", listener);
    };
  },

  copyText: (text) => ipcRenderer.invoke("desktop:copy-text", String(text ?? "")),
});
