import { useEffect, useRef, useState } from 'react'
import { EditorContent, Extension, useEditor, type Editor as Tip } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { type EditorView } from '@tiptap/pm/view'
import { Mention, DocRef, TaskRef } from '../refs.js'
import { Autolink } from '../autolink.js'
import { type Named } from '../../data/doc.js'
import {
  cleanPastedHtml,
  hasSemanticHtml,
  isDocEmpty,
  looksLikeMarkdown,
  markdownToCommentNodes,
  normalizeCommentDoc,
  trimCommentDoc,
  type CommentDoc,
  type DocNode,
} from '../../data/pasteFormat.js'
import { BAR } from '../../data/words.js'
import { Icon } from '../glyphs.jsx'
import { api } from '../../data/api.js'
import { type Attached } from '../../data/upload.js'
import { useLinkCard } from '../../data/linkCard.js'
import { type Card, LinkCard } from '../LinkCard.jsx'
import { Avatar, NotTold } from './avatar.jsx'
import { type Pasted, useAttach } from './attach.jsx'

/**
 * A line to write on at the foot of a conversation.
 *
 * The same shape wherever something is said — a task, a document, an
 * announcement — now backed by TipTap so pasted rich text (headings, bold,
 * italic, inline code, code blocks, lists, quotes, links, and line breaks)
 * survives instead of being flattened by a single-line input.
 */
type Nameable = {
  kind?: 'doc'
  id: string
  number: number | null
  title: string
  project_id: string
  project_key?: string | null
  completed_at?: string | null
}

/** Somebody @ can name on a line: who they are and the face to show. */
type Nameable2 = {
  actor_id: string
  name: string
  avatar_url?: string | null | undefined
  /* An agent, and whether it will be told. */
  agent?: boolean | undefined
  may_give_work?: boolean | undefined
  connected_by_name?: string | null | undefined
}

/** Nothing typed, and nothing begun: one empty paragraph. */
function bare(e: Pick<Tip, 'state'>): boolean {
  const doc = e.state.doc
  return doc.childCount === 1 && (doc.firstChild?.content.size ?? 0) === 0
}

/**
 * Shift+Enter creates a new line (new paragraph, new list item, exit empty
 * list item, or newline in a code block), matching ChatComposer's behavior.
 */
const CommentLines = Extension.create({
  name: 'commentLines',
  priority: 1000,
  addKeyboardShortcuts: () => ({
    'Shift-Enter': ({ editor }) =>
      editor.commands.first(({ commands }) => [
        () => commands.newlineInCode(),
        () => commands.splitListItem('listItem'),
        () => commands.liftEmptyBlock(),
        () => commands.splitBlock(),
      ]),
  }),
})

function commentExtensions() {
  return [
    StarterKit.configure({
      link: { openOnClick: false, autolink: true, HTMLAttributes: { rel: 'noreferrer noopener' } },
      heading: { levels: [1, 2, 3] },
    }),
    Mention,
    TaskRef,
    DocRef,
    CommentLines,
    Autolink,
  ]
}

/** Plain text across paragraphs, preserving line breaks for `/note`, link cards, and emptiness checks. */
function editorText(e: Pick<Tip, 'state'>): string {
  return e.state.doc.textBetween(0, e.state.doc.content.size, '\n', ' ').trimEnd()
}

/** The ids a written doc names via mentions, in order, once each. */
function mentionIdsIn(node: unknown, out: string[] = []): string[] {
  const n = node as { type?: string; attrs?: { id?: unknown }; content?: unknown[] } | null
  if (n?.type === 'mention' && typeof n.attrs?.id === 'string' && !out.includes(n.attrs.id)) out.push(n.attrs.id)
  for (const c of n?.content ?? []) mentionIdsIn(c, out)
  return out
}

/**
 * Paste rich HTML (from Antigravity, VS Code, browsers, Notion, Slack, GitHub)
 * or Markdown plain text cleanly into a comment TipTap view, stripping dark-mode
 * inline colors/backgrounds and UI chrome buttons.
 */
function pasteSmart(view: EditorView, editor: Tip | null, data: { html?: string; text: string }): boolean {
  const inCode = view.state.selection.$from.parent.type.name === 'codeBlock'
  if (inCode) {
    if (data.text) {
      view.pasteText(data.text)
      return true
    }
    return false
  }
  const html = data.html ?? ''
  if (html && hasSemanticHtml(html)) {
    const cleaned = cleanPastedHtml(html)
    if (cleaned.trim()) {
      view.pasteHTML(cleaned)
      return true
    }
  }
  if (editor && looksLikeMarkdown(data.text)) {
    const nodes = markdownToCommentNodes(data.text)
    if (nodes.length > 0) {
      editor
        .chain()
        .focus()
        .insertContent(nodes as never)
        .run()
      return true
    }
  }
  return false
}

/**
 * @ on a line of plain words: who it could be, over the line, and what was
 * picked. Kept for compatibility with callers outside Composer.
 */
export function useNaming(value: string, onChange: (v: string) => void, people: readonly Nameable2[], onNamed: (n: Named) => void) {
  const asking = people.length ? /(?:^|\s)@([\p{L}\p{N}._-]{0,32})$/u.exec(value) : null
  const callable = asking ? people.filter((p) => p.name.toLowerCase().includes(asking[1]!.toLowerCase())).slice(0, 8) : []
  const [called, setCalled] = useState(0)
  const [shut, setShut] = useState<string | null>(null)
  const open = asking !== null && callable.length > 0 && shut !== value
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new name being called starts at the first match
  useEffect(() => setCalled(0), [asking?.[1]])
  const pick = (p: Nameable2) => {
    if (!asking) return
    const label = `@${p.name}`
    const start = value.length - asking[0].length + (asking[0].startsWith('@') ? 0 : 1)
    onChange(`${value.slice(0, start)}${label} `)
    onNamed({ label, node: { type: 'mention', attrs: { id: p.actor_id, label: p.name } } })
  }
  const key = (e: React.KeyboardEvent): boolean => {
    if (!open) return false
    if (e.key === 'ArrowDown') setCalled((i) => (i + 1) % callable.length)
    else if (e.key === 'ArrowUp') setCalled((i) => (i - 1 + callable.length) % callable.length)
    else if (e.key === 'Enter' || e.key === 'Tab') {
      const p = callable[called] ?? callable[0]
      if (p) pick(p)
    } else if (e.key === 'Escape') setShut(value)
    else return false
    e.preventDefault()
    e.stopPropagation()
    return true
  }
  const list = open && (
    <div
      data-mention-list
      data-menu
      className="absolute bottom-full left-0 z-40 mb-2 max-h-[300px] w-[260px] max-w-full overflow-y-auto py-1 bg-surface"
      style={{ borderRadius: 'var(--r-card)', boxShadow: 'var(--card-shadow)', border: '1px solid var(--line)' }}
    >
      {callable.map((p, i) => (
        <button
          key={p.actor_id}
          type="button"
          data-mention-row={p.actor_id}
          onMouseDown={(e) => {
            e.preventDefault()
            pick(p)
          }}
          onMouseEnter={() => setCalled(i)}
          className="flex w-full items-center gap-3 px-3 text-left text-base text-ink"
          style={{ height: 'var(--row-h)', background: i === called ? 'var(--hover)' : undefined }}
        >
          <Avatar id={p.actor_id} name={p.name} url={p.avatar_url ?? null} size={20} />
          <span className="min-w-px flex-1 truncate">{p.name}</span>
          <NotTold p={p} />
        </button>
      ))}
    </div>
  )
  return { open, list, key }
}

type Calling = { from: number; q: string; kind: '@' | '#' } | null

export function Composer({
  value,
  onChange,
  onSend,
  placeholder,
  testId,
  projectId = null,
  people = [],
  autoFocus = false,
  beside,
  under,
}: {
  /** Under the field, given the ids the line's @ names now: who sending it wakes. */
  under?: (named: readonly string[]) => React.ReactNode
  /** Beside the send button: how it reaches an agent at work. */
  beside?: React.ReactNode
  /** Takes the caret when it appears — the line in a card opened to write on. */
  autoFocus?: boolean
  value: string
  onChange: (v: string) => void
  onSend: (v: string, attached: readonly Attached[], named: readonly Named[], card?: Card | null, doc?: CommentDoc) => void
  placeholder: string
  testId?: string
  /** Where a file put on this line becomes a row, and what # can name. Null: no clip and no #. */
  projectId?: string | null
  /** Who @ can name — the people of the thing's project. None: no @. */
  people?: readonly Nameable2[]
}) {
  const attach = useAttach(projectId)
  const link = useLinkCard(value)
  const [empty, setEmpty] = useState(true)
  const [calling, setCalling] = useState<Calling>(null)
  const [found, setFound] = useState<Nameable[]>([])
  const [chose, setChose] = useState(0)
  const [namedIdsNow, setNamedIdsNow] = useState<string[]>([])

  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const attachRef = useRef(attach)
  attachRef.current = attach
  const peopleRef = useRef(people)
  peopleRef.current = people
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const lastEmitted = useRef(value)
  const editorRef = useRef<Tip | null>(null)
  const sendRef = useRef<() => void>(() => {})

  const callable = calling?.kind === '@' ? people.filter((p) => p.name.toLowerCase().includes(calling.q.toLowerCase())).slice(0, 8) : []
  const offered = calling?.kind === '#' ? found : []
  const live = useRef({ calling, chose, callable, offered })
  live.current = { calling, chose, callable, offered }

  const q = calling?.kind === '#' ? calling.q : null
  useEffect(() => {
    if (q === null || !projectId) return setFound([])
    let alive = true
    const wait = setTimeout(
      () => {
        void api<{ tasks: Nameable[] }>(`/projects/${projectId}/nameable?q=${encodeURIComponent(q.trim())}`)
          .then((r) => alive && (setFound(r.tasks), setChose(0)))
          .catch(() => alive && setFound([]))
      },
      q.trim() ? 120 : 0,
    )
    return () => {
      alive = false
      clearTimeout(wait)
    }
  }, [q, projectId])

  const watch = (e: Tip) => {
    const { $from, empty: collapsed } = e.state.selection
    if (!collapsed) return setCalling(null)
    const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
    const person = peopleRef.current.length ? /(?:^|\s)@([\p{L}\p{N}._-]{0,32})$/u.exec(before) : null
    const work = projectIdRef.current ? /(?:^|\s)#([^#\n]{0,40})$/u.exec(before) : null
    const hit = person ?? work
    if (!hit) return setCalling(null)
    setCalling({ from: $from.pos - hit[1]!.length - 1, q: hit[1] ?? '', kind: person ? '@' : '#' })
    setChose(0)
  }

  const pickPerson = (p: Nameable2) => {
    const e = editorRef.current
    const now = live.current.calling
    if (!e || !now) return
    const to = e.state.selection.$from.pos
    e.chain()
      .focus()
      .deleteRange({ from: now.from, to })
      .insertContent([
        { type: 'mention', attrs: { id: p.actor_id, label: p.name } },
        { type: 'text', text: ' ' },
      ])
      .run()
    setCalling(null)
  }

  const pickNameable = (t: Nameable) => {
    const e = editorRef.current
    const now = live.current.calling
    if (!e || !now) return
    const to = e.state.selection.$from.pos
    const node =
      t.kind === 'doc'
        ? { type: 'docref', attrs: { id: t.id, projectId: t.project_id, number: t.number, title: t.title } }
        : {
            type: 'taskref',
            attrs: { id: t.id, projectId: t.project_id, number: t.number, key: t.project_key ?? null, title: t.title },
          }
    e.chain()
      .focus()
      .deleteRange({ from: now.from, to })
      .insertContent([node, { type: 'text', text: ' ' }])
      .run()
    setCalling(null)
    setFound([])
  }

  const putBack = (p: Pasted) => {
    const e = editorRef.current
    const view = e?.view
    if (!e || !view || view.isDestroyed) return
    view.focus()
    if (!pasteSmart(view, e, p)) view.pasteText(p.text)
  }

  const editor = useEditor({
    autofocus: autoFocus ? 'end' : false,
    extensions: commentExtensions(),
    editorProps: {
      attributes: {
        class: 'outline-none max-h-[260px] overflow-y-auto',
        ...(testId ? { 'data-testid': testId } : {}),
        'data-placeholder': placeholder,
        'aria-label': placeholder,
      },
      handlePaste: (view, event) => {
        const data = event.clipboardData
        if (attachRef.current.take(data, putBack)) return true
        if (!data) return false
        return pasteSmart(view, editorRef.current, {
          html: data.getData('text/html'),
          text: data.getData('text/plain'),
        })
      },
      handleKeyDown: (view, event) => {
        const now = live.current
        const count = now.calling?.kind === '@' ? now.callable.length : now.calling?.kind === '#' ? now.offered.length : 0
        if (now.calling && count > 0) {
          if (event.key === 'ArrowDown') {
            setChose((i) => (i + 1) % count)
            return true
          }
          if (event.key === 'ArrowUp') {
            setChose((i) => (i - 1 + count) % count)
            return true
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            if (now.calling.kind === '@') {
              const p = now.callable[now.chose] ?? now.callable[0]
              if (p) pickPerson(p)
            } else {
              const t = now.offered[now.chose] ?? now.offered[0]
              if (t) pickNameable(t)
            }
            return true
          }
          if (event.key === 'Escape') {
            setCalling(null)
            return true
          }
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          const kind = view.state.selection.$from.parent.type.name
          const inList = view.state.selection.$from.node(-1)?.type.name === 'listItem'
          if ((kind === 'codeBlock' || inList) && !(event.metaKey || event.ctrlKey)) return false
          event.preventDefault()
          sendRef.current()
          return true
        }
        return false
      },
    },
    onCreate: ({ editor: e }) => {
      editorRef.current = e
      setEmpty(bare(e))
      if (value) {
        lastEmitted.current = value
        e.commands.setContent(value)
      }
    },
    onUpdate: ({ editor: e }) => {
      editorRef.current = e
      setEmpty(bare(e))
      const text = editorText(e)
      lastEmitted.current = text
      onChangeRef.current(text)
      setNamedIdsNow(mentionIdsIn(e.getJSON()))
      watch(e)
    },
    onSelectionUpdate: ({ editor: e }) => {
      watch(e)
    },
  })

  editorRef.current = editor

  /* Keep the editor aligned when the parent resets `value` to '' or restores it after an error. */
  useEffect(() => {
    if (!editor || value === lastEmitted.current) return
    lastEmitted.current = value
    if (!value) {
      editor.commands.clearContent(true)
      setEmpty(true)
      setNamedIdsNow([])
    } else if (looksLikeMarkdown(value)) {
      editor.commands.setContent({ type: 'doc', content: markdownToCommentNodes(value) } as never)
      setEmpty(false)
    } else {
      editor.commands.setContent(value)
      setEmpty(false)
    }
  }, [editor, value])

  const ready = !empty || value.trim() !== '' || attach.held.length > 0 || attach.uploading
  const sending = useRef(false)
  const send = async () => {
    if (!ready || sending.current) return
    sending.current = true
    try {
      const e = editorRef.current
      const rawDoc = e ? trimCommentDoc(e.getJSON() as CommentDoc) : { type: 'doc' as const, content: [] }
      const words = e ? editorText(e) : value
      const card = link.card
      if (!words.trim() && isDocEmpty(rawDoc) && attach.held.length === 0 && !attach.uploading) return
      if (attach.uploading) await attach.ready()
      const spent = attach.spend()
      if (e) {
        e.commands.clearContent(true)
        lastEmitted.current = ''
        setEmpty(true)
        setNamedIdsNow([])
        setCalling(null)
      }
      link.reset()
      onSend(words, spent, [], card, rawDoc)
    } finally {
      sending.current = false
    }
  }
  sendRef.current = () => void send()

  const showMentions = calling?.kind === '@' && callable.length > 0
  const showNameables = calling?.kind === '#' && found.length > 0

  return (
    <div className="relative flex w-full flex-col">
      {attach.strip && <div className="pb-2">{attach.strip}</div>}
      {link.card && (
        <div className="px-2 pb-2">
          <LinkCard card={link.card} onRemove={link.remove} />
        </div>
      )}
      {showMentions && (
        <div
          data-mention-list
          data-menu
          className="absolute bottom-full left-0 z-40 mb-2 max-h-[300px] w-[260px] max-w-full overflow-y-auto py-1 bg-surface"
          style={{ borderRadius: 'var(--r-card)', boxShadow: 'var(--card-shadow)', border: '1px solid var(--line)' }}
        >
          {callable.map((p, i) => (
            <button
              key={p.actor_id}
              type="button"
              data-mention-row={p.actor_id}
              onMouseDown={(e) => {
                e.preventDefault()
                pickPerson(p)
              }}
              onMouseEnter={() => setChose(i)}
              className="flex w-full items-center gap-3 px-3 text-left text-base text-ink"
              style={{ height: 'var(--row-h)', background: i === chose ? 'var(--hover)' : undefined }}
            >
              <Avatar id={p.actor_id} name={p.name} url={p.avatar_url ?? null} size={20} />
              <span className="min-w-px flex-1 truncate">{p.name}</span>
              <NotTold p={p} />
            </button>
          ))}
        </div>
      )}
      {showNameables && (
        <div
          data-name-list
          data-menu
          className="absolute bottom-full left-0 z-40 mb-2 max-h-[300px] w-[360px] max-w-full overflow-y-auto py-1 bg-surface"
          style={{ borderRadius: 'var(--r-card)', boxShadow: 'var(--card-shadow)', border: '1px solid var(--line)' }}
        >
          {found.map((t, i) => (
            <button
              key={t.id}
              type="button"
              data-name-row={t.id}
              onMouseDown={(e) => {
                e.preventDefault()
                pickNameable(t)
              }}
              onMouseEnter={() => setChose(i)}
              className="flex w-full items-center gap-3 px-3 text-left text-base text-ink"
              style={{ height: 'var(--row-h)', background: i === chose ? 'var(--hover)' : undefined }}
            >
              {t.kind === 'doc' ? (
                <span className="flex shrink-0 items-center text-ink-3">
                  <Icon name="doc" size={14} />
                </span>
              ) : (
                <span className="shrink-0 font-mono text-xs tabular-nums text-ink-3">
                  {t.project_key ? `${t.project_key}-${t.number}` : `#${t.number}`}
                </span>
              )}
              <span className="truncate">{t.title}</span>
            </button>
          ))}
        </div>
      )}
      <div
        className="comment-field flex min-h-10 w-full items-end gap-2 px-2 py-1.5 bg-track"
        style={{ borderRadius: 20 }}
        onDragOver={(e) => projectId && e.preventDefault()}
        onDrop={(e) => {
          if (attach.take(e.dataTransfer)) e.preventDefault()
        }}
      >
        <div className="flex shrink-0 items-center self-end">{attach.clip}</div>
        <div className="min-w-px flex-1 self-center py-0.5 text-base" style={{ color: 'var(--ink)', letterSpacing: 'var(--track-body)' }}>
          <EditorContent editor={editor} />
        </div>
        <div className="flex shrink-0 items-center gap-2 self-end">
          {beside}
          <button
            type="button"
            aria-label={BAR.send}
            onClick={() => void send()}
            className="flex shrink-0 items-center"
            style={{ color: ready ? 'var(--accent)' : 'var(--n-5)' }}
          >
            <Icon name="send" size={28} />
          </button>
        </div>
      </div>
      {under?.(namedIdsNow)}
    </div>
  )
}

/**
 * Rich inline editor for editing an existing comment without flattening its
 * headings, lists, inline code, bold/italic, links, or mentions.
 */
export function CommentEditField({
  initial,
  people = [],
  testId = 'edit-comment-field',
  onSave,
  onCancel,
}: {
  initial: unknown
  people?: readonly Nameable2[]
  testId?: string
  onSave: (doc: CommentDoc) => void
  onCancel: () => void
}) {
  const [calling, setCalling] = useState<Calling>(null)
  const [chose, setChose] = useState(0)
  const dropped = useRef(false)
  const editorRef = useRef<Tip | null>(null)
  const peopleRef = useRef(people)
  peopleRef.current = people
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  const callable = calling?.kind === '@' ? people.filter((p) => p.name.toLowerCase().includes(calling.q.toLowerCase())).slice(0, 8) : []
  const live = useRef({ calling, chose, callable })
  live.current = { calling, chose, callable }

  const watch = (e: Tip) => {
    const { $from, empty: collapsed } = e.state.selection
    if (!collapsed || !peopleRef.current.length) return setCalling(null)
    const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
    const person = /(?:^|\s)@([\p{L}\p{N}._-]{0,32})$/u.exec(before)
    if (!person) return setCalling(null)
    setCalling({ from: $from.pos - person[1]!.length - 1, q: person[1] ?? '', kind: '@' })
    setChose(0)
  }

  const pickPerson = (p: Nameable2) => {
    const e = editorRef.current
    const now = live.current.calling
    if (!e || !now) return
    const to = e.state.selection.$from.pos
    e.chain()
      .focus()
      .deleteRange({ from: now.from, to })
      .insertContent([
        { type: 'mention', attrs: { id: p.actor_id, label: p.name } },
        { type: 'text', text: ' ' },
      ])
      .run()
    setCalling(null)
  }

  const saveNow = () => {
    const e = editorRef.current
    if (!e) return
    onSaveRef.current(trimCommentDoc(e.getJSON() as CommentDoc))
  }

  const editor = useEditor({
    content: normalizeCommentDoc(initial) as never,
    autofocus: 'end',
    extensions: commentExtensions(),
    editorProps: {
      attributes: {
        class: 'outline-none max-h-[320px] overflow-y-auto',
        'data-testid': testId,
      },
      handlePaste: (view, event) => {
        const data = event.clipboardData
        if (!data) return false
        return pasteSmart(view, editorRef.current, {
          html: data.getData('text/html'),
          text: data.getData('text/plain'),
        })
      },
      handleKeyDown: (view, event) => {
        const now = live.current
        if (now.calling?.kind === '@' && now.callable.length > 0) {
          if (event.key === 'ArrowDown') {
            setChose((i) => (i + 1) % now.callable.length)
            return true
          }
          if (event.key === 'ArrowUp') {
            setChose((i) => (i - 1 + now.callable.length) % now.callable.length)
            return true
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            const p = now.callable[now.chose] ?? now.callable[0]
            if (p) pickPerson(p)
            return true
          }
          if (event.key === 'Escape') {
            setCalling(null)
            return true
          }
        }
        if (event.key === 'Escape') {
          dropped.current = true
          onCancelRef.current()
          return true
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          const kind = view.state.selection.$from.parent.type.name
          const inList = view.state.selection.$from.node(-1)?.type.name === 'listItem'
          if ((kind === 'codeBlock' || inList) && !(event.metaKey || event.ctrlKey)) return false
          event.preventDefault()
          saveNow()
          return true
        }
        return false
      },
    },
    onCreate: ({ editor: e }) => {
      editorRef.current = e
    },
    onUpdate: ({ editor: e }) => {
      editorRef.current = e
      watch(e)
    },
    onSelectionUpdate: ({ editor: e }) => {
      watch(e)
    },
    onBlur: () => {
      if (dropped.current) {
        dropped.current = false
        return
      }
      saveNow()
    },
  })

  editorRef.current = editor

  return (
    <span className="comment-field relative flex flex-col">
      {calling?.kind === '@' && callable.length > 0 && (
        <div
          data-mention-list
          data-menu
          className="absolute bottom-full left-0 z-40 mb-2 max-h-[300px] w-[260px] max-w-full overflow-y-auto py-1 bg-surface"
          style={{ borderRadius: 'var(--r-card)', boxShadow: 'var(--card-shadow)', border: '1px solid var(--line)' }}
        >
          {callable.map((p, i) => (
            <button
              key={p.actor_id}
              type="button"
              data-mention-row={p.actor_id}
              onMouseDown={(e) => {
                e.preventDefault()
                pickPerson(p)
              }}
              onMouseEnter={() => setChose(i)}
              className="flex w-full items-center gap-3 px-3 text-left text-base text-ink"
              style={{ height: 'var(--row-h)', background: i === chose ? 'var(--hover)' : undefined }}
            >
              <Avatar id={p.actor_id} name={p.name} url={p.avatar_url ?? null} size={20} />
              <span className="min-w-px flex-1 truncate">{p.name}</span>
              <NotTold p={p} />
            </button>
          ))}
        </div>
      )}
      <div
        className="w-full rounded-[var(--r-row)] px-2 py-1 text-base leading-[1.5] bg-track text-ink"
        style={{ letterSpacing: 'var(--track-body)' }}
      >
        <EditorContent editor={editor} />
      </div>
    </span>
  )
}

/** Convenience builder for turning a pasted attachment list into attachment doc nodes. */
export function attachmentNodes(attached: readonly Attached[]): DocNode[] {
  return attached.map((a) => ({
    type: 'attachment',
    attrs: {
      fileId: a.id,
      name: a.name,
      kind: a.kind,
      ...(a.pixelWidth && a.pixelHeight ? { pixelWidth: a.pixelWidth, pixelHeight: a.pixelHeight } : {}),
      ...(a.blur ? { blur: a.blur } : {}),
      ...(a.head ? { head: a.head } : {}),
    },
  }))
}
