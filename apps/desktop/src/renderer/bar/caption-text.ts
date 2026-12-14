/**
 * The words in the live-caption Island, split for drawing. Pure, so the
 * tests can reach it; `Pill.tsx` draws what it returns.
 */

/**
 * The live line: what is settled, and the word still arriving.
 *
 * The streaming model never revises a token once it has emitted it, so
 * everything up to the last space is final. The last word is not: the model
 * emits sub-word pieces, and "Kuber" becomes "Kubernetes" on the next chunk.
 * That trailing word is the unstable tail, drawn with a shimmer until a space
 * follows it.
 */
export function splitTail(text: string): { stable: string; tail: string } {
  const trimmed = text.replace(/^\s+/, '')
  const cut = trimmed.lastIndexOf(' ')
  if (cut === -1) return { stable: '', tail: trimmed }
  return { stable: trimmed.slice(0, cut + 1), tail: trimmed.slice(cut + 1) }
}

export interface CaptionToken {
  text: string
  /** A space goes before it. Punctuation sits against the word before. */
  space: boolean
  /**
   * `keep`: in both lines. `gone`: in the raw line only, and fades out
   * (a filler the polish removed). `fresh`: in the inserted line only, or
   * changed (punctuation added, a word recased), and drops in.
   */
  mark: 'keep' | 'gone' | 'fresh'
  /**
   * In the inserted line: the index of the same word in the raw line, which
   * it slides over from during the settle, or -1 for a word or mark that is
   * new. A recased word ("so" → "So") is `fresh` but still has its partner.
   * In the raw line, the token's own index.
   */
  from: number
}

const PUNCTUATION = /([.,!?;:…]+)$/

type Token = Pick<CaptionToken, 'text' | 'space'>

function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  for (const word of text.trim().split(/\s+/)) {
    if (!word) continue
    const trailing = PUNCTUATION.exec(word)?.[1] ?? ''
    const core = word.slice(0, word.length - trailing.length)
    if (core) tokens.push({ text: core, space: tokens.length > 0 })
    if (trailing) tokens.push({ text: trailing, space: !core && tokens.length > 0 })
  }
  return tokens
}

/** What two tokens are compared by: the word without case, or the mark itself. */
function key(text: string): string {
  const word = text.toLocaleLowerCase().replace(/[^\p{L}\p{N}']/gu, '')
  return word || text
}

/**
 * Align the raw transcript with the text being inserted, for the settle:
 * which raw words fade away and which inserted ones drop in. A longest
 * common subsequence over words and punctuation marks, so "um, so I think"
 * → "So I think" fades "um" and its comma and drops in the capital S.
 */
export function settleTokens(
  raw: string,
  inserted: string,
): { raw: CaptionToken[]; inserted: CaptionToken[] } {
  const a = tokenize(raw)
  const b = tokenize(inserted)
  const keysA = a.map((token) => key(token.text))
  const keysB = b.map((token) => key(token.text))
  // lengths[i][j]: the LCS of a[i..] and b[j..].
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lengths[i]![j] =
        keysA[i] === keysB[j]
          ? lengths[i + 1]![j + 1]! + 1
          : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!)
    }
  }
  const rawMarks: CaptionToken['mark'][] = a.map(() => 'gone')
  const insertedMarks: CaptionToken['mark'][] = b.map(() => 'fresh')
  const partners = b.map(() => -1)
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (keysA[i] === keysB[j]) {
      rawMarks[i] = 'keep'
      // Same word, different spelling of it ("so" → "So"): it changes.
      insertedMarks[j] = a[i]!.text === b[j]!.text ? 'keep' : 'fresh'
      partners[j] = i
      i += 1
      j += 1
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) {
      i += 1
    } else {
      j += 1
    }
  }
  return {
    raw: a.map((token, index) => ({ ...token, mark: rawMarks[index]!, from: index })),
    inserted: b.map((token, index) => ({
      ...token,
      mark: insertedMarks[index]!,
      from: partners[index]!,
    })),
  }
}
