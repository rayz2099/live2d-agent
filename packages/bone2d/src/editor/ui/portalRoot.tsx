import { createContext, useContext, type ReactNode } from 'react';

const PortalRootContext = createContext<HTMLElement | null>(null);

/** 为 Bone-2D 内部 Tooltip 等 Portal 组件注入 `.bone2d-root` 容器节点。 */
export function Bone2dPortalProvider({ target, children }: { target: HTMLElement | null; children: ReactNode }) {
  return <PortalRootContext.Provider value={target}>{children}</PortalRootContext.Provider>;
}

/** 返回 Bone-2D 作用域 Portal 目标节点，优先落在 `.bone2d-root` 内避免丢失变量与样式。 */
export function useBone2dPortalRoot(): HTMLElement | null {
  const ctx = useContext(PortalRootContext);
  if (ctx) return ctx;
  if (typeof document === 'undefined') return null;
  return (document.querySelector('.bone2d-root') as HTMLElement | null) ?? document.body;
}
