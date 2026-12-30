import { rename, rm } from "node:fs/promises";
import { parseConfig, type AppConfig } from "../src/config";
import { DEFAULT_ACCELERATOR_TIMEOUT_MS, DEFAULT_TOOL_NAME } from "../src/decompose/mcp-accelerator";

const ACC_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type EnvMap = Record<string, string | undefined>;

/** 脱敏后的拆图加速器配置摘要，严禁包含任何 apiKey 或请求头凭据。 */
export interface SanitizedAcceleratorItem {
  name: string;
  transport: "mcp-http";
  url: string;
  toolName: string;
  engine?: string;
  category?: string;
  timeoutMs: number;
}

export interface UpsertAcceleratorSpec {
  name: string;
  url: string;
  toolName?: string;
  timeoutMs?: number;
}

interface YamlBlock {
  start: number;
  end: number;
  indent: number;
  inlineValue: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

/** 剥离行尾 YAML 注释，仅用于判断行内值是否为空映射 {} 或流式对象。 */
function stripInlineComment(rawVal: string): string {
  const idx = rawVal.indexOf("#");
  return (idx >= 0 ? rawVal.slice(0, idx) : rawVal).trim();
}

/** 在指定行区间与缩进层级查找 YAML 键块，边界严格停在最后一个子内容行，绝不吞并后续注释。 */
function findKeyBlock(
  lines: string[],
  start: number,
  end: number,
  targetIndent: number,
  keyName: string,
): YamlBlock | null {
  const keyRe = new RegExp(`^ {${targetIndent}}${escapeRegExp(keyName)}[ \\t]*:(.*)$`);
  for (let i = start; i < end; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = keyRe.exec(line);
    if (!match) continue;
    let lastContent = i;
    for (let j = i + 1; j < end; j++) {
      const nextLine = lines[j]!;
      const nextTrim = nextLine.trim();
      if (!nextTrim || nextTrim.startsWith("#")) continue;
      if (leadingSpaces(nextLine) <= targetIndent) break;
      lastContent = j;
    }
    const inlineValue = stripInlineComment(match[1] ?? "");
    return { start: i, end: lastContent + 1, indent: targetIndent, inlineValue };
  }
  return null;
}

/** 检测块内首个非注释子键的缩进宽度，保持与原 YAML 文件缩进风格一致。 */
function detectChildIndent(lines: string[], start: number, end: number, parentIndent: number): number | null {
  for (let i = start; i < end; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const ind = leadingSpaces(line);
    if (ind > parentIndent) return ind;
    break;
  }
  return null;
}

function hasChildContent(lines: string[], start: number, end: number, parentIndent: number): boolean {
  return detectChildIndent(lines, start, end, parentIndent) !== null;
}

/** 仅提取脱敏加速器摘要字段，绝不访问或输出任何密钥与请求头。 */
export function summarizeAccelerators(cfg: AppConfig): SanitizedAcceleratorItem[] {
  const map = cfg.decompose?.accelerators;
  if (!map) return [];
  const names = Object.keys(map).sort();
  return names.map((name) => {
    const acc = map[name]!;
    return {
      name: acc.name,
      transport: acc.transport,
      url: acc.url,
      toolName: acc.toolName ?? DEFAULT_TOOL_NAME,
      ...(acc.engine ? { engine: acc.engine } : {}),
      ...(acc.category ? { category: acc.category } : {}),
      timeoutMs: acc.timeoutMs ?? DEFAULT_ACCELERATOR_TIMEOUT_MS,
    };
  });
}

function assertValidAccName(raw: string): string {
  const name = raw.trim();
  if (!ACC_NAME_RE.test(name)) {
    throw new Error(`非法的加速器名称 "${raw}"（仅允许字母/数字开头，含字母、数字、._-，最长 64 字符）`);
  }
  return name;
}

function assertValidAccUrl(raw: string): string {
  const url = raw.trim();
  if (!url || /[\r\n\s#]/.test(url)) {
    throw new Error(`非法的加速器 URL "${raw}"（不得包含空白、换行或 #）`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`非法的加速器 URL "${raw}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`加速器 URL 仅支持 http/https 协议: ${url}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("加速器 URL 禁止内嵌用户名或密码，请通过 headers 环境变量配置鉴权");
  }
  return url;
}

function assertValidToolName(raw: string): string {
  const toolName = raw.trim();
  if (!TOOL_NAME_RE.test(toolName)) {
    throw new Error(`非法的工具名 "${raw}"（仅允许字母/数字开头，含字母、数字、._-）`);
  }
  return toolName;
}

function assertValidTimeoutMs(raw: number): number {
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error(`timeoutMs 必须是正整数（当前 ${String(raw)}）`);
  }
  return raw;
}

function splitYamlLines(rawYaml: string): { lines: string[]; eol: string; trailingNewline: boolean } {
  const eol = rawYaml.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = rawYaml.endsWith("\n");
  const body = trailingNewline ? rawYaml.slice(0, rawYaml.endsWith("\r\n") ? -2 : -1) : rawYaml;
  const lines = body.length === 0 ? [] : body.split(/\r?\n/);
  return { lines, eol, trailingNewline };
}

function joinYamlLines(lines: string[], eol: string, trailingNewline: boolean): string {
  const joined = lines.join(eol);
  return trailingNewline || joined.length > 0 ? `${joined}${eol}` : "";
}

/** 读取并输出 YAML 中已配置的全部拆图加速器脱敏摘要。 */
export function listAcceleratorsFromYaml(
  rawYaml: string,
  cfgPath: string,
  env: EnvMap = process.env,
): SanitizedAcceleratorItem[] {
  const cfg = parseConfig(rawYaml, cfgPath, env);
  return summarizeAccelerators(cfg);
}

/** 在原 YAML 文本中精确新增或更新单个 decompose.accelerators.<name> 条目，保持其余行与注释原样不动。 */
export function upsertAcceleratorInYaml(
  rawYaml: string,
  cfgPath: string,
  spec: UpsertAcceleratorSpec,
  env: EnvMap = process.env,
): { yaml: string; list: SanitizedAcceleratorItem[] } {
  const name = assertValidAccName(spec.name);
  const url = assertValidAccUrl(spec.url);
  const explicitTool = spec.toolName !== undefined ? assertValidToolName(spec.toolName) : undefined;
  const explicitTimeout = spec.timeoutMs !== undefined ? assertValidTimeoutMs(spec.timeoutMs) : undefined;

  const existingCfg = parseConfig(rawYaml, cfgPath, env);
  const prevAcc = existingCfg.decompose?.accelerators?.[name];
  const resolvedTool = explicitTool ?? prevAcc?.toolName ?? DEFAULT_TOOL_NAME;
  const resolvedTimeout = explicitTimeout ?? prevAcc?.timeoutMs ?? DEFAULT_ACCELERATOR_TIMEOUT_MS;

  const { lines, eol, trailingNewline } = splitYamlLines(rawYaml);
  const decBlock = findKeyBlock(lines, 0, lines.length, 0, "decompose");

  const makeEntryLines = (entryIndent: number, preservedExtra: string[]): string[] => {
    const padEntry = " ".repeat(entryIndent);
    const padField = " ".repeat(entryIndent + 2);
    return [
      `${padEntry}${name}:`,
      `${padField}transport: mcp-http`,
      `${padField}url: ${url}`,
      `${padField}toolName: ${resolvedTool}`,
      ...preservedExtra,
      `${padField}timeoutMs: ${resolvedTimeout}`,
    ];
  };

  if (!decBlock) {
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
    if (lines.length > 0) lines.push("");
    lines.push("decompose:", "  accelerators:", ...makeEntryLines(4, []));
  } else if (decBlock.inlineValue === "{}") {
    lines.splice(decBlock.start, 1, "decompose:", "  accelerators:", ...makeEntryLines(4, []));
  } else if (decBlock.inlineValue.startsWith("{")) {
    throw new Error(`${cfgPath} 中的 decompose 使用单行流式对象，请先展开为多行块格式后再使用 manage-accelerator`);
  } else {
    const accIndent = detectChildIndent(lines, decBlock.start + 1, decBlock.end, 0) ?? 2;
    const accBlock = findKeyBlock(lines, decBlock.start + 1, decBlock.end, accIndent, "accelerators");
    if (!accBlock) {
      const accHeader = `${" ".repeat(accIndent)}accelerators:`;
      lines.splice(decBlock.end, 0, accHeader, ...makeEntryLines(accIndent + 2, []));
    } else if (accBlock.inlineValue === "{}") {
      const accHeader = `${" ".repeat(accBlock.indent)}accelerators:`;
      lines.splice(accBlock.start, 1, accHeader, ...makeEntryLines(accBlock.indent + 2, []));
    } else if (accBlock.inlineValue.startsWith("{")) {
      throw new Error(
        `${cfgPath} 中的 decompose.accelerators 使用单行流式对象，请先展开为多行块格式后再使用 manage-accelerator`,
      );
    } else {
      const entryIndent = detectChildIndent(lines, accBlock.start + 1, accBlock.end, accBlock.indent) ?? accBlock.indent + 2;
      const entryBlock = findKeyBlock(lines, accBlock.start + 1, accBlock.end, entryIndent, name);
      if (entryBlock) {
        let preservedExtra: string[] = [];
        if (!entryBlock.inlineValue.startsWith("{")) {
          const fieldIndent = detectChildIndent(lines, entryBlock.start + 1, entryBlock.end, entryIndent) ?? entryIndent + 2;
          for (const fieldKey of ["enabled", "engine", "category", "headers"]) {
            const fBlock = findKeyBlock(lines, entryBlock.start + 1, entryBlock.end, fieldIndent, fieldKey);
            if (!fBlock) continue;
            // 原样保留已配置的 engine/category/headers 块，确保更新 URL 不丢鉴权与默认引擎。
            const reindent = entryIndent + 2 - fieldIndent;
            const rawSlice = lines.slice(fBlock.start, fBlock.end);
            const adjusted =
              reindent === 0
                ? rawSlice
                : rawSlice.map((ln) => (reindent > 0 ? `${" ".repeat(reindent)}${ln}` : ln.slice(-reindent)));
            preservedExtra.push(...adjusted);
          }
        }
        const replacement = makeEntryLines(entryIndent, preservedExtra);
        lines.splice(entryBlock.start, entryBlock.end - entryBlock.start, ...replacement);
      } else {
        const addition = makeEntryLines(entryIndent, []);
        lines.splice(accBlock.end, 0, ...addition);
      }
    }
  }

  const updatedYaml = joinYamlLines(lines, eol, trailingNewline);
  const nextCfg = parseConfig(updatedYaml, cfgPath, env);
  return { yaml: updatedYaml, list: summarizeAccelerators(nextCfg) };
}

/** 从原 YAML 文本中精确移除单个 decompose.accelerators.<name> 条目，必要时清理空父块并通过 parseConfig 校验。 */
export function removeAcceleratorInYaml(
  rawYaml: string,
  cfgPath: string,
  rawName: string,
  env: EnvMap = process.env,
): { yaml: string; list: SanitizedAcceleratorItem[] } {
  const name = assertValidAccName(rawName);
  const { lines, eol, trailingNewline } = splitYamlLines(rawYaml);
  const decBlock = findKeyBlock(lines, 0, lines.length, 0, "decompose");
  if (!decBlock) {
    throw new Error(`配置中未找到拆图加速器 "${name}"`);
  }
  const accIndent = detectChildIndent(lines, decBlock.start + 1, decBlock.end, 0);
  const accBlock = accIndent !== null ? findKeyBlock(lines, decBlock.start + 1, decBlock.end, accIndent, "accelerators") : null;
  if (!accBlock) {
    throw new Error(`配置中未找到拆图加速器 "${name}"`);
  }
  if (accBlock.inlineValue.startsWith("{")) {
    throw new Error(`${cfgPath} 中的 decompose.accelerators 使用单行流式对象，请先展开为多行块格式后再移除`);
  }
  const entryIndent = detectChildIndent(lines, accBlock.start + 1, accBlock.end, accBlock.indent);
  const entryBlock =
    entryIndent !== null ? findKeyBlock(lines, accBlock.start + 1, accBlock.end, entryIndent, name) : null;
  if (!entryBlock) {
    throw new Error(`配置中未找到拆图加速器 "${name}"`);
  }

  const removedLen = entryBlock.end - entryBlock.start;
  lines.splice(entryBlock.start, removedLen);
  const newAccEnd = accBlock.end - removedLen;
  let newDecEnd = decBlock.end - removedLen;

  // 移除最后一个加速器时同步清理空 accelerators / decompose 块，避免 YAML 解析成 null 触发 ConfigError
  if (!hasChildContent(lines, accBlock.start + 1, newAccEnd, accBlock.indent)) {
    const accSpan = newAccEnd - accBlock.start;
    lines.splice(accBlock.start, accSpan);
    newDecEnd -= accSpan;
    if (!hasChildContent(lines, decBlock.start + 1, newDecEnd, 0)) {
      const decSpan = newDecEnd - decBlock.start;
      lines.splice(decBlock.start, decSpan);
      if (decBlock.start > 0 && lines[decBlock.start - 1]?.trim() === "" && (lines[decBlock.start]?.trim() ?? "") === "") {
        lines.splice(decBlock.start - 1, 1);
      }
    }
  }

  const updatedYaml = joinYamlLines(lines, eol, trailingNewline);
  const nextCfg = parseConfig(updatedYaml, cfgPath, env);
  return { yaml: updatedYaml, list: summarizeAccelerators(nextCfg) };
}

/** 在原 YAML 文本中切换指定拆图加速器的 enabled 开关（保留原配置与注释），并返回脱敏后的活跃列表。 */
export function setAcceleratorEnabledInYaml(
  rawYaml: string,
  cfgPath: string,
  rawName: string,
  enabled: boolean,
  env: EnvMap = process.env,
): { yaml: string; list: SanitizedAcceleratorItem[] } {
  const name = assertValidAccName(rawName);
  const { lines, eol, trailingNewline } = splitYamlLines(rawYaml);
  const decBlock = findKeyBlock(lines, 0, lines.length, 0, "decompose");
  if (!decBlock) throw new Error(`配置中未找到拆图加速器 "${name}"`);
  const accIndent = detectChildIndent(lines, decBlock.start + 1, decBlock.end, 0);
  const accBlock =
    accIndent !== null ? findKeyBlock(lines, decBlock.start + 1, decBlock.end, accIndent, "accelerators") : null;
  if (!accBlock) throw new Error(`配置中未找到拆图加速器 "${name}"`);
  if (accBlock.inlineValue.startsWith("{")) {
    throw new Error(`${cfgPath} 中的 decompose.accelerators 使用单行流式对象，请先展开为多行块格式后再切换开关`);
  }
  const entryIndent = detectChildIndent(lines, accBlock.start + 1, accBlock.end, accBlock.indent);
  const entryBlock =
    entryIndent !== null ? findKeyBlock(lines, accBlock.start + 1, accBlock.end, entryIndent, name) : null;
  if (!entryBlock) throw new Error(`配置中未找到拆图加速器 "${name}"`);
  if (entryBlock.inlineValue.startsWith("{")) {
    throw new Error(`${cfgPath} 中的 decompose.accelerators.${name} 使用单行流式对象，请先展开为多行块格式后再切换开关`);
  }

  const fieldIndent = detectChildIndent(lines, entryBlock.start + 1, entryBlock.end, entryBlock.indent) ?? entryBlock.indent + 2;
  const enabledBlock = findKeyBlock(lines, entryBlock.start + 1, entryBlock.end, fieldIndent, "enabled");
  const nextLine = `${" ".repeat(fieldIndent)}enabled: ${enabled ? "true" : "false"}`;
  if (enabledBlock) {
    lines.splice(enabledBlock.start, enabledBlock.end - enabledBlock.start, nextLine);
  } else {
    lines.splice(entryBlock.start + 1, 0, nextLine);
  }

  const updatedYaml = joinYamlLines(lines, eol, trailingNewline);
  const nextCfg = parseConfig(updatedYaml, cfgPath, env);
  return { yaml: updatedYaml, list: summarizeAccelerators(nextCfg) };
}

/** 原子写回配置文件，避免中断导致 config.yaml 截断损坏。 */
async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await Bun.write(tmpPath, content);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** 解析命令行参数并执行 list / set / remove，仅返回脱敏 JSON 摘要文本。 */
export async function runManageAcceleratorCli(argv: string[], env: EnvMap = process.env): Promise<string> {
  let cfgPath = "config.yaml";
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--config" || arg === "-c") {
      const next = argv[++i];
      if (!next) throw new Error("参数 --config 缺少文件路径");
      cfgPath = next;
    } else if (arg.startsWith("--config=")) {
      cfgPath = arg.slice("--config=".length);
      if (!cfgPath) throw new Error("参数 --config= 不能为空");
    } else {
      pos.push(arg);
    }
  }

  const file = Bun.file(cfgPath);
  if (!(await file.exists())) {
    throw new Error(`配置文件不存在: ${cfgPath}`);
  }
  const rawYaml = await file.text();
  const cmd = pos[0] ?? "list";

  if (cmd === "list") {
    if (pos.length > 1) throw new Error("用法: just accelerator [--config <path>]");
    const list = listAcceleratorsFromYaml(rawYaml, cfgPath, env);
    return JSON.stringify(list, null, 2);
  }

  if (cmd === "set") {
    if (pos.length < 3 || pos.length > 5) {
      throw new Error("用法: just accelerator set <name> <url> [toolName] [timeoutMs]");
    }
    const name = pos[1]!;
    const url = pos[2]!;
    const toolName = pos[3] !== undefined && pos[3] !== "" ? pos[3] : undefined;
    let timeoutMs: number | undefined;
    if (pos[4] !== undefined && pos[4] !== "") {
      if (!/^\d+$/.test(pos[4])) {
        throw new Error(`timeoutMs 必须是正整数（当前 "${pos[4]}"）`);
      }
      timeoutMs = Number(pos[4]);
    }
    const res = upsertAcceleratorInYaml(rawYaml, cfgPath, { name, url, toolName, timeoutMs }, env);
    await writeFileAtomic(cfgPath, res.yaml);
    return JSON.stringify(res.list, null, 2);
  }

  if (cmd === "remove") {
    if (pos.length !== 2) {
      throw new Error("用法: just accelerator remove <name>");
    }
    const res = removeAcceleratorInYaml(rawYaml, cfgPath, pos[1]!, env);
    await writeFileAtomic(cfgPath, res.yaml);
    return JSON.stringify(res.list, null, 2);
  }

  if (cmd === "disable" || cmd === "enable") {
    if (pos.length !== 2) {
      throw new Error(`用法: just accelerator ${cmd} <name>`);
    }
    const res = setAcceleratorEnabledInYaml(rawYaml, cfgPath, pos[1]!, cmd === "enable", env);
    await writeFileAtomic(cfgPath, res.yaml);
    return JSON.stringify(res.list, null, 2);
  }

  throw new Error(
    `未知子命令 "${cmd}"（支持: list | set <name> <url> [toolName] [timeoutMs] | remove <name> | enable <name> | disable <name>）`,
  );
}

if (import.meta.main) {
  try {
    const out = await runManageAcceleratorCli(process.argv.slice(2));
    console.log(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}`);
    process.exit(1);
  }
}
