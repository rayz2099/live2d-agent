import { useState } from "react";
import { Check, Copy, Terminal } from "lucide-react";
import type { ImageProviderApi } from "../../../src/config";
import type { AcceleratorConfig } from "../../../src/decompose/types";
import {
  IMAGE_API_DEFAULTS,
  createDefaultImageConfig,
  switchImageConfigApi,
} from "../../../src/settings/image-defaults";
import type {
  EffectiveAcceleratorView,
  EffectiveDecomposeImageView,
  EffectiveSpineMcpView,
  UserAgentMcpServer,
  UserProviderImageConfig,
  UserSpineMcpConfig,
} from "../../../src/settings/types";
import { Button } from "../../shared/ui/button";
import { copyTextSafe } from "./desktop-bridge";

/** 构造 Codex CLI / `~/.codex/config.toml` 可直接粘贴的 Streamable HTTP 配置片段。 */
function buildCodexTomlSnippet(mcpUrl: string): string {
  return `[mcp_servers.live2d_agent]\nurl = "${mcpUrl}"`;
}

/** 构造 Claude Code / Cursor 等通用客户端支持的 Streamable HTTP MCP JSON 配置。 */
function buildGenericMcpJsonSnippet(mcpUrl: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        "sekilive": {
          type: "http",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
}

/** MCP 与本地 Agent 配置页：顶部提供本机 Codex / Claude Code 一键接入，下方保留外部拆图与 Spine MCP 配置。 */
export function McpTab({
  mcpUrl,
  isDesktopMode,
  agentServers,
  effectiveAccelerators,
  userAccelerators,
  decomposeImage,
  effectiveDecomposeImage,
  effectiveSpine,
  hasUserSpineOverride,
  onChangeAgentServers,
  onChangeAccelerator,
  onDeleteAccelerator,
  onChangeDecomposeImage,
  onChangeSpine,
  onResetSpine,
}: {
  mcpUrl?: string;
  isDesktopMode?: boolean;
  agentServers: UserAgentMcpServer[];
  effectiveAccelerators: Record<string, EffectiveAcceleratorView>;
  userAccelerators: Record<string, AcceleratorConfig>;
  decomposeImage?: UserProviderImageConfig | null;
  effectiveDecomposeImage?: EffectiveDecomposeImageView;
  effectiveSpine: EffectiveSpineMcpView | null;
  hasUserSpineOverride: boolean;
  onChangeAgentServers(next: UserAgentMcpServer[]): void;
  onChangeAccelerator(name: string, next: AcceleratorConfig): void;
  onDeleteAccelerator(name: string): void;
  onChangeDecomposeImage(next: UserProviderImageConfig | null | undefined): void;
  onChangeSpine(next: UserSpineMcpConfig | null): void;
  onResetSpine(): void;
}) {
  const [newAccName, setNewAccName] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const resolvedMcpUrl =
    mcpUrl ||
    (typeof window !== "undefined" && window.location?.origin
      ? `${window.location.origin}/mcp`
      : "http://127.0.0.1:10800/mcp");

  async function handleCopy(key: string, text: string) {
    const ok = await copyTextSafe(text);
    if (!ok) return;
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
  }

  return (
    <div className="grid min-h-0 flex-1 gap-3.5 overflow-auto pr-1 text-xs">
      <section className="grid gap-2.5 rounded-xl border border-primary/20 bg-primary-soft/35 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <Terminal className="h-3.5 w-3.5" />
            </span>
            <span className="text-[13px] font-semibold text-foreground">
              本地 Agent（Codex / Claude Code）
            </span>
          </div>
          <span className="rounded-full bg-success-soft px-2 py-0.5 text-[10.5px] font-medium text-success">
            {isDesktopMode ? "本机免鉴权" : "Streamable HTTP"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background px-3 py-1.5">
          <span className="text-[11px] text-muted">MCP 地址</span>
          <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-medium text-foreground">
            {resolvedMcpUrl}
          </code>
          <Button
            type="button"
            variant="ghost"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => void handleCopy("url", resolvedMcpUrl)}
          >
            {copiedKey === "url" ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
            {copiedKey === "url" ? "已复制" : "复制地址"}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-7 gap-1.5 bg-background px-2.5 text-[11px]"
            onClick={() => void handleCopy("codex", buildCodexTomlSnippet(resolvedMcpUrl))}
          >
            {copiedKey === "codex" ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
            {copiedKey === "codex" ? "已复制 Codex TOML" : "一键复制 Codex CLI / TOML 配置"}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="h-7 gap-1.5 bg-background px-2.5 text-[11px]"
            onClick={() => void handleCopy("json", buildGenericMcpJsonSnippet(resolvedMcpUrl))}
          >
            {copiedKey === "json" ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
            {copiedKey === "json" ? "已复制通用 MCP JSON" : "一键复制通用 Streamable HTTP MCP JSON"}
          </Button>
        </div>
      </section>

      <section className="grid gap-2 rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="font-semibold text-foreground">外部 Agent MCP</div>
          <Button
            type="button"
            variant="outline"
            className="h-7 px-2.5 text-[11px]"
            onClick={() => {
              const id = `mcp-${agentServers.length + 1}`;
              onChangeAgentServers([
                ...agentServers,
                { id, name: id, enabled: true, url: "http://127.0.0.1:10900/mcp", timeoutSec: 120 },
              ]);
            }}
          >
            + 添加 Agent MCP
          </Button>
        </div>

        {agentServers.length === 0 ? (
          <div className="py-1 text-[11px] text-subtle">未配置</div>
        ) : (
          <div className="grid gap-2">
            {agentServers.map((srv, idx) => (
              <div key={idx} className="grid gap-2 rounded-lg border border-border bg-background p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="flex cursor-pointer items-center gap-1.5 font-medium text-foreground">
                    <input
                      type="checkbox"
                      checked={srv.enabled}
                      onChange={(e) =>
                        onChangeAgentServers(
                          agentServers.map((item, i) => (i === idx ? { ...item, enabled: e.target.checked } : item)),
                        )
                      }
                    />
                    <span>启用</span>
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-6 px-2 text-[11px] text-danger"
                    onClick={() => onChangeAgentServers(agentServers.filter((_, i) => i !== idx))}
                  >
                    删除
                  </Button>
                </div>
                <div className="grid grid-cols-3 gap-2 max-[640px]:grid-cols-1">
                  <label className="grid gap-1 text-[11px] text-muted">
                    <span>名称 (name)</span>
                    <input
                      className="h-7 rounded border border-border-strong bg-surface px-2 font-mono text-foreground"
                      value={srv.name}
                      onChange={(e) =>
                        onChangeAgentServers(
                          agentServers.map((item, i) =>
                            i === idx ? { ...item, id: e.target.value, name: e.target.value } : item,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="col-span-2 grid gap-1 text-[11px] text-muted max-[640px]:col-span-1">
                    <span>Streamable HTTP URL</span>
                    <input
                      className="h-7 rounded border border-border-strong bg-surface px-2 font-mono text-foreground"
                      value={srv.url}
                      onChange={(e) =>
                        onChangeAgentServers(
                          agentServers.map((item, i) => (i === idx ? { ...item, url: e.target.value } : item)),
                        )
                      }
                    />
                  </label>
                  <label className="grid gap-1 text-[11px] text-muted">
                    <span>超时（秒）</span>
                    <input
                      type="number"
                      min={5}
                      className="h-7 rounded border border-border-strong bg-surface px-2 font-mono text-foreground"
                      value={srv.timeoutSec ?? 120}
                      onChange={(e) =>
                        onChangeAgentServers(
                          agentServers.map((item, i) =>
                            i === idx ? { ...item, timeoutSec: Number(e.target.value) || 120 } : item,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="col-span-2 grid gap-1 text-[11px] text-muted max-[640px]:col-span-1">
                    <span>说明（可选）</span>
                    <input
                      className="h-7 rounded border border-border-strong bg-surface px-2 text-foreground"
                      value={srv.description ?? ""}
                      onChange={(e) =>
                        onChangeAgentServers(
                          agentServers.map((item, i) =>
                            i === idx ? { ...item, description: e.target.value || undefined } : item,
                          ),
                        )
                      }
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="grid gap-2 rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="font-semibold text-foreground">拆图生图引擎</div>
            {decomposeImage === null ? (
              <span
                className="text-[11px] text-subtle"
                data-testid="decompose-image-default-summary"
              >
                已禁用（点击「恢复自动识别」或「自定义覆盖」重新启用）
              </span>
            ) : !decomposeImage ? (
              <span
                className={
                  effectiveDecomposeImage
                    ? effectiveDecomposeImage.source === "auto-provider"
                      ? "font-mono text-[11px] text-success"
                      : "font-mono text-[11px] text-muted"
                    : "text-[11px] text-warning"
                }
                data-testid="decompose-image-default-summary"
              >
                {effectiveDecomposeImage
                  ? effectiveDecomposeImage.source === "auto-provider"
                    ? `自动识别自网关「${effectiveDecomposeImage.detectedFromProviderLabel || effectiveDecomposeImage.detectedFromProviderId || "未知"}」：${effectiveDecomposeImage.api} · ${effectiveDecomposeImage.model}${effectiveDecomposeImage.baseUrl ? ` (${effectiveDecomposeImage.baseUrl})` : ""}`
                    : `继承：${effectiveDecomposeImage.api} · ${effectiveDecomposeImage.model}`
                  : "未配置（点击「自定义覆盖」并填写 API Key 后启用）"}
              </span>
            ) : null}
          </div>
          {decomposeImage ? (
            <Button
              type="button"
              variant="ghost"
              className="h-7 px-2 text-[11px] text-danger"
              onClick={() => onChangeDecomposeImage(undefined)}
            >
              恢复继承
            </Button>
          ) : decomposeImage === null ? (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                className="h-7 px-2 text-[11px]"
                onClick={() => onChangeDecomposeImage(undefined)}
              >
                恢复自动识别
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-7 px-2.5 text-[11px]"
                onClick={() => onChangeDecomposeImage(createDefaultImageConfig())}
              >
                自定义覆盖
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              {effectiveDecomposeImage?.source === "auto-provider" && (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-7 px-2 text-[11px] text-danger"
                  onClick={() => onChangeDecomposeImage(null)}
                >
                  禁用
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                className="h-7 px-2.5 text-[11px]"
                onClick={() =>
                  onChangeDecomposeImage(
                    effectiveDecomposeImage?.source === "auto-provider"
                      ? {
                          api: effectiveDecomposeImage.api,
                          model: effectiveDecomposeImage.model,
                          ...(effectiveDecomposeImage.baseUrl ? { baseUrl: effectiveDecomposeImage.baseUrl } : {}),
                          ...(effectiveDecomposeImage.apiRevision
                            ? { apiRevision: effectiveDecomposeImage.apiRevision }
                            : {}),
                        }
                      : createDefaultImageConfig(),
                  )
                }
              >
                自定义覆盖
              </Button>
            </div>
          )}
        </div>
        {decomposeImage && (
          <div className="grid grid-cols-2 gap-2 max-[640px]:grid-cols-1">
            <label className="grid gap-1 text-[11px] text-muted">
              <span>协议 (api)</span>
              <select
                className="h-7 rounded border border-border-strong bg-background px-2 font-mono text-foreground"
                value={decomposeImage.api}
                onChange={(e) =>
                  onChangeDecomposeImage(
                    switchImageConfigApi(decomposeImage, e.target.value as ImageProviderApi),
                  )
                }
              >
                <option value="gemini-interactions">{IMAGE_API_DEFAULTS["gemini-interactions"].label}</option>
                <option value="gemini-native">{IMAGE_API_DEFAULTS["gemini-native"].label}</option>
                <option value="openai-images">{IMAGE_API_DEFAULTS["openai-images"].label}</option>
              </select>
            </label>
            <label className="grid gap-1 text-[11px] text-muted">
              <span>模型 (model)</span>
              <input
                placeholder={IMAGE_API_DEFAULTS[decomposeImage.api].modelPlaceholder}
                className="h-7 rounded border border-border-strong bg-background px-2 font-mono text-foreground"
                value={decomposeImage.model}
                onChange={(e) => onChangeDecomposeImage({ ...decomposeImage, model: e.target.value })}
              />
            </label>
            <label className="grid gap-1 text-[11px] text-muted">
              <span>Base URL（可选）</span>
              <input
                placeholder="留空则继承当前模型网关"
                className="h-7 rounded border border-border-strong bg-background px-2 font-mono text-foreground"
                value={decomposeImage.baseUrl ?? ""}
                onChange={(e) =>
                  onChangeDecomposeImage({ ...decomposeImage, baseUrl: e.target.value || undefined })
                }
              />
            </label>
            <label className="grid gap-1 text-[11px] text-muted">
              <span>API Key（可选，留空继承）</span>
              <input
                type="password"
                placeholder="留空则继承当前默认密钥"
                className="h-7 rounded border border-border-strong bg-background px-2 font-mono text-foreground"
                value={decomposeImage.apiKey ?? ""}
                onChange={(e) =>
                  onChangeDecomposeImage({ ...decomposeImage, apiKey: e.target.value || undefined })
                }
              />
            </label>
            {decomposeImage.api === "gemini-interactions" && (
              <label className="col-span-2 grid gap-1 text-[11px] text-muted max-[640px]:col-span-1">
                <span>
                  API Revision（可选，默认 {IMAGE_API_DEFAULTS["gemini-interactions"].apiRevision}）
                </span>
                <input
                  placeholder={IMAGE_API_DEFAULTS["gemini-interactions"].apiRevision}
                  className="h-7 rounded border border-border-strong bg-background px-2 font-mono text-foreground"
                  value={decomposeImage.apiRevision ?? ""}
                  onChange={(e) =>
                    onChangeDecomposeImage({ ...decomposeImage, apiRevision: e.target.value || undefined })
                  }
                />
              </label>
            )}
          </div>
        )}
      </section>

      <section className="grid gap-2 rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold text-foreground">拆图加速器 MCP</div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              onClick={() =>
                onChangeAccelerator("local_decompose", {
                  name: "local_decompose",
                  transport: "mcp-http",
                  url: "http://127.0.0.1:18420/mcp",
                  toolName: "decompose_layers",
                  engine: "ming-image",
                  timeoutMs: 600000,
                })
              }
            >
              + 本地模板
            </Button>
            <input
              placeholder="加速器 ID"
              className="h-7 w-32 rounded border border-border-strong bg-background px-2 font-mono text-[11px]"
              value={newAccName}
              onChange={(e) => setNewAccName(e.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              className="h-7 px-2.5 text-[11px]"
              onClick={() => {
                const name = newAccName.trim();
                if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name)) return;
                onChangeAccelerator(name, {
                  name,
                  transport: "mcp-http",
                  url: "http://127.0.0.1:18420/mcp",
                  toolName: "decompose_layers",
                  timeoutMs: 600000,
                });
                setNewAccName("");
              }}
            >
              + 添加
            </Button>
          </div>
        </div>

        {Object.keys(effectiveAccelerators).length === 0 ? (
          <div className="py-1 text-[11px] text-subtle">未配置</div>
        ) : (
          <div className="grid gap-2">
            {Object.values(effectiveAccelerators).map((acc) => (
              <div key={acc.name} className="grid gap-2 rounded-lg border border-border bg-background p-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <strong className="font-mono text-foreground">{acc.name}</strong>
                    <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted">{acc.source}</span>
                  </div>
                  {Object.hasOwn(userAccelerators, acc.name) && (
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-6 px-2 text-[11px] text-danger"
                      onClick={() => onDeleteAccelerator(acc.name)}
                    >
                      {acc.source === "override" ? "恢复系统预设" : "删除"}
                    </Button>
                  )}
                </div>
                <div className="grid grid-cols-4 gap-2 max-[640px]:grid-cols-1">
                  <label className="col-span-2 grid gap-1 text-[11px] text-muted max-[640px]:col-span-1">
                    <span>URL</span>
                    <input
                      className="h-7 rounded border border-border-strong bg-surface px-2 font-mono text-foreground"
                      value={acc.url}
                      onChange={(e) => {
                        const { source: _s, ...plain } = acc;
                        onChangeAccelerator(acc.name, { ...plain, url: e.target.value });
                      }}
                    />
                  </label>
                  <label className="grid gap-1 text-[11px] text-muted">
                    <span>默认引擎 (engine)</span>
                    <input
                      placeholder="ming-image"
                      className="h-7 rounded border border-border-strong bg-surface px-2 font-mono text-foreground"
                      value={acc.engine ?? ""}
                      onChange={(e) => {
                        const { source: _s, ...plain } = acc;
                        onChangeAccelerator(acc.name, { ...plain, engine: e.target.value || undefined });
                      }}
                    />
                  </label>
                  <label className="grid gap-1 text-[11px] text-muted">
                    <span>Tool Name</span>
                    <input
                      className="h-7 rounded border border-border-strong bg-surface px-2 font-mono text-foreground"
                      value={acc.toolName ?? ""}
                      onChange={(e) => {
                        const { source: _s, ...plain } = acc;
                        onChangeAccelerator(acc.name, { ...plain, toolName: e.target.value || undefined });
                      }}
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="grid gap-2 rounded-xl border border-border bg-surface/60 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="font-semibold text-foreground">Spine 只读探测 MCP</div>
          <div className="flex items-center gap-2">
            {hasUserSpineOverride && (
              <Button type="button" variant="ghost" className="h-6 px-2 text-[11px]" onClick={onResetSpine}>
                恢复默认
              </Button>
            )}
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                checked={Boolean(effectiveSpine?.enabled)}
                onChange={(e) => {
                  if (!e.target.checked) {
                    onChangeSpine(
                      effectiveSpine
                        ? {
                            enabled: false,
                            endpoint: effectiveSpine.endpoint,
                            targetVersion: "4.2",
                            timeoutMs: effectiveSpine.timeoutMs,
                          }
                        : null,
                    );
                  } else {
                    onChangeSpine({
                      enabled: true,
                      endpoint: effectiveSpine?.endpoint || "http://127.0.0.1:10801/mcp",
                      targetVersion: "4.2",
                      timeoutMs: effectiveSpine?.timeoutMs || 15000,
                    });
                  }
                }}
              />
              <span>启用</span>
            </label>
          </div>
        </div>
        {effectiveSpine?.enabled && (
          <div className="grid grid-cols-3 gap-2 max-[640px]:grid-cols-1">
            <label className="col-span-2 grid gap-1 text-[11px] text-muted max-[640px]:col-span-1">
              <span>Endpoint URL</span>
              <input
                className="h-7 rounded border border-border-strong bg-background px-2 font-mono text-foreground"
                value={effectiveSpine.endpoint}
                onChange={(e) =>
                  onChangeSpine({
                    enabled: true,
                    endpoint: e.target.value,
                    targetVersion: "4.2",
                    timeoutMs: effectiveSpine.timeoutMs,
                  })
                }
              />
            </label>
            <label className="grid gap-1 text-[11px] text-muted">
              <span>超时（ms）</span>
              <input
                type="number"
                min={1000}
                className="h-7 rounded border border-border-strong bg-background px-2 font-mono text-foreground"
                value={effectiveSpine.timeoutMs}
                onChange={(e) =>
                  onChangeSpine({
                    enabled: true,
                    endpoint: effectiveSpine.endpoint,
                    targetVersion: "4.2",
                    timeoutMs: Number(e.target.value) || 15000,
                  })
                }
              />
            </label>
          </div>
        )}
      </section>
    </div>
  );
}
