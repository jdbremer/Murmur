/**
 * Scores a transcript against the passage it was rendered from, for the
 * artifacts segment stitching causes rather than for recognition accuracy:
 * a sentence stop or ellipsis where the speaker only paused, and a capital
 * letter that only follows from one. Word error rate is reported too, so a
 * change that trades stops for misrecognitions shows up.
 */

interface Token {
  key: string
  raw: string
}

export interface StitchScore {
  words: number
  wer: number
  /** A `.`, `?`, `!` or ellipsis on a word the reference does not end a sentence with. */
  falseStops: number
  ellipses: number
  /** A capitalised word the reference has in lower case (not "I"). */
  falseCaps: number
  /** A reference sentence end the transcript runs on through, excluding the last word. */
  missedStops: number
}

const SENTENCE_END = /(?:[.?!]|\.\.\.|…)["'”’)\]]*$/u

function tokens(text: string): Token[] {
  const out: Token[] = []
  for (const raw of text.split(/\s+/u).filter(Boolean)) {
    const key = raw
      .toLocaleLowerCase()
      .replaceAll('’', "'")
      .replace(/[^\p{L}\p{N}']+/gu, '')
      .replace(/^'+|'+$/gu, '')
    if (key) out.push({ key, raw })
    // A bare "..." belongs to the word before it.
    else if (out.length > 0) out[out.length - 1]!.raw += raw
  }
  return out
}

/** Levenshtein alignment: pairs of [reference index, hypothesis index], null for a gap. */
function align(
  ref: Token[],
  hyp: Token[],
): { pairs: [number | null, number | null][]; edits: number } {
  const n = ref.length
  const m = hyp.length
  const cost = Array.from({ length: n + 1 }, (_, i) => {
    const row = new Array<number>(m + 1).fill(0)
    row[0] = i
    return row
  })
  for (let j = 0; j <= m; j++) cost[0]![j] = j
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++)
      cost[i]![j] = Math.min(
        cost[i - 1]![j - 1]! + (ref[i - 1]!.key === hyp[j - 1]!.key ? 0 : 1),
        cost[i - 1]![j]! + 1,
        cost[i]![j - 1]! + 1,
      )
  const pairs: [number | null, number | null][] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    if (
      i > 0 &&
      j > 0 &&
      cost[i]![j] === cost[i - 1]![j - 1]! + (ref[i - 1]!.key === hyp[j - 1]!.key ? 0 : 1)
    ) {
      pairs.push([--i, --j])
    } else if (i > 0 && cost[i]![j] === cost[i - 1]![j]! + 1) {
      pairs.push([--i, null])
    } else {
      pairs.push([null, --j])
    }
  }
  return { pairs: pairs.reverse(), edits: cost[n]![m]! }
}

export function scoreStitching(reference: string, hypothesis: string): StitchScore {
  const ref = tokens(reference)
  const hyp = tokens(hypothesis)
  const { pairs, edits } = align(ref, hyp)
  let falseStops = 0
  let falseCaps = 0
  let missedStops = 0
  for (const [r, h] of pairs) {
    const refToken = r === null ? null : ref[r]!
    const hypToken = h === null ? null : hyp[h]!
    if (hypToken && h! < hyp.length - 1 && SENTENCE_END.test(hypToken.raw)) {
      if (!refToken || !SENTENCE_END.test(refToken.raw)) falseStops++
    }
    if (refToken && hypToken && r! < ref.length - 1 && SENTENCE_END.test(refToken.raw)) {
      if (!SENTENCE_END.test(hypToken.raw)) missedStops++
    }
    if (refToken && hypToken && hypToken.key !== 'i') {
      const refCapital = /^\P{L}*\p{Lu}/u.test(refToken.raw)
      const hypCapital = /^\P{L}*\p{Lu}/u.test(hypToken.raw)
      if (hypCapital && !refCapital) falseCaps++
    }
  }
  return {
    words: ref.length,
    wer: ref.length === 0 ? 0 : edits / ref.length,
    falseStops,
    ellipses: (hypothesis.match(/\.\.\.|…/gu) ?? []).length,
    falseCaps,
    missedStops,
  }
}
