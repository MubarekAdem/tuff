import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  hasRichFormat,
  hasSemanticHtml,
  isDocEmpty,
  looksLikeMarkdown,
  markdownToCommentNodes,
  normalizeCommentDoc,
  stripNoteFromDoc,
  trimCommentDoc,
} from '../src/data/pasteFormat.js'

const ANTIGRAVITY_SAMPLE = `### What went wrong (in plain English)

1. \`JJ-CRD-100075\` was printed normally (\`e2db2a2a\`, \`is_recovery = f\`), which moved it to **Handover Pending** (\`HANDOVER_PENDING\`).
2. Later, two recovery prints were unlocked (\`ab1c9893\`, then \`1d195ba6\`, both \`is_recovery = t\`). Recovery jobs are designed **not** to touch the card's status when they finish — they leave it in \`HANDOVER_PENDING\` (or \`ACTIVE\` if already handed over).
3. After the second recovery job (\`1d195ba6\`, created \`07:09:54Z\`) finished, the printer requested **view-again / reprint** (\`038077c8\`, \`07:14:16Z\`: *"Printer needs to reprint the card"*), and an admin approved it at \`07:14:40Z\`.
4. **The bug:** The approval code grabbed the **latest completed print job** (which was the recovery job \`1d195ba6\`, not the original normal job), put it back in the queue, and blindly changed the card's status back to \`PRINT_QUEUED\`.
5. When the printer marked \`1d195ba6\` completed again at \`07:16:34Z\`, the completion logic saw \`is_recovery = true\` and intentionally skipped updating the card's status — leaving the card permanently stuck at \`PRINT_QUEUED\`.`

test('looksLikeMarkdown detects structured Markdown and skips ordinary prose', () => {
  assert.equal(looksLikeMarkdown(ANTIGRAVITY_SAMPLE), true)
  assert.equal(looksLikeMarkdown('**bold** text'), true)
  assert.equal(looksLikeMarkdown('check `is_recovery = f`'), true)
  assert.equal(looksLikeMarkdown('1. first\n2. second'), true)
  assert.equal(looksLikeMarkdown('- alpha\n- beta'), true)
  assert.equal(looksLikeMarkdown('```ts\nconst x = 1\n```'), true)
  assert.equal(looksLikeMarkdown('See [docs](https://example.com/guide)'), true)

  assert.equal(looksLikeMarkdown('Just a normal comment sentence.'), false)
  assert.equal(looksLikeMarkdown('https://example.com/some/path'), false)
  assert.equal(looksLikeMarkdown('Meeting at 10:30 tomorrow.'), false)
  assert.equal(looksLikeMarkdown('   '), false)
})

test('markdownToCommentNodes preserves heading, ordered list, code, bold, and italic', () => {
  const nodes = markdownToCommentNodes(ANTIGRAVITY_SAMPLE)
  assert.equal(nodes[0]?.type, 'heading')
  assert.equal(nodes[0]?.attrs?.level, 3)
  assert.equal(nodes[1]?.type, 'orderedList')
  assert.equal(nodes[1]?.content?.length, 5)

  const firstItem = nodes[1]?.content?.[0]?.content?.[0]
  assert.equal(firstItem?.type, 'paragraph')
  const marks = JSON.stringify(firstItem?.content ?? [])
  assert.match(marks, /"type":"code"/)
  assert.match(marks, /JJ-CRD-100075/)
  assert.match(marks, /"type":"bold"/)
  assert.match(marks, /Handover Pending/)

  const thirdItem = JSON.stringify(nodes[1]?.content?.[2] ?? {})
  assert.match(thirdItem, /"type":"italic"/)
})

test('hasSemanticHtml recognizes rich clipboard HTML', () => {
  assert.equal(hasSemanticHtml('<h3>Title</h3><ol><li><code>abc</code></li></ol>'), true)
  assert.equal(hasSemanticHtml('<p>One</p><p>Two</p>'), true)
  assert.equal(hasSemanticHtml('<strong>bold</strong>'), true)
  assert.equal(hasSemanticHtml('<span>plain words</span>'), false)
  assert.equal(hasSemanticHtml(''), false)
})

test('normalizeCommentDoc strips unsupported wrappers and unsafe links', () => {
  const doc = normalizeCommentDoc({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 5 }, content: [{ type: 'text', text: 'Deep' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'bad', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
          { type: 'text', text: 'good', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
        ],
      },
      { type: 'callout', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'inside callout' }] }] },
    ],
  })
  assert.equal(doc.content[0]?.attrs?.level, 3)
  assert.equal(doc.content[1]?.content?.[0]?.marks, undefined)
  assert.equal(doc.content[1]?.content?.[1]?.marks?.[0]?.type, 'link')
  assert.equal(doc.content[2]?.type, 'paragraph')
  assert.equal(doc.content[2]?.content?.[0]?.text, 'inside callout')
})

test('stripNoteFromDoc removes /note prefix without flattening formatting', () => {
  const doc = {
    type: 'doc' as const,
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '/note ' },
          { type: 'text', text: 'important', marks: [{ type: 'bold' }] },
        ],
      },
      {
        type: 'orderedList',
        content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'step 1' }] }] }],
      },
    ],
  }
  const res = stripNoteFromDoc(doc)
  assert.equal(res.note, true)
  assert.equal(res.doc.content[0]?.type, 'paragraph')
  assert.equal(res.doc.content[0]?.content?.[0]?.text, 'important')
  assert.equal(res.doc.content[0]?.content?.[0]?.marks?.[0]?.type, 'bold')
  assert.equal(res.doc.content[1]?.type, 'orderedList')
})

test('hasRichFormat, isDocEmpty, and trimCommentDoc behave accurately', () => {
  assert.equal(isDocEmpty({ type: 'doc', content: [{ type: 'paragraph' }] }), true)
  assert.equal(isDocEmpty({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '   ' }] }] }), true)
  assert.equal(isDocEmpty({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] }), false)

  assert.equal(hasRichFormat({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'plain' }] }] }), false)
  assert.equal(
    hasRichFormat({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'bold', marks: [{ type: 'bold' }] }] }] }),
    true,
  )
  assert.equal(
    hasRichFormat({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'b' }] },
      ],
    }),
    true,
  )

  const trimmed = trimCommentDoc({
    type: 'doc',
    content: [{ type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: 'keep' }] }, { type: 'paragraph' }],
  })
  assert.equal(trimmed.content.length, 1)
  assert.equal(trimmed.content[0]?.content?.[0]?.text, 'keep')
})
