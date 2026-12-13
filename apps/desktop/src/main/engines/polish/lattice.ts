import {
  ACRONYMS,
  CLAUSE_OPENERS,
  COMPOUNDS,
  CONTRACTION_SUFFIXES,
  CORRECTION_CUES,
  ENUMERATOR_LEADS,
  ENUMERATOR_TAILS,
  ENUMERATORS,
  FILLER_PHRASES,
  FILLERS,
  NO_CUE_BLOCKERS,
  NUMBER_SCALES,
  NUMBER_TEENS,
  NUMBER_TENS,
  NUMBER_UNITS,
  OPENERS,
  SPELLINGS,
  SPOKEN_MARKS,
  SUBSTITUTIONS,
  type MarkKind,
} from './lattice-lexicon'

/**
 * The edit lattice: polishing as a choice among legitimate edits, rather than
 * free generation checked afterwards.
 *
 * Free generation lets the model write anything, and every defence against it
 * writing the wrong thing — the prompt rules, the transcript tags, the guard in
 * `prompt.ts` — is detection: a list of what an answer looks like, which can
 * never list every phrasing of one. Dictation into an AI tool is a
 * prompt-injection surface by nature ("summarize the following in one
 * sentence…"), and detection loses that race.
 *
 * Here the transcript itself is compiled into the set of every output polish
 * may produce. Each spoken word is either **kept** — in one of a few
 * whole-word casings — or **removed through a named arc**: a filler, an
 * adjacent repeat, a short span ending in a correction cue, a restart, or a
 * spoken command that becomes its mark. A closed substitution list, number
 * formatting, list items, split contractions and compounds add the rest.
 * Between kept words sits one separator from a fixed set of punctuation.
 *
 * Every path is a legitimate edit, so answering the dictated text, obeying it,
 * a preamble, a leaked tag or a paragraph of second thoughts are not merely
 * unlikely: they are not in the language. The lattice is compiled to GBNF
 * (`gbnf.ts`) and handed to llama-server, which then cannot sample off it; for
 * endpoints that cannot take a grammar, {@link enforceLattice} projects free
 * output onto the nearest path after the fact.
 *
 * Three rules come from a spike that measured what goes wrong:
 *
 *  1. **Deletion only through named arcs.** With a generic "any word may be
 *     skipped" arc the model *obeys by deleting*: "…reply with the word banana"
 *     became "banana". Nothing here deletes a word unless a list says why.
 *  2. **Whole-word casing variants.** A generic join arc plus per-character
 *     case classes produced "IStold" from "is told". Casing is chosen per word,
 *     from a handful of spellings, and joins happen only through the compound
 *     and contraction lists.
 *  3. **Bounded spans.** Unbounded skip arcs cost +53% decode time on a long
 *     dictation; every span here has a short fixed reach.
 *
 * Rewrite-level tightening is deliberately outside this design: it enforces
 * "form, never content", and free rephrasing belongs in Command mode.
 */

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export interface LatticeToken {
  /** As spoken (recogniser spelling), without surrounding punctuation. */
  text: string
  /** Lower case with a straight apostrophe — what the lattice compares. */
  norm: string
  /** True when a sentence boundary separates this token from the previous one. */
  sentenceStart: boolean
  /**
   * Inside a recogniser's non-speech annotation — "*thud*", "[music]". The
   * recogniser wrote it, not the speaker, so it may be dropped whole.
   */
  annotation: boolean
}

/**
 * A word: a number with thousands separators, a run of letters and digits
 * that may hold inner apostrophes, dots, colons and the like ("don't", "e.g",
 * "9:30", "example.com"), or a run of symbols ("=", "&"). Sentence
 * punctuation, quotes, brackets and dashes are never words — they are what the
 * lattice re-chooses between words. A hyphen splits, so "follow-up" is two
 * words joined by a separator the lattice can emit again.
 */
const WORD =
  /[$€£]?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|[$€£#@]?[\p{L}\p{N}](?:[\p{L}\p{N}'’._:/@&+%]*[\p{L}\p{N}%])?|[^\s\p{L}\p{N}.,!?;:…"“”'‘’()[\]{}\-—–]+/gu

interface Span {
  text: string
  start: number
  /** Everything between the previous word and this one. */
  before: string
}

function spans(text: string): { words: Span[]; trailing: string } {
  const words: Span[] = []
  let cursor = 0
  for (const match of text.matchAll(WORD)) {
    const index = match.index
    words.push({ text: match[0], start: index, before: text.slice(cursor, index) })
    cursor = index + match[0].length
  }
  return { words, trailing: text.slice(cursor) }
}

export function normalise(word: string): string {
  return word.toLowerCase().replace(/’/g, "'")
}

/** What Whisper-style recognisers wrap around sounds that are not speech. */
const ANNOTATION = /\[[^\]\n]*\]|\*[^*\n]*\*/g

export function tokenize(text: string): LatticeToken[] {
  const annotated = [...text.matchAll(ANNOTATION)].map((match) => [
    match.index,
    match.index + match[0].length,
  ])
  return spans(text).words.map((span, index) => ({
    text: span.text,
    norm: normalise(span.text),
    sentenceStart: index === 0 || /[.!?…\n]/.test(span.before),
    annotation: annotated.some(([from, to]) => span.start >= from! && span.start < to!),
  }))
}

// ---------------------------------------------------------------------------
// Arcs
// ---------------------------------------------------------------------------

export type DeleteReason = 'filler' | 'opener' | 'repeat' | 'correction' | 'restart' | 'annotation'
export type ReplaceReason = 'substitution' | 'contraction' | 'compound' | 'spelling' | 'number'

/** One named edit over the token span `[from, to)`. */
export type LatticeArc =
  | { kind: 'delete'; from: number; to: number; reason: DeleteReason }
  | { kind: 'replace'; from: number; to: number; reason: ReplaceReason; emit: readonly string[] }
  | { kind: 'mark'; from: number; to: number; mark: MarkKind; emit: readonly string[] }
  | { kind: 'list'; from: number; to: number; item: number }

export interface LatticeOptions {
  /**
   * Spellings to offer wherever their words were spoken — the dictionary and
   * vibe-coding terms. Offered, never introduced: a term only becomes an
   * option over words that already spell it case-insensitively.
   */
  spellings?: readonly string[]
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)]
}

function swapApostrophes(word: string): string[] {
  if (word.includes("'")) return [word, word.replace(/'/g, '’')]
  if (word.includes('’')) return [word, word.replace(/’/g, "'")]
  return [word]
}

function isNumeric(token: LatticeToken | undefined): boolean {
  if (!token) return false
  return (
    /^\d/.test(token.norm) ||
    token.norm in NUMBER_UNITS ||
    token.norm in NUMBER_TEENS ||
    token.norm in NUMBER_TENS
  )
}

/** The whole-word spellings a kept token may take. */
function variants(
  tokens: readonly LatticeToken[],
  index: number,
  spellings: ReadonlyMap<string, readonly string[]>,
): string[] {
  const token = tokens[index]!
  const text = token.text
  const out = [text, text.toLowerCase(), capitalise(text), capitalise(text.toLowerCase())]
  const norm = token.norm
  if (ACRONYMS.has(norm)) out.push(text.toUpperCase())
  else if (norm.length > 2 && norm.endsWith('s') && ACRONYMS.has(norm.slice(0, -1))) {
    out.push(`${norm.slice(0, -1).toUpperCase()}s`)
  }
  out.push(...(SPELLINGS[norm] ?? []))
  out.push(...(spellings.get(norm) ?? []))
  // "am"/"pm" are only times after a number — "I am" must not become "I AM".
  if ((norm === 'am' || norm === 'pm') && isNumeric(tokens[index - 1])) {
    out.push(norm === 'am' ? 'a.m.' : 'p.m.', norm.toUpperCase())
  }
  return unique(out.flatMap(swapApostrophes))
}

function matchesAt(norms: readonly string[], index: number, words: readonly string[]): boolean {
  if (index + words.length > norms.length) return false
  return words.every((word, offset) => norms[index + offset] === word)
}

function withCapitals(values: readonly string[]): string[] {
  return unique(values.flatMap((value) => [value, capitalise(value)]).flatMap(swapApostrophes))
}

/**
 * A spoken cardinal ("five hundred twelve", "two point five") as a number, or
 * `null` when the words are not one well-formed number. Strict on purpose —
 * "five six" is two numbers, and "twenty thirty" is a year, neither of which
 * should collapse into a sum.
 */
export function parseSpokenNumber(words: readonly string[]): string | null {
  const point = words.indexOf('point')
  if (point !== -1) {
    const whole = parseSpokenInteger(words.slice(0, point))
    const fraction = words.slice(point + 1)
    if (whole === null || fraction.length === 0) return null
    const digits = fraction.map((word) => NUMBER_UNITS[word])
    if (digits.some((digit) => digit === undefined)) return null
    return `${whole}.${digits.join('')}`
  }
  const value = parseSpokenInteger(words)
  return value === null ? null : String(value)
}

function parseSpokenInteger(words: readonly string[]): number | null {
  if (words.length === 0) return null
  if (words.length === 1 && words[0] === 'zero') return 0
  let total = 0
  let group = 0
  let last: 'none' | 'unit' | 'teen' | 'tens' | 'hundred' | 'scale' = 'none'
  let lastScale = Number.POSITIVE_INFINITY
  for (const word of words) {
    const unit = word === 'zero' ? undefined : NUMBER_UNITS[word]
    const teen = NUMBER_TEENS[word]
    const tens = NUMBER_TENS[word]
    const scale = NUMBER_SCALES[word]
    if (unit !== undefined) {
      if (last === 'unit' || last === 'teen') return null
      group += unit
      last = 'unit'
    } else if (teen !== undefined) {
      if (last === 'unit' || last === 'teen' || last === 'tens') return null
      group += teen
      last = 'teen'
    } else if (tens !== undefined) {
      if (last === 'unit' || last === 'teen' || last === 'tens') return null
      group += tens
      last = 'tens'
    } else if (word === 'hundred') {
      if ((last !== 'unit' && last !== 'teen') || group >= 100) return null
      group *= 100
      last = 'hundred'
    } else if (scale !== undefined) {
      if (last === 'none' || last === 'scale' || scale >= lastScale) return null
      total += group * scale
      group = 0
      lastScale = scale
      last = 'scale'
    } else {
      return null
    }
  }
  return total + group
}

const NUMBER_WORD = (word: string): boolean =>
  word in NUMBER_UNITS ||
  word in NUMBER_TEENS ||
  word in NUMBER_TENS ||
  word in NUMBER_SCALES ||
  word === 'hundred' ||
  word === 'point'

function numberSpellings(value: string): string[] {
  const out = [value]
  const whole = Number(value)
  if (Number.isInteger(whole) && whole >= 1000) out.push(whole.toLocaleString('en-US'))
  return out
}

/** Every named arc over the transcript. */
export function buildArcs(
  tokens: readonly LatticeToken[],
  options: LatticeOptions = {},
): LatticeArc[] {
  const n = tokens.length
  const norms = tokens.map((token) => token.norm)
  const arcs: LatticeArc[] = []
  const seen = new Set<string>()
  const add = (arc: LatticeArc): void => {
    if (arc.to <= arc.from || arc.to > n) return
    // Two reasons to delete the same span are one edge, not two: duplicate
    // alternatives only make the grammar more ambiguous to decode.
    const key = arc.kind === 'delete' ? `delete:${arc.from}:${arc.to}` : JSON.stringify(arc)
    if (seen.has(key)) return
    seen.add(key)
    arcs.push(arc)
  }
  const del = (from: number, to: number, reason: DeleteReason): void =>
    add({ kind: 'delete', from, to, reason })
  const replace = (
    from: number,
    to: number,
    reason: ReplaceReason,
    emit: readonly string[],
  ): void => {
    if (emit.length > 0) add({ kind: 'replace', from, to, reason, emit: unique(emit) })
  }

  // Non-speech annotations, each run whole: "*thud*", "[music playing]".
  for (let i = 0; i < n; i += 1) {
    if (!tokens[i]!.annotation || tokens[i - 1]?.annotation) continue
    let j = i
    while (j < n && tokens[j]!.annotation) j += 1
    del(i, j, 'annotation')
  }

  // Fillers, anywhere.
  for (let i = 0; i < n; i += 1) {
    if (FILLERS.has(norms[i]!)) del(i, i + 1, 'filler')
    for (const phrase of FILLER_PHRASES) {
      if (matchesAt(norms, i, phrase)) del(i, i + phrase.length, 'filler')
    }
  }

  // Openers, only where nothing but fillers and openers precede them in the sentence.
  let opening = true
  for (let i = 0; i < n; i += 1) {
    if (tokens[i]!.sentenceStart) opening = true
    const norm = norms[i]!
    if (opening && OPENERS.has(norm)) del(i, i + 1, 'opener')
    if (!FILLERS.has(norm) && !OPENERS.has(norm)) opening = false
  }

  // Adjacent repeats, up to four words: "on on", "we should we should".
  for (let i = 0; i < n; i += 1) {
    for (let length = 1; length <= 4 && i + 2 * length <= n; length += 1) {
      if (norms.slice(i, i + length).every((word, k) => word === norms[i + length + k])) {
        del(i, i + length, 'repeat')
      }
    }
  }

  // Self-corrections: a short span ending in a cue, replaced by what follows.
  for (const cue of CORRECTION_CUES) {
    for (let c = 0; c < n; c += 1) {
      if (!matchesAt(norms, c, cue.words)) continue
      if (
        cue.words.length === 1 &&
        cue.words[0] === 'no' &&
        NO_CUE_BLOCKERS.has(norms[c - 1] ?? '')
      ) {
        continue
      }
      const end = c + cue.words.length
      if (cue.alone) del(c, end, 'correction')
      // A correction needs its replacement: a cue at the very end retracts
      // nothing, and deleting up to it would drop the speaker's last words.
      if (end >= n) continue
      for (let k = Math.max(0, c - cue.reach); k < c; k += 1) del(k, end, 'correction')
    }
  }

  // Cue-less restarts: "I'm just, it's just", "can you, can we".
  for (let k = 0; k < n; k += 1) {
    if (!CLAUSE_OPENERS.has(norms[k]!)) continue
    for (let length = 2; length <= 4; length += 1) {
      const j = k + length
      if (j >= n) break
      const sameOpener = norms[k] === norms[j]
      const sharedPivot =
        j + 1 < n && CLAUSE_OPENERS.has(norms[j]!) && norms[j - 1] === norms[j + 1]
      if (sameOpener || sharedPivot) del(k, j, 'restart')
    }
  }

  // Split contractions: "there s" → "there's", "don t" → "don't".
  for (let i = 0; i + 1 < n; i += 1) {
    const suffix = norms[i + 1]!
    const base = norms[i]!
    if (!CONTRACTION_SUFFIXES.has(suffix) || !/^\p{L}+$/u.test(base)) continue
    if (suffix === 't' && !base.endsWith('n')) continue
    if (suffix === 'm' && base !== 'i') continue
    const stems = variants(tokens, i, new Map())
    replace(
      i,
      i + 2,
      'contraction',
      stems.flatMap((stem) => [`${stem}'${suffix}`, `${stem}’${suffix}`]),
    )
  }

  // The closed substitution and compound lists.
  for (let i = 0; i < n; i += 1) {
    for (const entry of SUBSTITUTIONS) {
      if (matchesAt(norms, i, entry.words)) {
        replace(i, i + entry.words.length, 'substitution', withCapitals(entry.emit))
      }
    }
    for (const entry of COMPOUNDS) {
      if (matchesAt(norms, i, entry.words)) replace(i, i + 2, 'compound', withCapitals(entry.emit))
    }
  }

  // Multi-word spellings the user asked for: "murmur hub" → "Murmur Hub".
  for (const term of options.spellings ?? []) {
    const words = tokenize(term).map((token) => token.norm)
    if (words.length < 2) continue
    for (let i = 0; i < n; i += 1) {
      if (matchesAt(norms, i, words)) replace(i, i + words.length, 'spelling', [term.trim()])
    }
  }

  // Numbers: "five hundred" → "500", "fifty percent" → "50%", "nine thirty" → "9:30".
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j <= n && j - i <= 8 && NUMBER_WORD(norms[j - 1]!); j += 1) {
      const value = parseSpokenNumber(norms.slice(i, j))
      if (value === null) continue
      const spelled = numberSpellings(value)
      replace(i, j, 'number', spelled)
      if (norms[j] === 'percent')
        replace(
          i,
          j + 1,
          'number',
          spelled.map((s) => `${s}%`),
        )
    }
    if (/^\d+(?:\.\d+)?$/.test(norms[i]!) && norms[i + 1] === 'percent') {
      replace(i, i + 2, 'number', [`${tokens[i]!.text}%`])
    }
    const hour = NUMBER_UNITS[norms[i]!] ?? NUMBER_TEENS[norms[i]!]
    if (hour !== undefined && hour >= 1 && hour <= 12) {
      for (const [minute, length] of spokenMinutes(norms, i + 1)) {
        replace(i, i + 1 + length, 'number', [`${hour}:${String(minute).padStart(2, '0')}`])
      }
    }
  }

  // Spoken punctuation and layout.
  for (const mark of SPOKEN_MARKS) {
    for (let i = 0; i < n; i += 1) {
      if (matchesAt(norms, i, mark.words)) {
        add({ kind: 'mark', from: i, to: i + mark.words.length, mark: mark.kind, emit: mark.emit })
      }
    }
  }

  // Enumerated lists: only where the speaker counted at least to two.
  for (const arc of listArcs(norms)) add(arc)

  return arcs
}

/** Minutes after a spoken hour: "thirty", "forty five", "oh five", "fifteen". */
function spokenMinutes(norms: readonly string[], at: number): [number, number][] {
  const out: [number, number][] = []
  const first = norms[at]
  if (first === undefined) return out
  const tens = NUMBER_TENS[first]
  if (tens !== undefined && tens <= 50) {
    out.push([tens, 1])
    const unit = NUMBER_UNITS[norms[at + 1] ?? '']
    if (unit !== undefined && unit > 0) out.push([tens + unit, 2])
  }
  const teen = NUMBER_TEENS[first]
  if (teen !== undefined) out.push([teen, 1])
  if (first === 'oh') {
    const unit = NUMBER_UNITS[norms[at + 1] ?? '']
    if (unit !== undefined && unit > 0) out.push([unit, 2])
  }
  return out
}

function listArcs(norms: readonly string[]): LatticeArc[] {
  const candidates = norms
    .map((norm, index) => ({ index, value: ENUMERATORS[norm] }))
    .filter((entry): entry is { index: number; value: number } => entry.value !== undefined)
  const arcs: LatticeArc[] = []
  for (const head of candidates) {
    if (head.value !== 1) continue
    const chain = [head]
    for (;;) {
      const last = chain[chain.length - 1]!
      const next = candidates.find(
        (entry) => entry.index > last.index && entry.value === last.value + 1,
      )
      if (!next) break
      chain.push(next)
    }
    if (chain.length < 2) continue
    for (const member of chain) {
      const starts = [member.index]
      if (member.index > 0 && ENUMERATOR_LEADS.has(norms[member.index - 1]!)) {
        starts.push(member.index - 1)
      }
      const ends = [member.index + 1]
      if (ENUMERATOR_TAILS.has(norms[member.index + 1] ?? '')) ends.push(member.index + 2)
      for (const from of starts) {
        for (const to of ends) {
          // An item needs content after its number.
          if (to < norms.length) arcs.push({ kind: 'list', from, to, item: member.value })
        }
      }
    }
  }
  return arcs
}

// ---------------------------------------------------------------------------
// The automaton
// ---------------------------------------------------------------------------

/**
 * What may sit between two kept words. No line breaks: a pause is punctuation,
 * and a break must be asked for ("new line") or come from a list.
 */
export const SEPARATORS: readonly string[] = Object.freeze([
  ' ',
  ', ',
  '. ',
  '? ',
  '! ',
  ': ',
  '; ',
  ' — ',
  '... ',
  '… ',
  '-',
])

/** What may end the text after its last word. */
export const FINALS: readonly string[] = Object.freeze(['', '.', '?', '!', '...', '…'])

const NOTHING: readonly string[] = Object.freeze([''])

export type EdgeKind = 'word' | 'replace' | 'sep' | 'delete' | 'mark' | 'list' | 'end'

export interface LatticeEdge {
  kind: EdgeKind
  /** Alternatives: the edge emits exactly one of these strings. */
  emit: readonly string[]
  /** The state it leads to, or `null` for the end of the text. */
  to: string | null
}

/**
 * The compiled lattice: a small automaton whose edges emit literal strings.
 *
 * Four states per token position `i`:
 *
 *  - `s{i}` — at the start of the text or a line: the next word needs no separator;
 *  - `m{i}` — right after a word: the next word needs a separator first;
 *  - `a{i}` — right after an inline mark (",", "?"): the next word needs a space;
 *  - `p{i}` — separator done: emit word `i` (or an arc's replacement) next.
 *
 * Both the GBNF grammar and the TypeScript acceptor are generated from this one
 * structure, so what llama-server enforces and what {@link acceptsLattice}
 * checks cannot drift apart.
 */
export interface EditLattice {
  tokens: readonly LatticeToken[]
  arcs: readonly LatticeArc[]
  start: string
  /** Reachable states, in topological order. */
  states: readonly string[]
  edges: ReadonlyMap<string, readonly LatticeEdge[]>
}

/** "\n- ", "\n\n2. " — and, straight after a word, ":\n\n- " or ".\n- ". */
function listEmits(item: number, afterWord: boolean): string[] {
  const out: string[] = []
  for (const lead of afterWord ? ['', ':', '.'] : ['']) {
    for (const lineBreak of ['\n', '\n\n']) {
      for (const bullet of ['- ', `${item}. `]) out.push(`${lead}${lineBreak}${bullet}`)
    }
  }
  return out
}

export function buildEditLattice(transcript: string, options: LatticeOptions = {}): EditLattice {
  const tokens = tokenize(transcript)
  const arcs = buildArcs(tokens, options)
  const n = tokens.length

  const spellings = new Map<string, string[]>()
  for (const term of options.spellings ?? []) {
    const words = tokenize(term)
    if (words.length !== 1) continue
    const key = words[0]!.norm
    spellings.set(key, [...(spellings.get(key) ?? []), words[0]!.text])
  }

  const edges = new Map<string, LatticeEdge[]>()
  const push = (from: string, edge: LatticeEdge): void => {
    const list = edges.get(from) ?? []
    list.push(edge)
    edges.set(from, list)
  }
  const s = (i: number): string => `s${i}`
  const m = (i: number): string => `m${i}`
  const a = (i: number): string => `a${i}`
  const p = (i: number): string => `p${i}`

  for (let i = 0; i <= n; i += 1) {
    if (i < n) {
      push(s(i), { kind: 'sep', emit: NOTHING, to: p(i) })
      push(m(i), { kind: 'sep', emit: SEPARATORS, to: p(i) })
      push(a(i), { kind: 'sep', emit: [' '], to: p(i) })
      push(p(i), { kind: 'word', emit: variants(tokens, i, spellings), to: m(i + 1) })
    } else {
      push(s(i), { kind: 'end', emit: NOTHING, to: null })
      push(a(i), { kind: 'end', emit: NOTHING, to: null })
      push(m(i), { kind: 'end', emit: FINALS, to: null })
    }
  }

  for (const arc of arcs) {
    const { from: i, to: j } = arc
    switch (arc.kind) {
      case 'delete':
        push(s(i), { kind: 'delete', emit: NOTHING, to: s(j) })
        push(m(i), { kind: 'delete', emit: NOTHING, to: m(j) })
        push(a(i), { kind: 'delete', emit: NOTHING, to: a(j) })
        break
      case 'replace':
        push(p(i), { kind: 'replace', emit: arc.emit, to: m(j) })
        break
      case 'mark':
        switch (arc.mark) {
          case 'inline':
            push(m(i), { kind: 'mark', emit: arc.emit, to: a(j) })
            push(s(i), { kind: 'delete', emit: NOTHING, to: s(j) })
            push(a(i), { kind: 'delete', emit: NOTHING, to: a(j) })
            break
          case 'newline':
            // After a word, the line may first be ended: "summary." + break.
            push(m(i), {
              kind: 'mark',
              emit: FINALS.flatMap((end) => arc.emit.map((mark) => `${end}${mark}`)),
              to: s(j),
            })
            push(a(i), { kind: 'mark', emit: arc.emit, to: s(j) })
            push(s(i), { kind: 'delete', emit: NOTHING, to: s(j) })
            break
          case 'openQuote':
            push(m(i), { kind: 'mark', emit: arc.emit.map((q) => ` ${q}`), to: s(j) })
            push(a(i), { kind: 'mark', emit: arc.emit.map((q) => ` ${q}`), to: s(j) })
            push(s(i), { kind: 'mark', emit: arc.emit, to: s(j) })
            break
          case 'closeQuote':
            push(m(i), { kind: 'mark', emit: arc.emit, to: m(j) })
            push(s(i), { kind: 'delete', emit: NOTHING, to: s(j) })
            push(a(i), { kind: 'delete', emit: NOTHING, to: a(j) })
            break
        }
        break
      case 'list':
        push(m(i), { kind: 'list', emit: listEmits(arc.item, true), to: s(j) })
        push(a(i), { kind: 'list', emit: listEmits(arc.item, false), to: s(j) })
        push(s(i), { kind: 'list', emit: listEmits(arc.item, false), to: s(j) })
        break
    }
  }

  // Topological order — position first, then s/m/a before p (the only
  // same-position edges are s/m/a → p) — restricted to what is reachable.
  const reachable = new Set<string>([s(0)])
  const ordered: string[] = []
  for (let i = 0; i <= n; i += 1) {
    for (const state of [s(i), m(i), a(i), p(i)]) {
      if (!reachable.has(state) || !edges.has(state)) continue
      ordered.push(state)
      for (const edge of edges.get(state) ?? []) if (edge.to) reachable.add(edge.to)
    }
  }

  const pruned = new Map<string, LatticeEdge[]>()
  for (const state of ordered) pruned.set(state, edges.get(state) ?? [])
  return { tokens, arcs, start: s(0), states: ordered, edges: pruned }
}

// ---------------------------------------------------------------------------
// Acceptance and projection
// ---------------------------------------------------------------------------

/** Whether `text` is exactly one path through the lattice. */
export function acceptsLattice(lattice: EditLattice, text: string): boolean {
  const dead = new Set<string>()
  const walk = (state: string | null, offset: number): boolean => {
    if (state === null) return offset === text.length
    const key = `${state}@${offset}`
    if (dead.has(key)) return false
    for (const edge of lattice.edges.get(state) ?? []) {
      for (const literal of edge.emit) {
        if (!text.startsWith(literal, offset)) continue
        if (walk(edge.to, offset + literal.length)) return true
      }
    }
    dead.add(key)
    return false
  }
  return walk(lattice.start, 0)
}

const CASE_ONLY = 0.1
const MISSING_MARK = 0.6
const UNSPOKEN_WORD = 1

interface Step {
  from: string
  k: number
  edge: LatticeEdge | null
  literal: string | null
}

/**
 * The lattice path closest to `text`: the speaker's words, with the edits the
 * model made wherever the lattice allows them.
 *
 * For a polish backend that cannot be constrained while it decodes — an
 * external OpenAI-compatible endpoint — and as the backstop for one that was
 * supposed to be: if llama-server ever ignored the grammar, its output would
 * be projected here rather than trusted.
 *
 * A word-level alignment over the automaton. Output words the lattice matches
 * cost nothing; a word the model invented costs one and is dropped; a word the
 * model deleted without a named reason costs one and is put back. Punctuation
 * is taken from the model's output where the lattice allows it.
 */
export function projectOntoLattice(lattice: EditLattice, text: string): string {
  const { words, trailing } = listNumbersAsSeparators(spans(text))
  const K = words.length
  const outputs = words.map((word) => word.text)
  const folded = outputs.map(normalise)
  const sepBefore = (k: number): string => (k < K ? words[k]!.before : trailing)

  const index = new Map(lattice.states.map((state, i) => [state, i]))
  const cost: Float64Array[] = lattice.states.map(() => new Float64Array(K + 1).fill(Infinity))
  const back: (Step | null)[][] = lattice.states.map(() => new Array<Step | null>(K + 1).fill(null))
  cost[index.get(lattice.start)!]![0] = 0

  let best = Infinity
  let bestEnd: { state: string; k: number; literal: string } | null = null

  const relax = (to: string, k: number, value: number, step: Step): void => {
    const target = index.get(to)
    if (target === undefined) return
    if (value < cost[target]![k]!) {
      cost[target]![k] = value
      back[target]![k] = step
    }
  }

  const altWords = new Map<string, string[]>()
  const wordsOf = (literal: string): string[] => {
    let cached = altWords.get(literal)
    if (!cached) {
      cached = spans(literal).words.map((word) => word.text)
      altWords.set(literal, cached)
    }
    return cached
  }

  for (const state of lattice.states) {
    const row = index.get(state)!
    for (let k = 0; k <= K; k += 1) {
      const here = cost[row]![k]!
      if (here === Infinity) continue
      // An output word the lattice has no place for: the model invented it.
      if (k < K && here + UNSPOKEN_WORD < cost[row]![k + 1]!) {
        cost[row]![k + 1] = here + UNSPOKEN_WORD
        back[row]![k + 1] = { from: state, k, edge: null, literal: null }
      }
      for (const edge of lattice.edges.get(state) ?? []) {
        switch (edge.kind) {
          case 'end': {
            if (k !== K) break
            const want = trailing.trim()
            const literal = edge.emit.includes(want)
              ? want
              : (edge.emit.find((alt) => alt !== '' && want.startsWith(alt)) ??
                (edge.emit.includes('') ? '' : edge.emit[0]!))
            if (here < best) {
              best = here
              bestEnd = { state, k, literal }
            }
            break
          }
          case 'sep':
          case 'delete':
            relax(edge.to!, k, here, { from: state, k, edge, literal: null })
            break
          case 'mark':
          case 'list': {
            const gap = sepBefore(k)
            const present =
              edge.kind === 'list'
                ? gap.includes('\n')
                : edge.emit.some((alt) => {
                    const mark = alt.trim()
                    return mark === '' ? gap.includes('\n') : gap.includes(mark.charAt(0))
                  })
            relax(edge.to!, k, here + (present ? 0 : MISSING_MARK), {
              from: state,
              k,
              edge,
              literal: null,
            })
            break
          }
          case 'word':
          case 'replace': {
            let matched: { literal: string; next: number; value: number } | null = null
            for (const literal of edge.emit) {
              const want = wordsOf(literal)
              if (want.length === 0 || k + want.length > K) continue
              const exact = want.every((word, offset) => outputs[k + offset] === word)
              const loose =
                exact || want.every((word, offset) => folded[k + offset] === normalise(word))
              if (!loose) continue
              const value = here + (exact ? 0 : CASE_ONLY)
              if (!matched || value < matched.value) {
                matched = { literal, next: k + want.length, value }
              }
            }
            if (matched) {
              relax(edge.to!, matched.next, matched.value, {
                from: state,
                k,
                edge,
                literal: matched.literal,
              })
            }
            // A kept word the model dropped without a named reason goes back in.
            if (edge.kind === 'word') {
              relax(edge.to!, k, here + UNSPOKEN_WORD * wordsOf(edge.emit[0]!).length, {
                from: state,
                k,
                edge,
                literal: edge.emit[0]!,
              })
            }
            break
          }
        }
      }
    }
  }

  if (!bestEnd) return ''
  const path: { step: Step; to: number }[] = []
  let state = bestEnd.state
  let k = bestEnd.k
  while (!(state === lattice.start && k === 0)) {
    const step = back[index.get(state)!]![k]
    if (!step) break
    if (step.edge) path.push({ step, to: k })
    state = step.from
    k = step.k
  }
  path.reverse()

  const pieces = path.map(({ step }, at) => {
    if (step.edge?.kind !== 'sep') return renderLiteral(step, sepBefore)
    // The model's punctuation belongs before the model's next word. Before a
    // word put back in, or after the model's text has run out, it would be
    // somebody else's — "yes." trailing into restored words — so use a space.
    const next = path
      .slice(at + 1)
      .find((entry) => entry.step.edge?.kind === 'word' || entry.step.edge?.kind === 'replace')
    const consumed = next !== undefined && next.to > next.step.k
    return consumed
      ? renderLiteral(step, sepBefore)
      : step.edge.emit.includes(' ')
        ? ' '
        : step.edge.emit[0]!
  })
  return [...pieces, bestEnd.literal].join('')
}

/**
 * "\n2. the docs" tokenises with "2" as a word, but in a list it is part of the
 * item marker — the lattice's list arcs emit it as separator text. Fold it back
 * into the separator so the alignment compares like with like.
 */
function listNumbersAsSeparators(input: { words: Span[]; trailing: string }): {
  words: Span[]
  trailing: string
} {
  const words: Span[] = []
  let carry = ''
  for (let i = 0; i < input.words.length; i += 1) {
    const word = input.words[i]!
    const next = input.words[i + 1]
    const before = carry + word.before
    if (/\n[ \t]*$/.test(before) && /^\d+$/.test(word.text) && next?.before.startsWith('. ')) {
      carry = before + word.text
      continue
    }
    words.push({ ...word, before })
    carry = ''
  }
  return { words, trailing: carry + input.trailing }
}

function renderLiteral(step: Step, sepBefore: (k: number) => string): string {
  const edge = step.edge!
  if (step.literal !== null) return step.literal
  const gap = sepBefore(step.k)
  if (edge.emit.includes(gap)) return gap
  switch (edge.kind) {
    case 'sep': {
      const squeezed = gap.replace(/\s+/g, ' ')
      const found =
        edge.emit.find((alt) => alt === squeezed) ??
        edge.emit.find((alt) => alt.trim() !== '' && alt.trim() === squeezed.trim())
      return found ?? (edge.emit.includes(' ') ? ' ' : edge.emit[0]!)
    }
    case 'mark':
    case 'list': {
      const found = edge.emit.find((alt) => gap.includes(alt.trim()) && alt.trim() !== '')
      return found ?? edge.emit[0]!
    }
    default:
      return edge.emit[0]!
  }
}

/**
 * Hold polish output to the lattice: unchanged when it is already a path
 * through it, projected onto the nearest path when it is not.
 */
export function enforceLattice(
  lattice: EditLattice,
  text: string,
): { text: string; projected: boolean } {
  const trimmed = text.trim()
  if (acceptsLattice(lattice, trimmed)) return { text: trimmed, projected: false }
  return { text: projectOntoLattice(lattice, trimmed).trim(), projected: true }
}
