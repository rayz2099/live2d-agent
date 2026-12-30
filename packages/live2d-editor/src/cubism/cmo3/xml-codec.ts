/**
 * Live2D Cubism main.xml 轻量线性扫描解析器与序列化器。
 *
 * 商业级 4K 模型的 main.xml 通常在 2MB-15MB 之间，若依赖正则或重型 DOM 库易发生回溯卡死或高内存开销；
 * 此处以单遍字符扫描实现 XML 解析、实体编解码、PI 头保留与 CRLF 序列化，对齐 JDOM XMLOutputter 布局。
 */

/** XML 处理指令（例如 `<?version CModelSource:15?>`、`<?import com.live2d...?>`）。 */
export interface Cmo3XmlPi {
  target: string;
  data: string;
}

/** XML 元素节点，保留原始属性顺序与子元素顺序以便精确序列化。 */
export interface Cmo3XmlNode {
  tag: string;
  attrs: Record<string, string>;
  /** 仅当存在直接文本/CDATA 时非空；元素节点只存子节点。 */
  text: string;
  children: Cmo3XmlNode[];
}

/** 完整 main.xml 文档。 */
export interface Cmo3XmlDocument {
  pis: Cmo3XmlPi[];
  root: Cmo3XmlNode;
}

const CHAR_LT = 60;
const CHAR_GT = 62;
const CHAR_SLASH = 47;
const CHAR_QUESTION = 63;
const CHAR_EXCL = 33;
const CHAR_EQ = 61;
const CHAR_DQUOTE = 34;
const CHAR_SQUOTE = 39;
const CHAR_AMP = 38;

function isWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isNameChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 || // _
    code === 45 || // -
    code === 46 || // .
    code === 58    // :
  );
}

/** 解码 XML 预定义实体与十进制/十六进制数字字符引用。 */
export function unescapeXml(input: string): string {
  if (input.indexOf('&') < 0) return input;
  let out = '';
  let i = 0;
  const len = input.length;
  while (i < len) {
    const ch = input.charCodeAt(i);
    if (ch !== CHAR_AMP) {
      const next = input.indexOf('&', i);
      if (next < 0) return out + input.slice(i);
      out += input.slice(i, next);
      i = next;
      continue;
    }
    const semi = input.indexOf(';', i + 1);
    if (semi < 0) {
      throw new Error(`XML 实体缺少分号结束符（偏移 ${i}）`);
    }
    const ent = input.slice(i + 1, semi);
    if (ent === 'amp') out += '&';
    else if (ent === 'lt') out += '<';
    else if (ent === 'gt') out += '>';
    else if (ent === 'quot') out += '"';
    else if (ent === 'apos') out += "'";
    else if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = parseInt(ent.slice(2), 16);
      if (!Number.isFinite(cp)) throw new Error(`非法十六进制 XML 字符实体: &${ent};`);
      out += String.fromCodePoint(cp);
    } else if (ent.startsWith('#')) {
      const cp = parseInt(ent.slice(1), 10);
      if (!Number.isFinite(cp)) throw new Error(`非法十进制 XML 字符实体: &${ent};`);
      out += String.fromCodePoint(cp);
    } else {
      throw new Error(`未知 XML 实体: &${ent};`);
    }
    i = semi + 1;
  }
  return out;
}

/** 转义 XML 文本节点内容。 */
export function escapeXmlText(input: string): string {
  if (input.length === 0) return '';
  let out = '';
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    let rep: string | null = null;
    if (code === CHAR_AMP) rep = '&amp;';
    else if (code === CHAR_LT) rep = '&lt;';
    else if (code === CHAR_GT) rep = '&gt;';
    if (rep !== null) {
      if (i > start) out += input.slice(start, i);
      out += rep;
      start = i + 1;
    }
  }
  return start === 0 ? input : out + input.slice(start);
}

/** 转义 XML 属性值（双引号包裹）。 */
export function escapeXmlAttr(input: string): string {
  if (input.length === 0) return '';
  let out = '';
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    let rep: string | null = null;
    if (code === CHAR_AMP) rep = '&amp;';
    else if (code === CHAR_LT) rep = '&lt;';
    else if (code === CHAR_GT) rep = '&gt;';
    else if (code === CHAR_DQUOTE) rep = '&quot;';
    else if (code === 13) rep = '&#xD;';
    else if (code === 10) rep = '&#xA;';
    else if (code === 9) rep = '&#x9;';
    if (rep !== null) {
      if (i > start) out += input.slice(start, i);
      out += rep;
      start = i + 1;
    }
  }
  return start === 0 ? input : out + input.slice(start);
}

/** 线性解析 Cubism main.xml 字节或字符串；拒绝 DOCTYPE 以防止外部实体注入。 */
export function parseCmo3Xml(input: string | Uint8Array): Cmo3XmlDocument {
  const src = typeof input === 'string'
    ? input
    : new TextDecoder('utf-8', { fatal: true }).decode(input);
  const len = src.length;
  let pos = src.charCodeAt(0) === 0xfeff ? 1 : 0;

  const pis: Cmo3XmlPi[] = [];
  let root: Cmo3XmlNode | null = null;
  const stack: Cmo3XmlNode[] = [];

  const skipWs = (): void => {
    while (pos < len && isWs(src.charCodeAt(pos))) pos++;
  };

  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt < 0) break;
    if (lt > pos && stack.length > 0) {
      const parent = stack[stack.length - 1]!;
      // 仅收集无子元素或有非空白文字的内容，避免pretty-print缩进/CRLF污染文本节点。
      const rawText = src.slice(pos, lt);
      let hasNonWs = false;
      for (let k = 0; k < rawText.length; k++) {
        if (!isWs(rawText.charCodeAt(k))) {
          hasNonWs = true;
          break;
        }
      }
      if (hasNonWs) {
        parent.text += unescapeXml(rawText);
      }
    }
    pos = lt + 1;
    if (pos >= len) throw new Error('XML 在标签起始处意外截断');

    const c = src.charCodeAt(pos);
    // 注释、CDATA 或 DOCTYPE
    if (c === CHAR_EXCL) {
      if (src.startsWith('!--', pos + 1)) {
        const end = src.indexOf('-->', pos + 4);
        if (end < 0) throw new Error('XML 注释未闭合');
        pos = end + 3;
        continue;
      }
      if (src.startsWith('[CDATA[', pos + 1)) {
        const end = src.indexOf(']]>', pos + 8);
        if (end < 0) throw new Error('XML CDATA 未闭合');
        if (stack.length > 0) {
          stack[stack.length - 1]!.text += src.slice(pos + 8, end);
        }
        pos = end + 3;
        continue;
      }
      if (src.startsWith('DOCTYPE', pos + 1)) {
        throw new Error('处于安全原因拒绝包含 DOCTYPE 的 CMO3 XML');
      }
      throw new Error(`不支持的 XML 声明（偏移 ${pos}）`);
    }

    // 处理指令 <?...?>
    if (c === CHAR_QUESTION) {
      pos++;
      const end = src.indexOf('?>', pos);
      if (end < 0) throw new Error('XML 处理指令未闭合');
      const body = src.slice(pos, end);
      let sep = 0;
      while (sep < body.length && !isWs(body.charCodeAt(sep))) sep++;
      const target = body.slice(0, sep);
      const data = body.slice(sep).trim();
      if (target !== 'xml') {
        pis.push({ target, data });
      }
      pos = end + 2;
      continue;
    }

    // 结束标签 </Tag>
    if (c === CHAR_SLASH) {
      pos++;
      const nameStart = pos;
      while (pos < len && isNameChar(src.charCodeAt(pos))) pos++;
      const closeTag = src.slice(nameStart, pos);
      skipWs();
      if (src.charCodeAt(pos) !== CHAR_GT) {
        throw new Error(`结束标签 </${closeTag}> 缺少 '>'（偏移 ${pos}）`);
      }
      pos++;
      const top = stack.pop();
      if (!top || top.tag !== closeTag) {
        throw new Error(`XML 标签不匹配: 期望 </${top?.tag ?? 'EOF'}>，实际 </${closeTag}>`);
      }
      if (stack.length === 0) {
        root = top;
      }
      continue;
    }

    // 开始标签 <Tag ...> 或 <Tag .../>
    const nameStart = pos;
    while (pos < len && isNameChar(src.charCodeAt(pos))) pos++;
    const tag = src.slice(nameStart, pos);
    if (!tag) throw new Error(`XML 标签名为空（偏移 ${pos}）`);

    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let selfClosing = false;

    while (pos < len) {
      skipWs();
      const ch = src.charCodeAt(pos);
      if (ch === CHAR_GT) {
        pos++;
        break;
      }
      if (ch === CHAR_SLASH) {
        if (src.charCodeAt(pos + 1) !== CHAR_GT) {
          throw new Error(`自闭合标签 <${tag}/> 语法错误（偏移 ${pos}）`);
        }
        selfClosing = true;
        pos += 2;
        break;
      }
      const attrStart = pos;
      while (pos < len && isNameChar(src.charCodeAt(pos))) pos++;
      const attrName = src.slice(attrStart, pos);
      if (!attrName) throw new Error(`标签 <${tag}> 属性名为空（偏移 ${pos}）`);
      skipWs();
      if (src.charCodeAt(pos) !== CHAR_EQ) {
        throw new Error(`标签 <${tag}> 属性 ${attrName} 缺少 '='（偏移 ${pos}）`);
      }
      pos++;
      skipWs();
      const quote = src.charCodeAt(pos);
      if (quote !== CHAR_DQUOTE && quote !== CHAR_SQUOTE) {
        throw new Error(`标签 <${tag}> 属性 ${attrName} 值缺少引号（偏移 ${pos}）`);
      }
      pos++;
      const qChar = quote === CHAR_DQUOTE ? '"' : "'";
      const valEnd = src.indexOf(qChar, pos);
      if (valEnd < 0) {
        throw new Error(`标签 <${tag}> 属性 ${attrName} 引号未闭合`);
      }
      attrs[attrName] = unescapeXml(src.slice(pos, valEnd));
      pos = valEnd + 1;
    }

    const node: Cmo3XmlNode = { tag, attrs, text: '', children: [] };
    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    }
    if (selfClosing) {
      if (stack.length === 0) root = node;
    } else {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    throw new Error(`XML 存在未闭合标签: <${stack[stack.length - 1]!.tag}>`);
  }
  if (!root) {
    throw new Error('XML 文档缺少根元素');
  }
  return { pis, root };
}

function writeNode(node: Cmo3XmlNode, out: string[]): void {
  out.push('<', node.tag);
  for (const key in node.attrs) {
    out.push(' ', key, '="', escapeXmlAttr(node.attrs[key]!), '"');
  }
  const hasChildren = node.children.length > 0;
  const hasText = node.text.length > 0;
  if (!hasChildren && !hasText) {
    out.push(' />\r\n');
    return;
  }
  out.push('>');
  if (hasChildren) {
    out.push('\r\n');
    for (let i = 0; i < node.children.length; i++) {
      writeNode(node.children[i]!, out);
    }
  } else {
    out.push(escapeXmlText(node.text));
  }
  out.push('</', node.tag, '>\r\n');
}

/** 将文档序列化为 UTF-8 CRLF 字节流，对齐 Cubism Editor（JDOM Format）输出格式。 */
export function serializeCmo3Xml(doc: Cmo3XmlDocument): Uint8Array {
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>\r\n'];
  for (let i = 0; i < doc.pis.length; i++) {
    const pi = doc.pis[i]!;
    out.push('<?', pi.target, ' ', pi.data, '?>\r\n');
  }
  writeNode(doc.root, out);
  return new TextEncoder().encode(out.join(''));
}

/** 构造 `<Tag ...>text</Tag>` 辅助节点，避免调用方重复拼字面量。 */
export function xmlNode(
  tag: string,
  attrs?: Record<string, string>,
  children?: Cmo3XmlNode[],
  text = '',
): Cmo3XmlNode {
  const attrObj: Record<string, string> = Object.create(null) as Record<string, string>;
  if (attrs) {
    for (const k in attrs) attrObj[k] = attrs[k]!;
  }
  return {
    tag,
    attrs: attrObj,
    text,
    children: children ?? [],
  };
}

/** 按 `xs.n` 字段名读取第一个直接子节点。 */
export function childByField(parent: Cmo3XmlNode, fieldName: string): Cmo3XmlNode | undefined {
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i]!;
    if (ch.attrs['xs.n'] === fieldName) return ch;
  }
  return undefined;
}

/** 按标签名读取第一个直接子节点。 */
export function childByTag(parent: Cmo3XmlNode, tag: string): Cmo3XmlNode | undefined {
  for (let i = 0; i < parent.children.length; i++) {
    const ch = parent.children[i]!;
    if (ch.tag === tag) return ch;
  }
  return undefined;
}

/** 从 `<shared>` 节点构建 `xs.id -> Cmo3XmlNode` O(1) 引用查找表。 */
export function buildSharedMap(root: Cmo3XmlNode): Map<string, Cmo3XmlNode> {
  const map = new Map<string, Cmo3XmlNode>();
  const shared = childByTag(root, 'shared');
  if (!shared) return map;
  for (let i = 0; i < shared.children.length; i++) {
    const child = shared.children[i]!;
    const id = child.attrs['xs.id'];
    if (id !== undefined) map.set(id, child);
  }
  return map;
}

/** 解引用 `xs.ref`；若节点为 `<null>` 则返回 undefined。 */
export function derefNode(
  node: Cmo3XmlNode | undefined,
  shared: ReadonlyMap<string, Cmo3XmlNode>,
): Cmo3XmlNode | undefined {
  if (!node || node.tag === 'null') return undefined;
  const ref = node.attrs['xs.ref'];
  if (ref === undefined) return node;
  return shared.get(ref);
}

/** 读取某个反射对象的子字段，自动穿透 `<super>` 继承链（先当前层后父类）。 */
export function fieldNode(
  obj: Cmo3XmlNode | undefined,
  fieldName: string,
  shared: ReadonlyMap<string, Cmo3XmlNode>,
): Cmo3XmlNode | undefined {
  let cur = derefNode(obj, shared);
  while (cur) {
    const direct = childByField(cur, fieldName);
    if (direct) return direct;
    cur = childByField(cur, 'super');
  }
  return undefined;
}

/** 高效解析空白分隔的浮点数组（避免大文本 split() 产生巨量临时字符串）。 */
export function parseNumberArray(text: string): number[] {
  const out: number[] = [];
  const len = text.length;
  let i = 0;
  while (i < len) {
    while (i < len && isWs(text.charCodeAt(i))) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && !isWs(text.charCodeAt(i))) i++;
    const num = Number(text.slice(start, i));
    if (!Number.isFinite(num)) {
      throw new Error(`非法数值数组元素: "${text.slice(start, i)}"`);
    }
    out.push(num);
  }
  return out;
}

/** 将数值数组编码为单空格分隔文本。 */
export function formatNumberArray(values: readonly number[]): string {
  if (values.length === 0) return '';
  return values.join(' ');
}
