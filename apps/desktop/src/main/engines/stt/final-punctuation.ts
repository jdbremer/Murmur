/**
 * The streaming model does not close its last sentence: measured, it never
 * emits a final full stop or question mark at the end of the stream, even
 * after two seconds of silence, while it punctuates every sentence boundary
 * it has heard the next sentence begin after. So the host closes the last one,
 * the way the model would have had the user kept talking — a question mark
 * when it opens like a question, a full stop otherwise.
 */
// prettier-ignore
const QUESTION_OPENERS = new Set([
  'who', 'what', 'when', 'where', 'why', 'how', 'which', 'whose', 'is', 'are', 'was', 'were',
  'am', 'do', 'does', 'did', 'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might',
  'have', 'has', 'had', 'isn\'t', 'aren\'t', 'don\'t', 'doesn\'t', 'didn\'t', 'can\'t',
  'couldn\'t', 'wouldn\'t', 'shouldn\'t', 'won\'t',
])

export function closeFinalSentence(text: string): string {
  const trimmed = text.trimEnd()
  if (!/[\p{L}\p{N}]$/u.test(trimmed)) return trimmed
  const start = Math.max(
    trimmed.lastIndexOf('. '),
    trimmed.lastIndexOf('? '),
    trimmed.lastIndexOf('! '),
  )
  const sentence = start === -1 ? trimmed : trimmed.slice(start + 2)
  const word = (text: string): string | undefined =>
    /^[\p{L}'’]+/u.exec(text)?.[0]?.toLocaleLowerCase().replaceAll('’', "'")
  // "If I hosted this myself, would I be able to…": the question is the clause
  // after the comma. Only an inversion counts there ("would I", "can we"), so
  // "I went home, did the dishes" stays a statement.
  const clause = sentence.slice(sentence.lastIndexOf(', ') + 2)
  const asks =
    QUESTION_OPENERS.has(word(sentence) ?? '') ||
    (clause !== sentence &&
      QUESTION_OPENERS.has(word(clause) ?? '') &&
      SUBJECTS.has(word(clause.slice((word(clause) ?? '').length).trimStart()) ?? ''))
  return `${trimmed}${asks ? '?' : '.'}`
}

// prettier-ignore
const SUBJECTS = new Set(['i', 'you', 'we', 'they', 'he', 'she', 'it', 'this', 'that', 'there'])
