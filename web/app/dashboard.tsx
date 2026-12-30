import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { LoginGate } from "../features/auth/login-gate";
import { Dashboard } from "../features/library/dashboard";

// 开发环境的重复挂载用于检验播放器清理，不把动画求值搬进组件树。
const host = document.getElementById("root");
if (!host) throw new Error("首页挂载节点不存在");
createRoot(host).render(<StrictMode><LoginGate><Dashboard /></LoginGate></StrictMode>);
