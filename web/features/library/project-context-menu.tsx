import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { ProjectSummary } from "./model";

const MENU_MARGIN = 8;

type MenuItemDef =
  | { id: string; kind: "separator" }
  | {
      id: string;
      kind: "action";
      label: string;
      danger?: boolean;
      disabled?: boolean;
      title?: string;
      onSelect(): void;
    };

export interface ProjectContextMenuProps {
  project: ProjectSummary;
  trashed: boolean;
  x: number;
  y: number;
  isDesktop: boolean;
  onClose(): void;
  onOpen(project: ProjectSummary): void;
  onOpenNewWindow(project: ProjectSummary): void;
  onViewExports(project: ProjectSummary): void;
  onCopy(project: ProjectSummary): void;
  onRename(project: ProjectSummary): void;
  onTrash(project: ProjectSummary): void;
  onRestore(project: ProjectSummary): void;
  onPermanentDelete?(project: ProjectSummary): void;
}

/**
 * 左侧项目列表卡片的原生感右键菜单：
 * 集中收纳打开、导出、复制、重命名与回收站管理动作，避免右侧详情栏堆叠冗余按钮。
 */
export function ProjectContextMenu({
  project,
  trashed,
  x,
  y,
  isDesktop,
  onClose,
  onOpen,
  onOpenNewWindow,
  onViewExports,
  onCopy,
  onRename,
  onTrash,
  onRestore,
  onPermanentDelete,
}: ProjectContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // 渲染后按实际尺寸与视口边界钳位，优先取 clientWidth/clientHeight 排除 Windows 经典滚动条占位宽度，避免贴边裁切。
  useLayoutEffect(() => {
    const el = menuRef.current;
    const docW = typeof document !== "undefined" ? document.documentElement?.clientWidth || 0 : 0;
    const docH = typeof document !== "undefined" ? document.documentElement?.clientHeight || 0 : 0;
    const vw = docW > 0 && window.innerWidth > 0 ? Math.min(window.innerWidth, docW) : (window.innerWidth || docW || 1280);
    const vh = docH > 0 && window.innerHeight > 0 ? Math.min(window.innerHeight, docH) : (window.innerHeight || docH || 720);
    const rect = el ? el.getBoundingClientRect() : { width: 196, height: 220 };
    const width = rect.width || 196;
    const height = rect.height || 220;
    const maxLeft = Math.max(MENU_MARGIN, vw - width - MENU_MARGIN);
    const maxTop = Math.max(MENU_MARGIN, vh - height - MENU_MARGIN);
    const left = Math.min(Math.max(x, MENU_MARGIN), maxLeft);
    const top = Math.min(Math.max(y, MENU_MARGIN), maxTop);
    setPos({ left, top });
  }, [x, y, trashed, isDesktop]);

  // 点击菜单外部、按 Escape、窗口失焦/缩放或列表滚动时立即收起，保持原生菜单交互直觉。
  useEffect(() => {
    const onPointerDown = (ev: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  const hasExport = Boolean(project.lastExportAt);
  const items: MenuItemDef[] = trashed
    ? [
        {
          id: "restore",
          kind: "action",
          label: "恢复项目",
          onSelect: () => onRestore(project),
        },
        {
          id: "permanent-delete",
          kind: "action",
          label: "永久删除",
          danger: true,
          disabled: !onPermanentDelete,
          title: onPermanentDelete ? undefined : "当前版本暂不支持永久删除，工程文件保留在回收站中",
          onSelect: () => onPermanentDelete?.(project),
        },
      ]
    : [
        {
          id: "open",
          kind: "action",
          label: "打开项目",
          onSelect: () => onOpen(project),
        },
        ...(isDesktop
          ? [
              {
                id: "open-new-window",
                kind: "action" as const,
                label: "在新窗口打开",
                onSelect: () => onOpenNewWindow(project),
              },
            ]
          : []),
        {
          id: "view-exports",
          kind: "action",
          label: "查看最后导出",
          disabled: !hasExport,
          title: hasExport ? undefined : "该项目尚无导出记录",
          onSelect: () => onViewExports(project),
        },
        { id: "sep-1", kind: "separator" },
        {
          id: "copy",
          kind: "action",
          label: "复制项目",
          onSelect: () => onCopy(project),
        },
        {
          id: "rename",
          kind: "action",
          label: "重命名",
          onSelect: () => onRename(project),
        },
        { id: "sep-2", kind: "separator" },
        {
          id: "trash",
          kind: "action",
          label: "移入回收站",
          danger: true,
          onSelect: () => onTrash(project),
        },
      ];

  // portal 挂载在 document.body（#root 外），须显式声明主题作用域、字体栈与无 UA 边框按钮样式，兼顾 Windows 深浅色与高 DPI。
  const menuStyle = {
    left: `${pos.left}px`,
    top: `${pos.top}px`,
    WebkitAppRegion: "no-drag",
  } as CSSProperties;

  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`项目「${project.name}」快捷操作`}
      data-testid="project-context-menu"
      data-portal-ui="true"
      data-theme-scope="dashboard"
      data-no-drag="true"
      style={menuStyle}
      onContextMenu={(ev) => ev.preventDefault()}
      className="fixed z-50 box-border min-w-[184px] rounded-xl border border-border bg-background/95 p-1 font-sans text-foreground shadow-[0_12px_32px_rgba(15,23,42,0.14),0_2px_6px_rgba(15,23,42,0.06)] backdrop-blur-md select-none"
    >
      {items.map((item) => {
        if (item.kind === "separator") {
          return <div key={item.id} role="separator" className="my-1 h-px border-0 bg-border" />;
        }
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            title={item.title}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
            className={`box-border flex w-full cursor-pointer appearance-none items-center justify-between gap-3 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left font-sans text-[12.5px] leading-snug outline-none transition-colors focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent ${
              item.danger
                ? "text-danger hover:bg-danger-soft focus-visible:bg-danger-soft"
                : "text-foreground hover:bg-accent focus-visible:bg-accent"
            }`}
          >
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );

  return typeof document !== "undefined" && document.body ? createPortal(menuNode, document.body) : menuNode;
}
