import { fromMarkdown } from '@tracker/shared-schema/markdown'

export type DocNode = {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: { type: string; attrs?: Record<string, unknown> }[]
  content?: DocNode[]
}

export type CommentDoc = {
  type: 'doc'
  content: DocNode[]
}

const ALLOWED_LINK = /^(https?:|mailto:)/i
const MONO_FONT = /mono|consolas|menlo|courier|fira\s*code|jetbrains|cascadia|source\s*code|inconsolata|roboto\s*mono|ubuntu\s*mono/i
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'META', 'LINK', 'TITLE', 'NOSCRIPT', 'BUTTON', 'SVG', 'PATH'])
const SEMANTIC_HTML_TAG = /<(?:h[1-6]|strong|b|em|i|s|del|u|code|pre|ul|ol|li|blockquote|a|br)\b/i
const BLOCK_TAG_COUNT = /<(?:p|div|section|article)\b/gi

/**
 * Clean HTML copied from rich editors (Antigravity, VS Code, Electron apps,
 * browsers, Notion, Slack, GitHub) so semantic structure survives paste while
 * dark-mode inline colors, backgrounds, and UI chrome buttons are stripped.
 */
export function cleanPastedHtml(html: string): string {
  if (!html.trim() || typeof DOMParser === 'undefined') return ''
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const out = parsed.createDocumentFragment()
  for (const child of Array.from(parsed.body.childNodes)) {
    const cleaned = cleanNode(child, parsed, false)
    if (cleaned) out.appendChild(cleaned)
  }
  const wrap = parsed.createElement('div')
  wrap.appendChild(out)
  return wrap.innerHTML
}

function cleanNode(node: Node, doc: Document, inPre: boolean): Node | null {
  if (node.nodeType === 3) return doc.createTextNode(node.textContent ?? '')
  if (node.nodeType !== 1) return null

  const el = node as HTMLElement
  const tag = el.tagName.toUpperCase()
  if (SKIP_TAGS.has(tag)) return null
  /* Antigravity / code-block UI action bars often sit inside copied ranges. */
  if (el.getAttribute('role') === 'button' || el.getAttribute('aria-hidden') === 'true') return null

  const style = el.getAttribute('style') ?? ''
  const nextInPre = inPre || tag === 'PRE'

  /* Copy children first so inline wrappers can wrap cleaned contents. */
  const children: Node[] = []
  for (const child of Array.from(el.childNodes)) {
    const cleaned = cleanNode(child, doc, nextInPre)
    if (cleaned) children.push(cleaned)
  }

  /* Map inline styled spans (common in Electron / Tailwind / Antigravity copies)
     into semantic tags that ProseMirror's schema understands. */
  if (tag === 'SPAN' && !nextInPre) {
    let wrapped = wrapInlineStyles(doc, children, style)
    if (wrapped) return wrapped
    const frag = doc.createDocumentFragment()
    for (const c of children) frag.appendChild(c)
    return frag
  }

  /* Normalise headings to h1..h3 (matches the editor/comment schema). */
  const outTag =
    tag === 'H4' || tag === 'H5' || tag === 'H6'
      ? 'h3'
      : tag === 'B'
        ? 'strong'
        : tag === 'I'
          ? 'em'
          : tag === 'DEL' || tag === 'STRIKE'
            ? 's'
            : tag.toLowerCase()

  const allowed = new Set([
    'p',
    'br',
    'h1',
    'h2',
    'h3',
    'strong',
    'em',
    's',
    'u',
    'code',
    'pre',
    'ul',
    'ol',
    'li',
    'blockquote',
    'a',
    'div',
    'hr',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
  ])

  if (!allowed.has(outTag)) {
    const frag = doc.createDocumentFragment()
    for (const c of children) frag.appendChild(c)
    return frag
  }

  const next = doc.createElement(outTag)
  if (outTag === 'a') {
    const href = (el.getAttribute('href') ?? '').trim()
    if (ALLOWED_LINK.test(href)) next.setAttribute('href', href)
  } else if (outTag === 'ol') {
    const start = el.getAttribute('start')
    if (start && /^\d+$/.test(start)) next.setAttribute('start', start)
  } else if (outTag === 'code' && inPre) {
    const lang = (el.getAttribute('class') ?? '').match(/\blanguage-([a-z0-9_+-]+)\b/i)
    if (lang) next.setAttribute('class', `language-${lang[1]!.toLowerCase()}`)
  }

  /* Avoid wrapping a single child with an extra block tag inside <li> when not needed. */
  for (const c of children) next.appendChild(c)

  /* A heading/div/p styled with monospace font inside prose shouldn't turn the whole block into code;
     only inline spans are converted above. */
  return next
}

function wrapInlineStyles(doc: Document, children: Node[], style: string): Node | null {
  if (!style) return null
  const tags: string[] = []
  const family = /font-family\s*:\s*([^;]+)/i.exec(style)?.[1] ?? ''
  if (MONO_FONT.test(family)) tags.push('code')
  const weight = /font-weight\s*:\s*([^;]+)/i.exec(style)?.[1]?.trim().toLowerCase() ?? ''
  if (weight === 'bold' || weight === 'bolder' || (/^\d+$/.test(weight) && Number(weight) >= 600)) tags.push('strong')
  const fontStyle = /font-style\s*:\s*([^;]+)/i.exec(style)?.[1]?.trim().toLowerCase() ?? ''
  if (fontStyle === 'italic' || fontStyle === 'oblique') tags.push('em')
  const deco = /text-decoration(?:-line)?\s*:\s*([^;]+)/i.exec(style)?.[1]?.toLowerCase() ?? ''
  if (deco.includes('line-through')) tags.push('s')
  if (deco.includes('underline')) tags.push('u')

  if (tags.length === 0) return null
  let current: Node[] = children
  for (const t of tags) {
    const el = doc.createElement(t)
    for (const c of current) el.appendChild(c)
    current = [el]
  }
  return current[0] ?? null
}

/** Whether pasted HTML carries meaningful structure or inline formatting. */
export function hasSemanticHtml(html: string): boolean {
  if (!html.trim()) return false
  if (SEMANTIC_HTML_TAG.test(html)) return true
  const blocks = html.match(BLOCK_TAG_COUNT)
  return Boolean(blocks && blocks.length >= 2)
}

/**
 * Whether plain text clearly looks like Markdown (headings, fenced code, lists,
 * blockquotes, inline code, bold, or Markdown links). Conservative enough that
 * ordinary prose, stack traces, and bare URLs stay plain text.
 */
export function looksLikeMarkdown(text: string): boolean {
  const t = text.replace(/\r\n?/g, '\n')
  if (!t.trim()) return false

  /* Fenced code block. */
  if (/^[ \t]*(`{3,}|~{3,})/m.test(t)) return true

  const lines = t.split('\n')
  const headings = lines.filter((l) => /^#{1,6}[ \t]+\S/.test(l)).length
  const ordered = lines.filter((l) => /^[ \t]*\d+[.)][ \t]+\S/.test(l)).length
  const bullets = lines.filter((l) => /^[ \t]*[-*+][ \t]+\S/.test(l)).length
  const quotes = lines.filter((l) => /^[ \t]*>[ \t]+\S/.test(l)).length
  const hasBold = /\*\*[^*\s][^*\n]*\*\*|__[^_\s][^_\n]*__/.test(t)
  const hasCode = /`[^`\n]+`/.test(t)
  const hasLink = /\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/.test(t)
  const inlineSignals = (hasBold ? 1 : 0) + (hasCode ? 1 : 0) + (hasLink ? 1 : 0)

  if (headings > 0 && (ordered > 0 || bullets > 0 || quotes > 0 || inlineSignals > 0 || lines.length >= 2)) return true
  if (ordered >= 2 || bullets >= 2) return true
  if (quotes >= 1 && (lines.length >= 2 || inlineSignals > 0)) return true
  if (inlineSignals >= 1) return true
  if ((ordered === 1 || bullets === 1) && inlineSignals >= 1) return true
  return false
}

const SUPPORTED_BLOCKS = new Set([
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'blockquote',
  'codeBlock',
  'horizontalRule',
])

const SUPPORTED_MARKS = new Set(['bold', 'italic', 'strike', 'underline', 'code', 'link'])
const SUPPORTED_INLINE_ATOMS = new Set(['mention', 'taskref', 'docref', 'hardBreak'])

/** Parse plain-text Markdown into nodes safe for our comment TipTap schema. */
export function markdownToCommentNodes(text: string): DocNode[] {
  const raw = fromMarkdown(text) as DocNode
  return normalizeBlocks(raw.content ?? [])
}

/** Normalize an arbitrary ProseMirror doc/node list to nodes the comment editor supports. */
export function normalizeCommentDoc(body: unknown): CommentDoc {
  const doc = body as { content?: DocNode[] } | null
  const content = normalizeBlocks(Array.isArray(doc?.content) ? doc.content : [])
  return { type: 'doc', content: content.length > 0 ? content : [{ type: 'paragraph' }] }
}

function normalizeBlocks(nodes: readonly DocNode[]): DocNode[] {
  const out: DocNode[] = []
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue
    if (n.type === 'attachment' || n.type === 'preview' || n.type === 'gif') continue
    if (n.type === 'heading') {
      const level = Math.min(3, Math.max(1, Number(n.attrs?.level ?? 2)))
      out.push({ type: 'heading', attrs: { level }, content: normalizeInline(n.content ?? []) })
      continue
    }
    if (n.type === 'codeBlock') {
      const text = (n.content ?? []).map((c) => c.text ?? '').join('')
      out.push({
        type: 'codeBlock',
        ...(n.attrs?.language ? { attrs: { language: String(n.attrs.language) } } : {}),
        ...(text ? { content: [{ type: 'text', text }] } : {}),
      })
      continue
    }
    if (n.type === 'orderedList' || n.type === 'bulletList') {
      const items = (n.content ?? []).map((item) => {
        const inner = normalizeBlocks(item.content ?? [])
        return { type: 'listItem', content: inner.length > 0 ? inner : [{ type: 'paragraph' }] }
      })
      if (items.length > 0) out.push({ type: n.type, ...(n.attrs ? { attrs: n.attrs } : {}), content: items })
      continue
    }
    if (n.type === 'blockquote') {
      const inner = normalizeBlocks(n.content ?? [])
      if (inner.length > 0) out.push({ type: 'blockquote', content: inner })
      continue
    }
    if (n.type === 'callout' || n.type === 'details') {
      const inner = normalizeBlocks(n.content ?? [])
      out.push(...inner)
      continue
    }
    if (n.type === 'table') {
      const rows = n.content ?? []
      for (const row of rows) {
        const cells = (row.content ?? []).map((cell) => extractNodeText(cell).trim()).filter(Boolean)
        if (cells.length > 0) out.push({ type: 'paragraph', content: [{ type: 'text', text: cells.join(' | ') }] })
      }
      continue
    }
    if (n.type === 'paragraph') {
      const content = normalizeInline(n.content ?? [])
      out.push(content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' })
      continue
    }
    if (SUPPORTED_BLOCKS.has(n.type)) {
      out.push(n)
      continue
    }
    if (n.content && n.content.length > 0) {
      out.push(...normalizeBlocks(n.content))
    } else if (typeof n.text === 'string' && n.text.length > 0) {
      out.push({ type: 'paragraph', content: [{ type: 'text', text: n.text }] })
    }
  }
  return out
}

function normalizeInline(nodes: readonly DocNode[]): DocNode[] {
  const out: DocNode[] = []
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue
    if (SUPPORTED_INLINE_ATOMS.has(n.type)) {
      out.push(n)
      continue
    }
    if (n.type === 'text') {
      if (!n.text) continue
      const marks = (n.marks ?? []).filter(
        (m) => SUPPORTED_MARKS.has(m.type) && (m.type !== 'link' || ALLOWED_LINK.test(String(m.attrs?.href ?? ''))),
      )
      out.push(marks.length > 0 ? { type: 'text', text: n.text, marks } : { type: 'text', text: n.text })
    }
  }
  return out
}

function extractNodeText(node: DocNode): string {
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'hardBreak') return '\n'
  if (node.type === 'mention') return `@${String(node.attrs?.label ?? '')}`
  if (node.type === 'taskref') {
    const a = node.attrs ?? {}
    return `${a.key ? `${String(a.key)}-` : '#'}${String(a.number ?? '')} ${String(a.title ?? '')}`
  }
  if (node.type === 'docref') return String(node.attrs?.title ?? '')
  return (node.content ?? []).map(extractNodeText).join(node.type === 'paragraph' ? '\n' : '')
}

/** True when a doc contains only empty block(s) with no text or inline atoms. */
export function isDocEmpty(body: unknown): boolean {
  const doc = body as { content?: DocNode[] } | null
  const content = doc?.content ?? []
  if (content.length === 0) return true
  return content.every((n) => isNodeEmpty(n))
}

function isNodeEmpty(n: DocNode): boolean {
  if (n.type === 'text') return !(n.text && n.text.trim().length > 0)
  if (
    n.type === 'mention' ||
    n.type === 'taskref' ||
    n.type === 'docref' ||
    n.type === 'attachment' ||
    n.type === 'preview' ||
    n.type === 'gif'
  )
    return false
  if (n.type === 'codeBlock') return !(n.content ?? []).some((c) => c.text && c.text.trim().length > 0)
  return (n.content ?? []).every(isNodeEmpty)
}

/** Whether a comment body holds formatting, multiple blocks, or inline structure beyond a plain paragraph. */
export function hasRichFormat(body: unknown): boolean {
  const doc = body as { content?: DocNode[] } | null
  const blocks = (doc?.content ?? []).filter((n) => n.type !== 'attachment' && n.type !== 'preview' && n.type !== 'gif')
  if (blocks.length > 1) return true
  const walk = (n: DocNode): boolean => {
    if (n.type !== 'paragraph' && n.type !== 'text' && n.type !== 'mention' && n.type !== 'taskref' && n.type !== 'docref') return true
    if (n.marks && n.marks.length > 0) return true
    return (n.content ?? []).some(walk)
  }
  return blocks.some(walk)
}

/** Strip a leading `/note ` command from the first paragraph of a rich doc without losing formatting. */
export function stripNoteFromDoc(doc: CommentDoc): { note: boolean; doc: CommentDoc } {
  const blocks = doc.content.map((b) => ({ ...b }))
  const first = blocks[0]
  if (!first || first.type !== 'paragraph' || !first.content?.length) return { note: false, doc }
  const lead = first.content[0]
  if (!lead || lead.type !== 'text' || typeof lead.text !== 'string') return { note: false, doc }
  const match = /^\/note(?:\s+|$)/i.exec(lead.text)
  if (!match) return { note: false, doc }
  const rest = lead.text.slice(match[0].length)
  const nextInline = rest ? [{ ...lead, text: rest }, ...first.content.slice(1)] : first.content.slice(1)
  if (nextInline.length > 0) {
    blocks[0] = { ...first, content: nextInline }
  } else if (blocks.length > 1) {
    blocks.shift()
  } else {
    blocks[0] = { type: 'paragraph' }
  }
  return { note: true, doc: { type: 'doc', content: blocks } }
}

/** Append attachment nodes to a rich doc, keeping all formatted blocks intact. */
export function withAttachments(doc: CommentDoc, nodes: readonly unknown[]): CommentDoc {
  const clean = isDocEmpty(doc) ? [] : doc.content
  return { type: 'doc', content: [...clean, ...(nodes as DocNode[])] }
}

/**
 * Strip empty trailing/leading paragraphs around formatted content when sending
 * so comments don't carry awkward blank vertical padding.
 */
export function trimCommentDoc(doc: CommentDoc): CommentDoc {
  const list = [...doc.content]
  while (list.length > 0 && list[0]!.type === 'paragraph' && isNodeEmpty(list[0]!)) list.shift()
  while (list.length > 0 && list[list.length - 1]!.type === 'paragraph' && isNodeEmpty(list[list.length - 1]!)) list.pop()
  return { type: 'doc', content: list }
}

/** Non-prose nodes of a comment body (attachments, link previews, GIFs). */
export function extraNodes(body: unknown): DocNode[] {
  const doc = body as { content?: DocNode[] } | null
  return (doc?.content ?? []).filter((n) => n.type === 'attachment' || n.type === 'preview' || n.type === 'gif')
}
