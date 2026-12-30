import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../shared/ui/button";

/** 工作台内联项目重命名控件；支持在菜单与侧栏摘要中原地编辑并就地呈现校验与服务端错误。 */
export function InlineProjectRename({
  name,
  triggerLabel = "重命名",
  inputLabel = "项目名称",
  prefixText,
  stopPropagation = false,
  compactTrigger = false,
  onSave,
}: {
  name: string;
  triggerLabel?: string;
  inputLabel?: string;
  prefixText?: string;
  stopPropagation?: boolean;
  compactTrigger?: boolean;
  onSave(nextName: string): Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!editing) setDraft(name);
  }, [name, editing]);

  const startEdit = () => {
    setDraft(name);
    setError("");
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setError("");
    setDraft(name);
  };

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed.length > 120) {
      setError("请输入 1~120 字的项目名称");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onSave(trimmed);
      setEditing(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const triggerCls = compactTrigger ? "h-5 shrink-0 px-1.5 text-[10px]" : "h-6 shrink-0 px-2 text-[11px]";

  const content = !editing ? (
    <div className="flex min-w-0 items-center justify-between gap-2">
      {prefixText ? (
        <span className="min-w-0 truncate text-[11px] text-muted" title={name}>
          {prefixText}
          {name}
        </span>
      ) : (
        <span className="min-w-0 truncate font-medium text-foreground" title={name}>
          {name}
        </span>
      )}
      <Button type="button" variant="outline" className={triggerCls} onClick={startEdit}>
        {triggerLabel}
      </Button>
    </div>
  ) : (
    <form className="flex flex-col gap-1" onSubmit={(ev) => void submit(ev)}>
      <div className="flex items-center gap-1">
        <input
          aria-label={inputLabel}
          className="h-7 min-w-0 flex-1 rounded border border-border-strong bg-surface px-2 text-xs text-foreground"
          maxLength={120}
          value={draft}
          disabled={busy}
          onChange={(ev) => setDraft(ev.target.value)}
        />
        <Button type="submit" className="h-7 shrink-0 px-2 text-[11px]" disabled={busy}>
          {busy ? "保存中…" : "保存"}
        </Button>
        <Button type="button" variant="ghost" className="h-7 shrink-0 px-2 text-[11px]" disabled={busy} onClick={cancelEdit}>
          取消
        </Button>
      </div>
      {error && (
        <p role="alert" className="m-0 text-[11px] text-danger">
          {error}
        </p>
      )}
    </form>
  );

  if (stopPropagation) {
    return <div onClick={(ev) => ev.stopPropagation()}>{content}</div>;
  }
  return content;
}
