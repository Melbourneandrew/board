import { fromHtml } from 'hast-util-from-html'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { visit } from 'unist-util-visit'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { MESSAGE_TEXT_MAX } from '../src/contract/schemas.ts'

// A message's text as the inspector renders it: markdown, with each mention as who it names.

let message: typeof import('../src/inspect/app/message.tsx')

beforeAll(async () => {
  // The page's modules read their meta tags, the address bar, and the window when they load.
  vi.stubGlobal('document', { querySelector: () => null })
  vi.stubGlobal('location', { pathname: '/', search: '', origin: 'http://127.0.0.1' })
  vi.stubGlobal('addEventListener', () => {})
  message = await import('../src/inspect/app/message.tsx')
})

const NAMES = {
  'vercel:user:u_julian': 'julian',
  'vercel:user:u_ada': 'ada',
  'tailscale:user:julian@acme.dev': 'julian',
  'tailscale:user:_joe_@acme.dev': 'joe',
  'ada@acme.dev': 'ada',
  'custom:user:a[b': 'alice',
  'tailscale:user:a`b@acme.dev': 'ab',
}

type Shown = {
  /** What a reader sees, as one line. */
  text: string
  /** Each mention: what it reads as, and the ID its tooltip gives. */
  mentions: { shown: string; id: unknown }[]
  /** Each link: what it reads as, and where it goes. */
  links: { shown: string; href: unknown }[]
  /** Each image: what it says it shows, and where it's from. */
  images: { alt: unknown; src: unknown }[]
  /** Which elements other than paragraphs, mentions, links, and images the text has, such as `em` or `code`. */
  marks: string[]
}

type HtmlNode = ReturnType<typeof fromHtml>['children'][number]
const textOf = (node: HtmlNode): string => {
  let text = ''
  visit(node, 'text', (t) => {
    text += t.value
  })
  return text
}

/** What the page shows for a message's text. */
function render(text: string, names: Record<string, string> = NAMES): Shown {
  const tree = fromHtml(renderToStaticMarkup(createElement(message.Text, { text, names })), { fragment: true })
  const shown: Shown = { text: textOf(tree as unknown as HtmlNode).replace(/\s+/g, ' ').trim(), mentions: [], links: [], images: [], marks: [] }
  visit(tree, 'element', (el) => {
    const classes = (el.properties.className as string[] | undefined) ?? []
    if (classes.includes('mention')) shown.mentions.push({ shown: textOf(el), id: el.properties.title })
    else if (el.tagName === 'a') shown.links.push({ shown: textOf(el), href: el.properties.href })
    else if (el.tagName === 'img') shown.images.push({ alt: el.properties.alt, src: el.properties.src })
    // React's server render adds a `<link rel=preload>` for each image, which isn't the message's.
    else if (!['div', 'p', 'br', 'link'].includes(el.tagName) && !classes.includes('text')) shown.marks.push(el.tagName)
  })
  return shown
}

describe('a mention in a message, as the inspector shows it', () => {
  it('reads as who it names', () => {
    expect(render('@[vercel:user:u_julian] can you look?')).toEqual({ text: '@julian can you look?', mentions: [{ shown: '@julian', id: 'vercel:user:u_julian' }], links: [], images: [], marks: [] })
  })

  it('reads as who it names when its ID holds an email', () => {
    expect(render('@[tailscale:user:julian@acme.dev] can you look?')).toEqual({
      text: '@julian can you look?',
      mentions: [{ shown: '@julian', id: 'tailscale:user:julian@acme.dev' }],
      links: [],
      images: [], marks: [],
    })
  })

  it('reads as who it names when it is an email', () => {
    expect(render('@[ada@acme.dev] can you look?')).toEqual({ text: '@ada can you look?', mentions: [{ shown: '@ada', id: 'ada@acme.dev' }], links: [], images: [], marks: [] })
  })

  it('reads as who it names when its ID holds what markdown would read as emphasis', () => {
    expect(render('@[tailscale:user:_joe_@acme.dev] can you look?')).toEqual({
      text: '@joe can you look?',
      mentions: [{ shown: '@joe', id: 'tailscale:user:_joe_@acme.dev' }],
      links: [],
      images: [], marks: [],
    })
  })

  it('reads as who it names when its ID holds a [, <, or ` that starts no markdown', () => {
    expect(render('@[custom:user:a[b] can you look?')).toEqual({ text: '@alice can you look?', mentions: [{ shown: '@alice', id: 'custom:user:a[b' }], links: [], images: [], marks: [] })
    expect(render('@[tailscale:user:a`b@acme.dev] can you look?')).toEqual({
      text: '@ab can you look?',
      mentions: [{ shown: '@ab', id: 'tailscale:user:a`b@acme.dev' }],
      links: [],
      images: [],
      marks: [],
    })
    expect(render('@[custom:a<b] hi', {})).toMatchObject({ text: '@custom:a<b hi', mentions: [{ shown: '@custom:a<b', id: 'custom:a<b' }], links: [] })
    // A code span opens at a run's first backtick only, and this one's is never closed.
    expect(render('@[custom:a``b] c`', {})).toMatchObject({ text: '@custom:a``b c`', mentions: [{ shown: '@custom:a``b', id: 'custom:a``b' }], marks: [] })
    // An escaped `[` or `<` starts nothing: no label that `[b]:` defines, and no autolink.
    expect(render('@[custom:a\\[b]\n\n[b]: /u', {})).toMatchObject({ mentions: [{ shown: '@custom:a\\[b', id: 'custom:a\\[b' }], links: [] })
    expect(render('@[custom:\\<https://acme.dev>]', {})).toMatchObject({ mentions: [{ shown: '@custom:\\<https://acme.dev>', id: 'custom:\\<https://acme.dev>' }], links: [] })
    // A `]` ends an ID, as in board, though markdown would read `\]` as no `]`.
    expect(render('@[custom:a\\](/u)', {})).toMatchObject({ text: '@custom:a\\(/u)', mentions: [{ shown: '@custom:a\\', id: 'custom:a\\' }], links: [] })
  })

  it('reads as written when the page knows no name for it, markdown in its ID and all', () => {
    expect(render('@[acme:_a_*b*__c__~d~\\e] hi', {})).toEqual({
      text: '@acme:_a_*b*__c__~d~\\e hi',
      mentions: [{ shown: '@acme:_a_*b*__c__~d~\\e', id: 'acme:_a_*b*__c__~d~\\e' }],
      links: [],
      images: [], marks: [],
    })
  })

  it('reads as who it names after a backslash, as board reads it', () => {
    expect(render('\\@[vercel:user:u_ada] and team\\@[ada@acme.dev]')).toEqual({
      text: '@ada and team@ada',
      mentions: [
        { shown: '@ada', id: 'vercel:user:u_ada' },
        { shown: '@ada', id: 'ada@acme.dev' },
      ],
      links: [],
      images: [],
      marks: [],
    })
  })

  it('reads as who it names in markdown around it, beside an email that links', () => {
    expect(render('**@[ada@acme.dev]** and *@[tailscale:user:julian@acme.dev]*, mail grace@acme.dev')).toEqual({
      text: '@ada and @julian, mail grace@acme.dev',
      mentions: [
        { shown: '@ada', id: 'ada@acme.dev' },
        { shown: '@julian', id: 'tailscale:user:julian@acme.dev' },
      ],
      links: [{ shown: 'grace@acme.dev', href: 'mailto:grace@acme.dev' }],
      images: [], marks: ['strong', 'em'],
    })
  })

  it("isn't one in code, in a link's text, or after a word", () => {
    expect(render('`@[ada@acme.dev]`')).toMatchObject({ text: '@[ada@acme.dev]', mentions: [], marks: ['code'] })
    expect(render('[ask @[ada@acme.dev]](https://acme.dev)')).toMatchObject({ mentions: [], links: [{ shown: 'ask @[ada@acme.dev]', href: 'https://acme.dev' }] })
    expect(render('team@[ada]')).toMatchObject({ text: 'team@[ada]', mentions: [] })
    expect(render('snake_@[ada]')).toMatchObject({ text: 'snake_@[ada]', mentions: [] })
    // An escaped `[` isn't `@[`, to board either.
    expect(render('@\\[ada@acme.dev]')).toMatchObject({ text: '@[ada@acme.dev]', mentions: [] })
  })
})

describe('a mention beside markdown that could be a link', () => {
  it('reads as who it names when what follows makes no link of it', () => {
    expect(render('@[vercel:user:u_ada][guide](/docs)')).toEqual({ text: '@adaguide', mentions: [{ shown: '@ada', id: 'vercel:user:u_ada' }], links: [{ shown: 'guide', href: '/docs' }], images: [], marks: [] })
    expect(render('@[vercel:user:u_ada](please review this)')).toEqual({ text: '@ada(please review this)', mentions: [{ shown: '@ada', id: 'vercel:user:u_ada' }], links: [], images: [], marks: [] })
    expect(render('@[ada@acme.dev][unresolved]')).toEqual({ text: '@ada[unresolved]', mentions: [{ shown: '@ada', id: 'ada@acme.dev' }], links: [], images: [], marks: [] })
  })

  it('reads as who it names when a reference after it is undefined, though it is defined', () => {
    expect(render('@[vercel:user:u_ada][guide](/docs)\n\n[vercel:user:u_ada]: /bar')).toEqual({
      text: '@adaguide',
      mentions: [{ shown: '@ada', id: 'vercel:user:u_ada' }],
      links: [{ shown: 'guide', href: '/docs' }],
      images: [],
      marks: [],
    })
  })

  it("keeps it as written in an image's alt", () => {
    expect(render('![@[vercel:user:u_ada]](/avatar)')).toEqual({ text: '', mentions: [], links: [], images: [{ alt: '@[vercel:user:u_ada]', src: '/avatar' }], marks: [] })
  })
})

describe('a link outside a mention', () => {
  it('links an email or a URL in text', () => {
    expect(render('mail ada@acme.dev or see www.acme.dev')).toEqual({
      text: 'mail ada@acme.dev or see www.acme.dev',
      mentions: [],
      links: [
        { shown: 'ada@acme.dev', href: 'mailto:ada@acme.dev' },
        { shown: 'www.acme.dev', href: 'http://www.acme.dev' },
      ],
      images: [], marks: [],
    })
  })

  it('links what the author wrote as a link, after an @ too', () => {
    const ada = [{ shown: 'ada@acme.dev', href: 'mailto:ada@acme.dev' }]
    expect(render('@[[ada@acme.dev](mailto:ada@acme.dev)]')).toMatchObject({ mentions: [], links: ada })
    expect(render('@[<ada@acme.dev>]')).toMatchObject({ mentions: [], links: ada })
    const docs = [{ shown: 'docs', href: 'https://acme.dev/docs' }]
    expect(render('@[docs](https://acme.dev/docs)')).toMatchObject({ text: '@docs', mentions: [], links: docs })
    expect(render('@[docs](<https://acme.dev/docs> "The docs")')).toMatchObject({ text: '@docs', mentions: [], links: docs })
    expect(render('@[docs][guide]\n\n[guide]: https://acme.dev/docs')).toMatchObject({ text: '@docs', mentions: [], links: docs })
    expect(render('@[docs]\n\n[docs]: https://acme.dev/docs')).toMatchObject({ text: '@docs', mentions: [], links: docs })
    expect(render('@[docs][]\n\n[docs]: https://acme.dev/docs')).toMatchObject({ text: '@docs', mentions: [], links: docs })
    expect(render('@[docs](not a link)\n\n[docs]: https://acme.dev/docs')).toMatchObject({ text: '@docs(not a link)', mentions: [], links: docs })
  })

  it('links, or makes code of, what the author wrote in what would be an ID', () => {
    expect(render('@[a[b](/u)')).toMatchObject({ text: '@[ab', mentions: [], links: [{ shown: 'b', href: '/u' }] })
    expect(render('@[a[b]\n\n[b]: /u')).toMatchObject({ text: '@[ab', mentions: [], links: [{ shown: 'b', href: '/u' }] })
    expect(render('@[a\\[b](/u)')).toMatchObject({ text: '@a[b', mentions: [], links: [{ shown: 'a[b', href: '/u' }] })
    expect(render('@[x:<https://acme.dev>]')).toMatchObject({ text: '@[x:https://acme.dev]', mentions: [], links: [{ shown: 'https://acme.dev', href: 'https://acme.dev' }] })
    expect(render('@[a`b] c`')).toMatchObject({ text: '@[ab] c', mentions: [], marks: ['code'] })
  })
})

describe('a long message', () => {
  /** What the page shows for a message's text, and how long it took, in milliseconds. */
  const timed = (text: string) => {
    const start = performance.now()
    const shown = render(text, {})
    return { shown, ms: performance.now() - start }
  }

  // Each `@[` reads as a mention until what's after it says it isn't one, which a page that read to
  // the end from every `@[` would take seconds to find in a message as long as board takes.
  it('shows as written, quickly, when it opens mentions it never closes', () => {
    const openers = '@['.repeat(MESSAGE_TEXT_MAX / 2)
    const { shown, ms } = timed(openers)
    expect(shown).toEqual({ text: openers, mentions: [], links: [], images: [], marks: [] })
    expect(ms).toBeLessThan(500)
  })

  it('shows the link its last `[` opens, quickly, after mentions it never closes', () => {
    const openers = '@['.repeat(MESSAGE_TEXT_MAX / 2 - 10)
    const { shown, ms } = timed(`${openers}docs](/u)`)
    expect(shown).toEqual({ text: `${openers.slice(0, -1)}docs`, mentions: [], links: [{ shown: 'docs', href: '/u' }], images: [], marks: [] })
    expect(ms).toBeLessThan(500)
  })
})
