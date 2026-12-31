import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../shared/ui/button";
import { FormField } from "../../shared/ui/editor";
import {
  fetchHealth,
  fetchSettings,
  fetchUpdateCheck,
  type AppMode,
  type EffectiveSettingsView,
  type HealthInfo,
  type UpdateCheckResponse,
} from "../settings/api";
import { QuickSwitcher } from "../library/quick-switcher";
import { getDesktopBridge, syncDesktopPlatformAttribute, type DesktopMenuCommand } from "../settings/desktop-bridge";
import { matchesKeybinding } from "../settings/keybindings";
import { SettingsDialog, type SettingsTabId } from "../settings/settings-dialog";

export interface AuthSettingsContextValue {
  username: string;
  authEnabled: boolean;
  appMode: AppMode;
  health: HealthInfo | null;
  hasUpdate: boolean;
  updateInfo: UpdateCheckResponse | null;
  settingsView: EffectiveSettingsView | null;
  refreshSettings(): Promise<void>;
  openSettings(tab?: SettingsTabId): void;
  /** 订阅 Electron 原生菜单转发的页面级命令，避免壳层与子页面重复占用 bridge.onCommand。 */
  subscribeDesktopCommand(cb: (cmd: DesktopMenuCommand) => void): () => void;
  logout(): Promise<void>;
}

const AuthSettingsContext = createContext<AuthSettingsContextValue | null>(null);

/** 读取登录态与用户 Settings 上下文；在独立组件单元测试（未包裹 LoginGate）中返回 null。 */
export function useAuthSettings(): AuthSettingsContextValue | null {
  return useContext(AuthSettingsContext);
}

/**
 * 根入口登录门禁与用户级 Settings 上下文：
 * - 桌面模式（`mode === "desktop"` 或存在 Electron 桥）彻底跳过登录门禁与账号密码入口；
 * - 服务端模式保留 HttpOnly Cookie 会话校验；
 * - 登录后统一拉取 Settings 与桌面健康态并共享给首页、建项弹窗与工作台。
 */
export function LoginGate({ children }: { children: ReactNode }) {
  const [checking, setChecking] = useState(true);
  const [appMode, setAppMode] = useState<AppMode>(() => (getDesktopBridge() ? "desktop" : "server"));
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const [authEnabled, setAuthEnabled] = useState(true);
  const [settingsView, setSettingsView] = useState<EffectiveSettingsView | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResponse | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [quickSwitchOpen, setQuickSwitchOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("providers");
  const [autoCheckUpdate, setAutoCheckUpdate] = useState(false);
  const [autoCheckUpdateSeq, setAutoCheckUpdateSeq] = useState(0);
  const desktopCommandListenersRef = useRef(new Set<(cmd: DesktopMenuCommand) => void>());

  const [inputUser, setInputUser] = useState("");
  const [inputPass, setInputPass] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");

  const refreshSettings = useCallback(async () => {
    try {
      const view = await fetchSettings();
      setSettingsView(view);
    } catch {
      // 保留现有视图，避免瞬时错误清空已加载列表。
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setChecking(true);
    try {
      const bridge = getDesktopBridge();
      const [healthRes, authRes] = await Promise.all([
        fetchHealth().catch(() => null),
        fetch("/api/auth/me").catch(() => null),
      ]);
      const isDesktop = Boolean(bridge?.isDesktop || healthRes?.mode === "desktop");
      setHealth(healthRes);
      setAppMode(isDesktop ? "desktop" : "server");

      if (isDesktop) {
        // 桌面端默认免登录，即使 `/api/auth/me` 未返回用户名也不阻塞进入工作台。
        let resolvedUser = "local";
        if (authRes && authRes.ok) {
          const data = (await authRes.json().catch(() => ({}))) as { username?: string };
          if (data.username) resolvedUser = data.username;
        }
        setUsername(resolvedUser);
        setAuthEnabled(false);
        const view = await fetchSettings().catch(() => null);
        setSettingsView(view);
        // 静默探测是否有新版本，供顶栏设置按钮展示红点提示。
        void (bridge ? bridge.checkUpdate() : fetchUpdateCheck())
          .then((info) => {
            if (info && typeof info.hasUpdate === "boolean") setUpdateInfo(info);
          })
          .catch(() => undefined);
        return;
      }

      if (!authRes || authRes.status === 401) {
        setUsername(null);
        setSettingsView(null);
        return;
      }
      const data = (await authRes.json().catch(() => ({}))) as { username?: string; authEnabled?: boolean };
      if (!authRes.ok || !data.username) {
        setUsername(null);
        setSettingsView(null);
        return;
      }
      setUsername(data.username);
      setAuthEnabled(data.authEnabled !== false);
      const view = await fetchSettings().catch(() => null);
      setSettingsView(view);
    } catch {
      setUsername(null);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    syncDesktopPlatformAttribute();
    void bootstrap();
  }, [bootstrap]);

  const logout = useCallback(async () => {
    if (appMode === "desktop") return;
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setUsername(null);
    setSettingsView(null);
    setInputPass("");
  }, [appMode]);

  const openSettings = useCallback((tab: SettingsTabId = "providers") => {
    setQuickSwitchOpen(false);
    setAutoCheckUpdate(false);
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const toggleQuickSwitch = useCallback(() => {
    setQuickSwitchOpen((prev) => {
      const next = !prev;
      if (next) setSettingsOpen(false);
      return next;
    });
  }, []);

  const subscribeDesktopCommand = useCallback((cb: (cmd: DesktopMenuCommand) => void) => {
    desktopCommandListenersRef.current.add(cb);
    return () => {
      desktopCommandListenersRef.current.delete(cb);
    };
  }, []);

  // 订阅 Electron 原生菜单命令：壳层优先消费全局命令，再将文件/项目类命令转发给当前页面订阅者。
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.onCommand) return;
    return bridge.onCommand((cmd) => {
      if (cmd.type === "quick-switch") {
        toggleQuickSwitch();
        return;
      }
      if (cmd.type === "open-settings") {
        setQuickSwitchOpen(false);
        setAutoCheckUpdate(false);
        setSettingsTab(cmd.tab ?? "providers");
        setSettingsOpen(true);
        return;
      }
      if (cmd.type === "check-update") {
        setQuickSwitchOpen(false);
        setSettingsTab("about");
        setAutoCheckUpdate(true);
        setAutoCheckUpdateSeq((seq) => seq + 1);
        setSettingsOpen(true);
        return;
      }
      if (cmd.type === "navigate-home") {
        setQuickSwitchOpen(false);
        if (window.location.pathname !== "/" || window.location.search !== "") {
          window.location.assign("/");
        }
        return;
      }
      for (const listener of desktopCommandListenersRef.current) {
        listener(cmd);
      }
    });
  }, [toggleQuickSwitch]);

  // 全局监听 Cmd/Ctrl+K（及自定义 general.quickSwitch 绑定），在首页、Live2D、拆图、Spine 任一页面一键呼出/关闭。
  useEffect(() => {
    if (checking || (!username && appMode !== "desktop")) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing) return;
      if (matchesKeybinding(ev, "general.quickSwitch")) {
        ev.preventDefault();
        ev.stopPropagation();
        toggleQuickSwitch();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [appMode, checking, toggleQuickSwitch, username]);

  async function handleLogin(ev: React.FormEvent) {
    ev.preventDefault();
    if (loginBusy) return;
    setLoginBusy(true);
    setLoginError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: inputUser.trim(), password: inputPass }),
      });
      const body = (await res.json().catch(() => ({}))) as { username?: string; authEnabled?: boolean; error?: string };
      if (!res.ok || !body.username) {
        throw new Error(body.error || `登录失败 HTTP ${res.status}`);
      }
      setUsername(body.username);
      setAuthEnabled(body.authEnabled !== false);
      setInputPass("");
      const view = await fetchSettings().catch(() => null);
      setSettingsView(view);
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoginBusy(false);
    }
  }

  if (checking) {
    return (
      <main className="grid min-h-dvh place-items-center bg-canvas p-6 text-sm text-muted" role="status">
        {appMode === "desktop" ? "正在启动桌面工作台…" : "正在校验登录状态…"}
      </main>
    );
  }

  if (!username && appMode !== "desktop") {
    return (
      <main className="grid min-h-dvh place-items-center bg-canvas p-6">
        <form
          onSubmit={handleLogin}
          className="grid w-full max-w-[360px] gap-4 rounded-xl border border-border bg-background p-6 shadow-[0_20px_50px_rgb(15_23_42/0.12)]"
        >
          <div>
            <div className="text-[15px] font-semibold text-foreground">登录 SekiLive</div>
            <p className="mt-1 mb-0 text-xs text-muted">每个账号拥有独立隔离的项目列表、素材库与模型 Settings。</p>
          </div>
          <FormField>
            <span>用户名</span>
            <input
              aria-label="用户名"
              required
              autoComplete="username"
              value={inputUser}
              onChange={(e) => setInputUser(e.target.value)}
            />
          </FormField>
          <FormField>
            <span>密码</span>
            <input
              aria-label="密码"
              type="password"
              required
              autoComplete="current-password"
              value={inputPass}
              onChange={(e) => setInputPass(e.target.value)}
            />
          </FormField>
          {loginError && (
            <p role="alert" className="m-0 rounded-md bg-danger-soft px-2.5 py-2 text-xs text-danger">
              {loginError}
            </p>
          )}
          <Button type="submit" disabled={loginBusy}>
            {loginBusy ? "登录中…" : "登录"}
          </Button>
        </form>
      </main>
    );
  }

  return (
    <AuthSettingsContext.Provider
      value={{
        username: username ?? "local",
        authEnabled: appMode === "desktop" ? false : authEnabled,
        appMode,
        health,
        hasUpdate: Boolean(updateInfo?.hasUpdate),
        updateInfo,
        settingsView,
        refreshSettings,
        openSettings,
        subscribeDesktopCommand,
        logout,
      }}
    >
      {children}
      {quickSwitchOpen && (
        <QuickSwitcher
          isDesktop={appMode === "desktop"}
          onClose={() => setQuickSwitchOpen(false)}
          onOpenSettings={() => openSettings()}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          initialView={settingsView}
          initialTab={settingsTab}
          autoCheckUpdate={autoCheckUpdate}
          autoCheckUpdateSeq={autoCheckUpdateSeq}
          health={health}
          updateInfo={updateInfo}
          onUpdateChecked={(info) => setUpdateInfo(info)}
          close={() => {
            setSettingsOpen(false);
            setAutoCheckUpdate(false);
          }}
          onSaved={(nextView) => {
            setSettingsView(nextView);
          }}
        />
      )}
    </AuthSettingsContext.Provider>
  );
}
