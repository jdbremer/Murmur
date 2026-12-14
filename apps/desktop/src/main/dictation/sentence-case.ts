/**
 * Match the capitalisation of whatever the cursor is sitting in.
 *
 * The polish model always returns a properly-formed sentence, which is right
 * when you dictate into an empty field and wrong the moment you dictate into
 * the middle of one. Typing "and then we shipped it" after an existing
 * "I rewrote the parser " gives you "I rewrote the parser And then we shipped
 * it" — a capital that no one asked for and that reads as a typo.
 *
 * The reference product calls this context awareness and describes it as
 * lowercasing the start of a dictation so it flows with the surrounding text.
 * This is that rule, kept as a pure function so the decision is testable
 * without an accessibility API, a focused window, or a running app.
 *
 * ## Why it is conservative
 *
 * The input is at most a handful of characters read from the focused element,
 * and the two mistakes are not equal. Failing to lowercase leaves a capital
 * mid-sentence: mildly wrong, obvious, easy for the user to fix. Lowercasing
 * when it should not have leaves a sentence starting in lower case, which
 * looks like the app is broken. So every ambiguous case keeps the capital.
 */

/**
 * Does the text immediately before the cursor look like an unfinished sentence?
 *
 * @param before Text preceding the insertion point — a few characters is
 *   enough. `null` means the platform could not read it, which is not the same
 *   as an empty field: unknown must never trigger a change.
 */
export function continuesSentence(before: string | null): boolean {
  if (before === null) return false

  // An empty field, or the very start of one: a capital is correct.
  if (before.trim().length === 0) return false

  // A line break resets the thought even when the previous line had no full
  // stop — a new bullet, a new paragraph, a fresh cell.
  if (/[\n\r]\s*$/.test(before)) return false

  const trimmed = before.trimEnd()
  const last = trimmed.slice(-1)

  // Terminal punctuation ends the sentence. `…` and `:` included: both are
  // followed by something that reads as a new clause often enough that keeping
  // the capital is the safer half of the bet.
  if (/[.!?:;…]$/.test(last)) return false

  // A closing bracket or quote usually finishes a sentence too, but only when
  // what it closed was itself terminated — "(see below.)" ends, "(see below)"
  // may well continue.
  if (/[)\]}"'”’]$/.test(last)) {
    return !/[.!?…][)\]}"'”’]$/.test(trimmed)
  }

  // Anything else — a letter, a digit, a comma, a dash — is mid-sentence.
  return true
}

/**
 * Words that are ordinary lower-case words when they continue a sentence.
 *
 * The opening word used to be lowercased whatever it was, so dictating "Sarah
 * signed off" after "we met with " gave "we met with sarah signed off" (audit
 * #34). A name is not knowable from the word alone, so the rule flips: only a
 * word known to be ordinary is lowercased. The list is the function words and
 * common sentence openers a continuation actually begins with — a capital left
 * on anything else is the mild, visible error the header prefers.
 */
const ORDINARY = new Set(
  (
    'a about above after again against all also although always an and another any anyway ' +
    'are as at back be because been before being below besides between both but by can ' +
    'could did do does doing done down during each either else even ever every except few ' +
    'finally first for from further had has have having he her here hers herself him ' +
    'himself his how however if in instead into is it its itself just last later least ' +
    'less let like maybe me meanwhile might more moreover most much must my myself near ' +
    'neither never next no nor not now of off often on once one only or other otherwise ' +
    'our ours ourselves out over perhaps please plus probably quite rather really same ' +
    'second she should since so some someone something sometimes soon still such than ' +
    'thanks that the their theirs them themselves then there therefore these they this ' +
    'those though through thus to today together tomorrow too toward towards under unless ' +
    'until up upon us usually very was we well were what whatever when whenever where ' +
    'whereas whether which while who whoever whom whose why will with within without ' +
    'would yes yet you your yours yourself yourselves ' +
    "it's that's there's what's let's we're we've we'll they're they've they'll you're " +
    "you've you'll he's she's isn't aren't wasn't weren't don't doesn't didn't can't " +
    "couldn't won't wouldn't shouldn't haven't hasn't hadn't " +
    'add ask check get give go keep make need see send set take tell try use want ' +
    'actually basically hello hey hi honestly oh ok okay sure yeah'
  ).split(' '),
)

export interface SentenceCaseOptions {
  /**
   * Text that carries its own capitals and must arrive as written: snippet
   * expansions, the user's dictionary, code identifiers in view. When the
   * text opens with one of them the capital stays.
   */
  keep?: Iterable<string>
}

/**
 * Lowercase the first character when continuing a sentence.
 *
 * Only the first character, and only when it heads a word known to be
 * ordinary ({@link ORDINARY}), or one the same text also uses in lower case.
 * "NASA launched it", "I think so" and "Sarah said" all keep their capitals:
 * an acronym, a pronoun and a name are capitalised wherever they land, and
 * mangling them would be a worse error than the one being fixed.
 */
export function applySentenceCase(
  text: string,
  before: string | null,
  options: SentenceCaseOptions = {},
): string {
  if (!continuesSentence(before)) return text

  const first = text.slice(0, 1)
  if (first !== first.toUpperCase() || first === first.toLowerCase()) return text

  // The rest of the first word decides whether this is ordinary sentence case
  // ("And then…") or something that carries its own capital ("NASA", "I").
  const firstWord = /^[^\s]+/.exec(text)?.[0] ?? ''
  if (firstWord.length > 1 && firstWord.slice(1) !== firstWord.slice(1).toLowerCase()) {
    return text
  }
  if (firstWord === 'I' || firstWord.startsWith("I'")) return text

  for (const kept of options.keep ?? []) {
    const trimmed = kept.trim()
    if (
      trimmed.length > 0 &&
      trimmed[0] !== trimmed[0]!.toLowerCase() &&
      text.startsWith(trimmed)
    ) {
      return text
    }
  }

  // Normalise the curly apostrophe and trailing punctuation: "It’s," → "it's".
  const bare = firstWord
    .replace(/[\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}']+$/u, '')
    .toLowerCase()
  const ordinary =
    ORDINARY.has(bare) ||
    // The text itself uses the word in lower case further on, so here it is
    // capitalised only because it opens the text.
    (bare.length > 0 &&
      new RegExp(`(^|[^\\p{L}])${escapeRegExp(bare)}($|[^\\p{L}])`, 'u').test(
        text.slice(firstWord.length),
      ))
  if (!ordinary) return text

  return first.toLowerCase() + text.slice(1)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
