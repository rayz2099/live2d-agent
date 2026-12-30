import { useEffect, useMemo, useState } from "react";
import { RotateCcw, Search, X } from "lucide-react";
import { Button } from "../../shared/ui/button";
import {
  KEYBINDING_DEFINITIONS,
  KEYBINDING_GROUPS,
  eventToBinding,
  findKeybindingConflicts,
  formatKeybinding,
  getKeybinding,
  isKeybindingCustomized,
  isMacOsPlatform,
  resetAllKeybindings,
  resetKeybinding,
  setKeybinding,
  useKeybindings,
  type KeybindingActionId,
  type KeybindingDefinition,
} from "./keybindings";

interface ConflictHint {
  actionId: KeybindingActionId;
  binding: string;
  targets: string[];
}

/**
 * 设置面板「快捷键」分区：
 * 支持按名称/键位即时检索、点击键帽录制改键、同作用域冲突校验与单项/全部恢复默认。
 */
export function KeybindingsTab() {
  const overrides = useKeybindings();
  const isMac = useMemo(() => isMacOsPlatform(), []);
  const [query, setQuery] = useState("");
  const [recordingId, setRecordingId] = useState<KeybindingActionId | null>(null);
  const [conflict, setConflict] = useState<ConflictHint | null>(null);

  const customizedCount = Object.keys(overrides).length;

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === "Escape") {
        setRecordingId(null);
        setConflict(null);
        return;
      }

      const binding = eventToBinding(e);
      if (!binding) return;

      const clashes = findKeybindingConflicts(recordingId, binding, overrides);
      if (clashes.length > 0) {
        setConflict({
          actionId: recordingId,
          binding,
          targets: clashes.map((c) => c.label),
        });
        return;
      }

      const res = setKeybinding(recordingId, binding);
      if (res.ok) {
        setRecordingId(null);
        setConflict(null);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingId, overrides]);

  const groupedItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return KEYBINDING_GROUPS.map((group) => {
      const items = KEYBINDING_DEFINITIONS.filter((def) => {
        if (def.scope !== group.scope) return false;
        if (!q) return true;
        const binding = getKeybinding(def.id, overrides);
        const formatted = formatKeybinding(binding, isMac).toLowerCase();
        return (
          def.label.toLowerCase().includes(q) ||
          binding.toLowerCase().includes(q) ||
          formatted.includes(q) ||
          group.title.toLowerCase().includes(q)
        );
      });
      return { ...group, items };
    }).filter((g) => g.items.length > 0);
  }, [query, overrides, isMac]);

  function handleStartRecord(def: KeybindingDefinition) {
    setConflict(null);
    setRecordingId((prev) => (prev === def.id ? null : def.id));
  }

  function handleResetOne(actionId: KeybindingActionId) {
    resetKeybinding(actionId);
    if (recordingId === actionId) setRecordingId(null);
    if (conflict?.actionId === actionId) setConflict(null);
  }

  function handleResetAll() {
    resetAllKeybindings();
    setRecordingId(null);
    setConflict(null);
  }

  return (
    <div className="grid gap-3.5 text-xs">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索快捷键或动作…"
            aria-label="搜索快捷键"
            className="h-8 w-full rounded-lg border border-border bg-surface/60 pr-7 pl-8 text-xs text-foreground placeholder:text-subtle outline-none transition-colors focus:border-primary/60 focus:bg-background"
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
              className="absolute top-1/2 right-2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          disabled={customizedCount === 0}
          onClick={handleResetAll}
          className="h-8 shrink-0 gap-1.5 px-2.5 text-[11.5px]"
        >
          <RotateCcw className="h-3 w-3" />
          恢复默认
        </Button>
      </div>

      {groupedItems.length === 0 ? (
        <div className="rounded-xl border border-border bg-surface/40 px-4 py-8 text-center text-xs text-muted">
          没有匹配的快捷键
        </div>
      ) : (
        groupedItems.map((group) => (
          <section key={group.scope} className="rounded-xl border border-border bg-surface/60 p-3">
            <div className="mb-2 flex items-center justify-between px-1">
              <h4 className="m-0 text-[12px] font-semibold text-foreground">{group.title}</h4>
              <span className="font-mono text-[10.5px] text-subtle">{group.items.length}</span>
            </div>

            <div className="grid gap-1">
              {group.items.map((def) => {
                const binding = getKeybinding(def.id, overrides);
                const customized = isKeybindingCustomized(def.id, overrides);
                const isRecording = recordingId === def.id;
                const rowConflict = conflict?.actionId === def.id ? conflict : null;

                return (
                  <div key={def.id} className="rounded-lg border border-border/80 bg-background px-3 py-1.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="min-w-0 truncate text-[12px] text-foreground">{def.label}</span>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {customized && (
                          <button
                            type="button"
                            aria-label={`恢复默认：${def.label}`}
                            title="恢复默认"
                            onClick={() => handleResetOne(def.id)}
                            className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <RotateCcw className="h-3 w-3" />
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`keybinding-pill-${def.id}`}
                          data-recording={isRecording ? "true" : undefined}
                          aria-label={`${def.label} 快捷键`}
                          aria-pressed={isRecording}
                          onClick={() => handleStartRecord(def)}
                          className={`inline-flex h-6 min-w-[44px] items-center justify-center rounded-md border px-2 font-mono text-[11px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                            isRecording
                              ? "border-primary bg-primary-soft text-primary-ink ring-2 ring-primary/25"
                              : customized
                                ? "border-primary/40 bg-primary-soft/50 text-primary-ink hover:border-primary/70"
                                : "border-border bg-secondary/70 text-foreground hover:border-primary/50 hover:bg-accent"
                          }`}
                        >
                          {isRecording ? "请按键…" : formatKeybinding(binding, isMac)}
                        </button>
                      </div>
                    </div>

                    {rowConflict && (
                      <div
                        role="alert"
                        className="mt-1.5 rounded-md bg-danger-soft/80 px-2 py-1 text-[11px] text-danger"
                      >
                        {formatKeybinding(rowConflict.binding, isMac)} 与「{rowConflict.targets.join("、")}」冲突
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
