import { Marked } from "marked";
const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (text: string) => text.replace(/[&<>"']/g, c => escapes[c]!);
// 模型内容不可信，保留旧界面的 HTML 转义与仅 HTTP(S) 链接规则。
const parser = new Marked({ gfm: true, breaks: true, renderer: {
  html({ text }) { return esc(text); },
  link({ href, title, tokens }) {
    const label = this.parser.parseInline(tokens);
    if (!/^https?:\/\//i.test(href)) return label;
    const attr = title ? ` title="${esc(title)}"` : "";
    return `<a href="${esc(href)}"${attr} target="_blank" rel="noopener noreferrer">${label}</a>`;
  },
  image({ text }) { return esc(text); },
} });
export const renderMarkdown = (text: string) => parser.parse(text, { async: false });
