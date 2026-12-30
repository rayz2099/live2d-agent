import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Type } from "typebox";

/** 技能名称仅允许小写字母、数字、连字符与下划线，便于作为 /<name> 斜杠命令稳定解析。 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SLASH_CMD_RE = /^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
const SKILL_BLOCK_RE =
  /<!-- skill-invoke:name=([a-z0-9][a-z0-9_-]*) -->[\s\S]*?<!-- \/skill-invoke -->(?:\n\n(?:\[画师补充说明\]\n([\s\S]*)|画师未附加额外说明，请直接按上述技能流程开始。))?/;

export interface SkillSummary {
  name: string;
  description: string;
  disableModelInvocation?: boolean;
}

export interface SkillDoc extends SkillSummary {
  body: string;
  raw: string;
  filePath: string;
  baseDir: string;
}

export interface ExpandedSkillPrompt {
  skillName: string;
  expanded: string;
  userText: string;
}

/** 默认全局技能目录位于仓库 config/skills，随代码提交并在部署时同步到远端。 */
export function defaultSkillsDir(): string {
  return resolve(import.meta.dir, "../../config/skills");
}

function isInsideDir(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`);
}

/** 解析单个 SKILL.md 的 YAML frontmatter 与正文，格式非法时显式报错以便尽早发现配置问题。 */
export function parseSkillMarkdown(raw: string, filePath: string, baseDir: string): SkillDoc {
  const match = FRONTMATTER_RE.exec(raw.trimStart());
  if (!match) {
    throw new Error(`技能文件缺少 YAML frontmatter: ${filePath}`);
  }
  const fmText = match[1]!;
  const body = match[2]!.trim();
  const parsed = Bun.YAML.parse(fmText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`技能 frontmatter 必须是对象: ${filePath}`);
  }
  const fm = parsed as Record<string, unknown>;
  const name = typeof fm.name === "string" ? fm.name.trim() : "";
  const desc = typeof fm.description === "string" ? fm.description.trim() : "";
  if (!name || !SKILL_NAME_RE.test(name)) {
    throw new Error(`技能 name 非法（需匹配 ${SKILL_NAME_RE.source}）: ${filePath}`);
  }
  if (!desc) {
    throw new Error(`技能 description 不能为空: ${filePath}`);
  }
  const disableAuto = fm["disable-model-invocation"] === true;
  return {
    name,
    description: desc,
    ...(disableAuto ? { disableModelInvocation: true } : {}),
    body,
    raw,
    filePath,
    baseDir,
  };
}

/**
 * 扫描 config/skills/<name>/SKILL.md 并加载全部全局技能。
 * 校验 realpath 边界，防止软链接越权读取仓库外文件。
 */
export async function loadGlobalSkills(skillsDir = defaultSkillsDir()): Promise<SkillDoc[]> {
  let rootReal: string;
  try {
    rootReal = await realpath(skillsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const entries = await readdir(rootReal, { withFileTypes: true });
  const docs: SkillDoc[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const subDir = join(rootReal, entry.name);
    const skillPath = join(subDir, "SKILL.md");

    let fileReal: string;
    try {
      fileReal = await realpath(skillPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }

    if (!isInsideDir(rootReal, fileReal)) {
      throw new Error(`拒绝加载越界技能文件: ${skillPath}`);
    }
    const baseReal = await realpath(subDir);
    if (!isInsideDir(rootReal, baseReal)) {
      throw new Error(`拒绝加载越界技能目录: ${subDir}`);
    }

    const raw = await readFile(fileReal, "utf8");
    const doc = parseSkillMarkdown(raw, fileReal, baseReal);
    if (seen.has(doc.name)) {
      throw new Error(`检测到重复的全局技能名称: ${doc.name}`);
    }
    seen.add(doc.name);
    docs.push(doc);
  }

  docs.sort((a, b) => a.name.localeCompare(b.name));
  return docs;
}

/** 返回可供前端 / 自动补全与接口展示的公开技能摘要，不暴露服务端绝对路径。 */
export async function listGlobalSkillSummaries(skillsDir = defaultSkillsDir()): Promise<SkillSummary[]> {
  const docs = await loadGlobalSkills(skillsDir);
  return docs.map(({ name, description, disableModelInvocation }) => ({
    name,
    description,
    ...(disableModelInvocation ? { disableModelInvocation } : {}),
  }));
}

/** 构造注入 System Prompt 的全局技能目录，让模型在匹配场景时主动调用 read_skill 按需加载正文。 */
export function formatSkillsPromptBlock(skills: readonly SkillSummary[]): string {
  const autoSkills = skills.filter((s) => !s.disableModelInvocation);
  if (autoSkills.length === 0) return "";
  const lines = [
    "## 全局可用技能（Skills）",
    "以下专业工作流技能已内置于工作台；当画师的诉求明确命中某个技能的适用场景时，请先调用只读工具 `read_skill({ name })` 读取该技能的完整规范，再严格按规范执行。画师也可以直接输入 `/<name>` 显式触发对应技能。",
    "",
    ...autoSkills.map((s) => `- \`${s.name}\`：${s.description}`),
  ];
  return lines.join("\n");
}

/**
 * 解析画师以 `/<name>` 开头的显式斜杠指令，并展开注入对应 SKILL.md 正文。
 * 未匹配到已注册技能时返回 null，避免误伤普通路径或非技能文本。
 */
export function expandSlashSkillPrompt(text: string, skills: readonly SkillDoc[]): ExpandedSkillPrompt | null {
  const trimmed = text.trim();
  const match = SLASH_CMD_RE.exec(trimmed);
  if (!match) return null;
  const targetName = match[1]!.toLowerCase();
  const args = (match[2] ?? "").trim();
  const skill = skills.find((s) => s.name === targetName);
  if (!skill) return null;

  const header = `<!-- skill-invoke:name=${skill.name} -->`;
  const intro = `[已触发全局技能 /${skill.name}]\n以下为技能「${skill.name}」的完整执行规范，请严格遵循：\n\n${skill.body}`;
  const footer = "<!-- /skill-invoke -->";
  const tail = args
    ? `[画师补充说明]\n${args}`
    : "画师未附加额外说明，请直接按上述技能流程开始。";
  const expanded = `${header}\n${intro}\n${footer}\n\n${tail}`;
  const userText = args ? `/${skill.name} ${args}` : `/${skill.name}`;
  return { skillName: skill.name, expanded, userText };
}

/** 历史回放时将展开的技能正文折叠回简洁的 `/<name>` 展示，避免刷新页面后气泡被长规范刷屏。 */
export function compactSkillPromptForHistory(text: string): string {
  if (!text.includes("<!-- skill-invoke:name=")) return text;
  return text.replace(SKILL_BLOCK_RE, (_full, name: string, args?: string) => {
    const cleanArgs = (args ?? "").trim();
    return cleanArgs ? `/${name} ${cleanArgs}` : `/${name}`;
  });
}

/**
 * 为 Live2D 与 Spine 双引擎装配只读 `read_skill` 工具，
 * 仅允许按名称读取 skillsDir 下的合法 SKILL.md，不暴露宿主机文件系统。
 */
export function createSkillsExtension(skillsDir = defaultSkillsDir()): ExtensionFactory {
  const readSkillTool = defineTool({
    name: "read_skill",
    label: "读取全局技能规范",
    description:
      "按名称读取全局技能的完整 SKILL.md 规范正文（只读，限定于全局技能目录）。当画师意图匹配系统提示中列出的技能时调用。",
    parameters: Type.Object({
      name: Type.String({ description: "全局技能名称，例如 grill-me" }),
    }),
    async execute(_callId, params) {
      const target = params.name.trim().toLowerCase();
      const skills = await loadGlobalSkills(skillsDir);
      const skill = skills.find((s) => s.name === target);
      if (!skill) {
        const names = skills.map((s) => s.name).join("、") || "（当前无可用技能）";
        throw new Error(`未找到全局技能「${params.name}」，可用技能：${names}`);
      }
      const header = `# 全局技能：${skill.name}\n> ${skill.description}\n\n`;
      return {
        content: [{ type: "text" as const, text: `${header}${skill.body}` }],
        details: { name: skill.name, description: skill.description },
      };
    },
  });

  return (pi) => {
    pi.registerTool(readSkillTool);
  };
}
