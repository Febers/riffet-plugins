import { ProtoWriter } from './wire.js';

export const RICH_TAG = {
  TEXT: 1,
  P: 3,
  A: 6,
  DOCS: 22,
  UL: 26,
  OL: 27,
  LI: 28,
  QUOTE: 29,
  CODE_BLOCK: 31,
} as const;

const ANCHOR_SCENE_CUSTOM = 3;

const CODE_LANGS: Record<string, number> = {
  js: 0,
  javascript: 0,
  ts: 0,
  typescript: 0,
  bash: 2,
  sh: 2,
  zsh: 2,
  cs: 3,
  csharp: 3,
  cpp: 4,
  'c++': 4,
  c: 4,
  html: 6,
  xml: 7,
  http: 8,
  json: 9,
  java: 10,
  makefile: 11,
  markdown: 12,
  md: 12,
  nginx: 13,
  objc: 14,
  php: 15,
  perl: 16,
  py: 17,
  python: 17,
  ruby: 18,
  rb: 18,
  sql: 19,
  shell: 20,
  go: 21,
  golang: 21,
  scss: 22,
  lua: 23,
  kotlin: 25,
  kt: 25,
};
const DEFAULT_CODE_LANG = 20;

export interface RichElementNode {
  id: string;
  tag: number;
  style?: Record<string, string>;
  property: Buffer;
  childIds?: string[];
}

export interface RichTextStyleEntry {
  name: string;
  value: string;
}

export interface BuiltRichText {
  elementIds: string[];
  innerText: string;
  elements: RichElementNode[];
  styles: RichTextStyleEntry[];
  styleRefs: Map<string, number[]>;
}

const EMPTY_PROP = Buffer.alloc(0);

function encodeTextProperty(content: string): Buffer {
  return new ProtoWriter().string(1, content).finish();
}

function encodeCustomAnchorProperty(href: string, label: string): Buffer {
  return new ProtoWriter()
    .string(1, href)
    .string(2, label)
    .bool(9, true)
    .varint(10, ANCHOR_SCENE_CUSTOM)
    .finish();
}

function encodeBareAnchorProperty(href: string): Buffer {
  return new ProtoWriter()
    .string(1, href)
    .string(2, href)
    .string(3, href)
    .finish();
}

function encodeUlProperty(): Buffer {
  return new ProtoWriter().rawVarint(1, 0).finish();
}

function encodeOlProperty(start: number): Buffer {
  return new ProtoWriter().rawVarint(1, 0).varint(2, Math.max(1, start)).finish();
}

function encodeCodeBlockProperty(content: string, langHint: string): Buffer {
  const lang = CODE_LANGS[langHint.trim().toLowerCase()] ?? DEFAULT_CODE_LANG;
  const body = content.endsWith('\n') ? content : `${content}\n`;
  return new ProtoWriter().rawVarint(1, lang).string(2, body).finish();
}

class RichTextBuilder {
  private seq = 0;
  readonly elements: RichElementNode[] = [];
  readonly styles: RichTextStyleEntry[] = [];
  readonly styleRefs = new Map<string, number[]>();
  private readonly styleIndex = new Map<string, number>();
  private readonly plainParts: string[] = [];

  addNode(node: {
    tag: number;
    property?: Buffer;
    childIds?: string[];
    style?: Record<string, string>;
  }): string {
    this.seq += 1;
    const id = String(this.seq);
    const style = node.style && Object.keys(node.style).length ? node.style : undefined;
    if (style) {
      for (const [name, value] of Object.entries(style)) {
        const key = `${name}\0${value}`;
        let idx = this.styleIndex.get(key);
        if (idx === undefined) {
          idx = this.styles.length;
          this.styleIndex.set(key, idx);
          this.styles.push({ name, value });
        }
        let refs = this.styleRefs.get(name);
        if (!refs) {
          refs = [];
          this.styleRefs.set(name, refs);
        }
        refs.push(idx);
      }
    }
    this.elements.push({
      id,
      tag: node.tag,
      ...(style ? { style } : {}),
      property: node.property ?? EMPTY_PROP,
      ...(node.childIds?.length ? { childIds: node.childIds } : {}),
    });
    return id;
  }

  pushPlain(text: string): void {
    if (text) this.plainParts.push(text);
  }

  endBlock(): void {
    const last = this.plainParts[this.plainParts.length - 1];
    if (last && !last.endsWith('\n')) this.plainParts.push('\n');
  }

  plain(): string {
    return this.plainParts.join('').trim() || ' ';
  }
}

const URL_TAIL = new Set(['.', ',', ';', ':', '!', '?', '\'', '"']);

function trimBareUrl(raw: string): { url: string; tail: string } {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (URL_TAIL.has(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' || ch === ']') {
      const open = ch === ')' ? '(' : '[';
      const slice = raw.slice(0, end);
      const closes = slice.split(ch).length - 1;
      const opens = slice.split(open).length - 1;
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return { url: raw.slice(0, end), tail: raw.slice(end) };
}

const INLINE_PATTERN = /(`[^`\n]+`|\*\*(?=\S)[^\n]+?(?<=\S)\*\*|~~(?=\S)[^\n]+?(?<=\S)~~|(?<!\*)\*(?=[^\s*])[^*\n]+?(?<=[^\s*])\*(?!\*)|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+)/g;
const MD_LINK_PATTERN = /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/;

function buildInlineNodes(
  text: string,
  builder: RichTextBuilder,
  inheritedStyle?: Record<string, string>,
): string[] {
  const ids: string[] = [];
  let cursor = 0;

  const pushText = (content: string, extraStyle?: Record<string, string>) => {
    if (!content) return;
    const style = inheritedStyle || extraStyle ? { ...inheritedStyle, ...extraStyle } : undefined;
    ids.push(builder.addNode({
      tag: RICH_TAG.TEXT,
      ...(style ? { style } : {}),
      property: encodeTextProperty(content),
    }));
    builder.pushPlain(content);
  };

  for (const match of text.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > cursor) pushText(text.slice(cursor, index));

    const token = match[0]!;
    if (token.startsWith('`') && token.endsWith('`')) {
      // Feishu server strips inline CODE(30) elements in POST messages; keep plain text cleanly.
      pushText(token.slice(1, -1));
    } else if (token.startsWith('**') && token.endsWith('**')) {
      ids.push(...buildInlineNodes(token.slice(2, -2), builder, { ...inheritedStyle, fontWeight: 'bold' }));
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      ids.push(...buildInlineNodes(token.slice(2, -2), builder, { ...inheritedStyle, textDecoration: 'line-through' }));
    } else if (token.startsWith('*') && token.endsWith('*')) {
      ids.push(...buildInlineNodes(token.slice(1, -1), builder, { ...inheritedStyle, fontStyle: 'italic' }));
    } else if (token.startsWith('[')) {
      const link = MD_LINK_PATTERN.exec(token);
      if (link) {
        const [, label, href] = link;
        ids.push(builder.addNode({
          tag: RICH_TAG.A,
          ...(inheritedStyle ? { style: inheritedStyle } : {}),
          property: encodeCustomAnchorProperty(href!, label!),
        }));
        builder.pushPlain(label!);
      } else {
        pushText(token);
      }
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      const { url, tail } = trimBareUrl(token);
      if (url) {
        ids.push(builder.addNode({
          tag: RICH_TAG.A,
          ...(inheritedStyle ? { style: inheritedStyle } : {}),
          property: encodeBareAnchorProperty(url),
        }));
        builder.pushPlain(url);
      }
      if (tail) pushText(tail);
    } else {
      pushText(token);
    }
    cursor = index + token.length;
  }

  if (cursor < text.length) pushText(text.slice(cursor));
  if (!ids.length) {
    ids.push(builder.addNode({ tag: RICH_TAG.TEXT, property: encodeTextProperty(' ') }));
  }
  return ids;
}

const FENCE_RE = /^```\s*([\w+#.-]*)\s*$/;
const HEADING_RE = /^#{1,6}\s+(.+)$/;
const QUOTE_RE = /^>\s?(.*)$/;
const UL_RE = /^\s*[-*+]\s+(.+)$/;
const OL_RE = /^\s*(\d{1,9})[.)]\s+(.+)$/;
const RULE_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/**
 * Converts Markdown text into Feishu Web `entities.RichText` for `Message.Type.POST (2)`:
 * DOCS(22) root, P(3), UL(26)/OL(27)/LI(28), QUOTE(29), CODE_BLOCK(31), styled TEXT(1), and A(6).
 */
export function markdownToRichText(markdown: string): BuiltRichText {
  const normalized = markdown.replace(/\r\n?/g, '\n').trim();
  const builder = new RichTextBuilder();
  const blocks: string[] = [];

  if (!normalized) {
    const emptyText = builder.addNode({ tag: RICH_TAG.TEXT, property: encodeTextProperty(' ') });
    const emptyPara = builder.addNode({ tag: RICH_TAG.P, childIds: [emptyText] });
    const docsId = builder.addNode({ tag: RICH_TAG.DOCS, childIds: [emptyPara] });
    return {
      elementIds: [docsId],
      innerText: ' ',
      elements: builder.elements,
      styles: builder.styles,
      styleRefs: builder.styleRefs,
    };
  }

  const lines = normalized.split('\n');
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (!trimmed || RULE_RE.test(trimmed)) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = FENCE_RE.exec(trimmed);
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_RE.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeContent = codeLines.join('\n');
      blocks.push(builder.addNode({
        tag: RICH_TAG.CODE_BLOCK,
        property: encodeCodeBlockProperty(codeContent, fence[1] ?? ''),
      }));
      builder.pushPlain(codeContent);
      builder.endBlock();
      continue;
    }

    // Heading -> bold paragraph (Feishu downgrades H1-H6 in chat posts)
    const heading = HEADING_RE.exec(trimmed);
    if (heading) {
      const childIds = buildInlineNodes(heading[1]!.trim(), builder, { fontWeight: 'bold' });
      blocks.push(builder.addNode({ tag: RICH_TAG.P, childIds }));
      builder.endBlock();
      i += 1;
      continue;
    }

    // Blockquote
    if (QUOTE_RE.test(trimmed)) {
      const quoteParas: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i]!.trim())) {
        const inner = QUOTE_RE.exec(lines[i]!.trim())?.[1] ?? '';
        if (inner) {
          const childIds = buildInlineNodes(inner, builder);
          quoteParas.push(builder.addNode({ tag: RICH_TAG.P, childIds }));
          builder.endBlock();
        }
        i += 1;
      }
      if (quoteParas.length) {
        blocks.push(builder.addNode({ tag: RICH_TAG.QUOTE, childIds: quoteParas }));
      }
      continue;
    }

    // Unordered list (LI contains inline nodes directly per Feishu POST schema)
    if (UL_RE.test(raw)) {
      const items: string[] = [];
      while (i < lines.length && UL_RE.test(lines[i]!)) {
        const itemText = UL_RE.exec(lines[i]!)![1]!;
        const childIds = buildInlineNodes(itemText, builder);
        items.push(builder.addNode({ tag: RICH_TAG.LI, childIds }));
        builder.endBlock();
        i += 1;
      }
      blocks.push(builder.addNode({
        tag: RICH_TAG.UL,
        property: encodeUlProperty(),
        childIds: items,
      }));
      continue;
    }

    // Ordered list
    const olFirst = OL_RE.exec(raw);
    if (olFirst) {
      const start = Number.parseInt(olFirst[1]!, 10) || 1;
      const items: string[] = [];
      while (i < lines.length && OL_RE.test(lines[i]!)) {
        const itemText = OL_RE.exec(lines[i]!)![2]!;
        const childIds = buildInlineNodes(itemText, builder);
        items.push(builder.addNode({ tag: RICH_TAG.LI, childIds }));
        builder.endBlock();
        i += 1;
      }
      blocks.push(builder.addNode({
        tag: RICH_TAG.OL,
        property: encodeOlProperty(start),
        childIds: items,
      }));
      continue;
    }

    // Consecutive plain lines merge into one paragraph separated by newline TEXT nodes
    const children = buildInlineNodes(trimmed, builder);
    i += 1;
    while (i < lines.length) {
      const nextRaw = lines[i]!;
      const nextTrimmed = nextRaw.trim();
      if (
        !nextTrimmed
        || FENCE_RE.test(nextTrimmed)
        || HEADING_RE.test(nextTrimmed)
        || QUOTE_RE.test(nextTrimmed)
        || UL_RE.test(nextRaw)
        || OL_RE.test(nextRaw)
        || RULE_RE.test(nextTrimmed)
      ) {
        break;
      }
      children.push(builder.addNode({ tag: RICH_TAG.TEXT, property: encodeTextProperty('\n') }));
      builder.pushPlain('\n');
      children.push(...buildInlineNodes(nextTrimmed, builder));
      i += 1;
    }
    blocks.push(builder.addNode({ tag: RICH_TAG.P, childIds: children }));
    builder.endBlock();
  }

  if (!blocks.length) {
    const emptyText = builder.addNode({ tag: RICH_TAG.TEXT, property: encodeTextProperty(' ') });
    blocks.push(builder.addNode({ tag: RICH_TAG.P, childIds: [emptyText] }));
  }

  const docsId = builder.addNode({ tag: RICH_TAG.DOCS, childIds: blocks });
  return {
    elementIds: [docsId],
    innerText: builder.plain(),
    elements: builder.elements,
    styles: builder.styles,
    styleRefs: builder.styleRefs,
  };
}
