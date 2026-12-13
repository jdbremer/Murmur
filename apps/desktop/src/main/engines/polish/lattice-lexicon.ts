/**
 * The closed word lists behind the edit lattice (see `lattice.ts`).
 *
 * Every list here is a licence to *change* something the speaker said, so
 * each one is deliberately closed and short. The lattice's safety argument is
 * that a deletion or substitution can only happen through an arc with a name,
 * and a name is only as narrow as the list behind it: add "the" to FILLERS and
 * the model can obey by deleting again.
 *
 * Words are in normalised form — lower case, straight apostrophe — because
 * that is what the lattice compares; what it *emits* is the speaker's own
 * token or one of the spellings given here.
 */

/** Hesitation sounds. Deletable anywhere. */
export const FILLERS: ReadonlySet<string> = new Set([
  'um',
  'umm',
  'uh',
  'uhh',
  'uhm',
  'er',
  'erm',
  'ah',
  'ahh',
  'hmm',
  'hm',
  'mm',
  'mhm',
  'eh',
  'like',
  'basically',
  'literally',
])

/** Multi-word fillers. Deletable anywhere. */
export const FILLER_PHRASES: readonly (readonly string[])[] = [
  ['you', 'know'],
  ['i', 'mean'],
]

/**
 * Discourse markers that only ever *open* an utterance — "so", "well", "okay"
 * — deletable only at the start of a sentence (or after nothing but fillers
 * and other openers), where they carry no content. Mid-sentence, "so" and
 * "well" are real words.
 */
export const OPENERS: ReadonlySet<string> = new Set([
  'so',
  'well',
  'okay',
  'ok',
  'yeah',
  'yep',
  'right',
  'anyway',
  'alright',
  'oh',
])

/**
 * Self-correction cues, with how far back the correction may reach.
 *
 * The reach is the whole safety margin of this arc: a span ending in a cue is
 * deleted, so an unbounded reach would let "…actually" delete everything
 * before it. "Scratch that" reaches furthest because it retracts a clause;
 * a bare "no" barely reaches at all, because "yes or no" is not a correction.
 *
 * `alone` says whether the cue may be dropped without dropping anything
 * before it — "I mean" may, a bare "no" may not ("no, I don't want that").
 */
export interface CorrectionCue {
  words: readonly string[]
  reach: number
  alone: boolean
}

export const CORRECTION_CUES: readonly CorrectionCue[] = [
  { words: ['scratch', 'that'], reach: 12, alone: true },
  { words: ['strike', 'that'], reach: 12, alone: true },
  { words: ['delete', 'that'], reach: 12, alone: false },
  { words: ['forget', 'that'], reach: 12, alone: false },
  { words: ['no', 'wait'], reach: 6, alone: true },
  { words: ['wait', 'no'], reach: 6, alone: true },
  { words: ['no', 'sorry'], reach: 6, alone: true },
  { words: ['sorry', 'no'], reach: 6, alone: true },
  { words: ['actually', 'no'], reach: 6, alone: true },
  { words: ['no', 'no'], reach: 6, alone: false },
  { words: ['i', 'mean'], reach: 6, alone: true },
  { words: ['or', 'rather'], reach: 6, alone: false },
  { words: ['actually'], reach: 4, alone: true },
  { words: ['sorry'], reach: 4, alone: false },
  { words: ['wait'], reach: 4, alone: false },
  { words: ['no'], reach: 3, alone: false },
]

/**
 * Words that cannot sit right before a correcting "no": after them, "no" is
 * content ("yes or no", "say no", "there is no…").
 */
export const NO_CUE_BLOCKERS: ReadonlySet<string> = new Set([
  'or',
  'yes',
  'and',
  'say',
  'said',
  'with',
  'is',
  'was',
  'are',
  'were',
  'to',
  'a',
  'the',
  'have',
  'has',
  'had',
  'means',
  'mean',
  'answer',
  'answered',
  'reply',
  'replied',
  'respond',
  'responded',
  'saying',
])

/**
 * Words a clause can start with — the anchor of a cue-less restart ("I'm just,
 * it's just"): a short span that opens a clause and is immediately begun again.
 */
export const CLAUSE_OPENERS: ReadonlySet<string> = new Set([
  'i',
  "i'm",
  'im',
  "i've",
  "i'll",
  "i'd",
  'it',
  "it's",
  'we',
  "we're",
  "we've",
  "we'll",
  'you',
  "you're",
  'they',
  "they're",
  'he',
  "he's",
  'she',
  "she's",
  'that',
  "that's",
  'this',
  'there',
  "there's",
  'the',
  'a',
  'an',
  'my',
  'our',
  'your',
  'what',
  "what's",
  'so',
  'and',
  'but',
  'if',
  'can',
  'could',
  'would',
  'should',
  'do',
  'does',
  'is',
  'are',
  "let's",
  'let',
  'how',
  'why',
  'when',
  'where',
])

/** Suffixes speech recognisers split off a contraction ("there s" → "there's"). */
export const CONTRACTION_SUFFIXES: ReadonlySet<string> = new Set([
  's',
  't',
  'm',
  're',
  'll',
  've',
  'd',
])

/**
 * Spoken punctuation and layout commands. `inline` marks attach to the word
 * before them; `newline` marks start a new line; quotes open or close.
 */
export type MarkKind = 'inline' | 'newline' | 'openQuote' | 'closeQuote'

export interface SpokenMark {
  words: readonly string[]
  kind: MarkKind
  /** What may be written in its place. */
  emit: readonly string[]
}

export const SPOKEN_MARKS: readonly SpokenMark[] = [
  { words: ['comma'], kind: 'inline', emit: [','] },
  { words: ['period'], kind: 'inline', emit: ['.'] },
  { words: ['full', 'stop'], kind: 'inline', emit: ['.'] },
  { words: ['question', 'mark'], kind: 'inline', emit: ['?'] },
  { words: ['exclamation', 'mark'], kind: 'inline', emit: ['!'] },
  { words: ['exclamation', 'point'], kind: 'inline', emit: ['!'] },
  { words: ['colon'], kind: 'inline', emit: [':'] },
  { words: ['semicolon'], kind: 'inline', emit: [';'] },
  { words: ['semi', 'colon'], kind: 'inline', emit: [';'] },
  { words: ['em', 'dash'], kind: 'inline', emit: [' —'] },
  { words: ['dash'], kind: 'inline', emit: [' —'] },
  { words: ['ellipsis'], kind: 'inline', emit: ['...', '…'] },
  { words: ['dot', 'dot', 'dot'], kind: 'inline', emit: ['...', '…'] },
  { words: ['new', 'line'], kind: 'newline', emit: ['\n'] },
  { words: ['newline'], kind: 'newline', emit: ['\n'] },
  { words: ['next', 'line'], kind: 'newline', emit: ['\n'] },
  { words: ['new', 'paragraph'], kind: 'newline', emit: ['\n\n'] },
  { words: ['next', 'paragraph'], kind: 'newline', emit: ['\n\n'] },
  { words: ['open', 'quote'], kind: 'openQuote', emit: ['"', '“'] },
  { words: ['begin', 'quote'], kind: 'openQuote', emit: ['"', '“'] },
  { words: ['quote'], kind: 'openQuote', emit: ['"', '“'] },
  { words: ['close', 'quote'], kind: 'closeQuote', emit: ['"', '”'] },
  { words: ['end', 'quote'], kind: 'closeQuote', emit: ['"', '”'] },
  { words: ['unquote'], kind: 'closeQuote', emit: ['"', '”'] },
]

/**
 * Informal spoken forms and their written expansion. Each key is a sequence of
 * normalised words; each value, the spellings that may replace it.
 */
export const SUBSTITUTIONS: readonly { words: readonly string[]; emit: readonly string[] }[] = [
  { words: ['gonna'], emit: ['going to'] },
  { words: ['wanna'], emit: ['want to'] },
  { words: ['gotta'], emit: ['got to'] },
  { words: ['kinda'], emit: ['kind of'] },
  { words: ['sorta'], emit: ['sort of'] },
  { words: ['lemme'], emit: ['let me'] },
  { words: ['gimme'], emit: ['give me'] },
  { words: ['dunno'], emit: ["don't know"] },
  { words: ['cuz'], emit: ['because'] },
  { words: ['cause'], emit: ['because'] },
  { words: ['till'], emit: ['until'] },
  { words: ['til'], emit: ['until'] },
  { words: ['ok'], emit: ['OK', 'okay', 'Okay'] },
  { words: ['okay'], emit: ['OK'] },
]

/**
 * Words a recogniser splits that are written as one. Two-word keys only; the
 * value is the joined spelling(s).
 */
export const COMPOUNDS: readonly { words: readonly [string, string]; emit: readonly string[] }[] = [
  ['can', 'not', 'cannot'],
  ['any', 'one', 'anyone'],
  ['every', 'one', 'everyone'],
  ['some', 'one', 'someone'],
  ['any', 'thing', 'anything'],
  ['every', 'thing', 'everything'],
  ['some', 'thing', 'something'],
  ['no', 'thing', 'nothing'],
  ['any', 'way', 'anyway'],
  ['any', 'body', 'anybody'],
  ['every', 'body', 'everybody'],
  ['some', 'body', 'somebody'],
  ['no', 'body', 'nobody'],
  ['some', 'times', 'sometimes'],
  ['some', 'where', 'somewhere'],
  ['every', 'where', 'everywhere'],
  ['any', 'where', 'anywhere'],
  ['no', 'where', 'nowhere'],
  ['with', 'out', 'without'],
  ['with', 'in', 'within'],
  ['in', 'to', 'into'],
  ['on', 'to', 'onto'],
  ['e', 'mail', 'email'],
  ['web', 'site', 'website'],
  ['data', 'base', 'database'],
  ['back', 'end', 'backend'],
  ['front', 'end', 'frontend'],
  ['code', 'base', 'codebase'],
  ['work', 'flow', 'workflow'],
  ['on', 'line', 'online'],
  ['off', 'line', 'offline'],
  ['set', 'up', 'setup'],
  ['log', 'in', 'login'],
  ['over', 'all', 'overall'],
  ['git', 'hub', 'GitHub'],
  ['you', 'tube', 'YouTube'],
  ['chat', 'gpt', 'ChatGPT'],
  ['open', 'ai', 'OpenAI'],
  ['mac', 'os', 'macOS'],
  ['java', 'script', 'JavaScript'],
  ['type', 'script', 'TypeScript'],
  ['linked', 'in', 'LinkedIn'],
  ['i', 'phone', 'iPhone'],
].map(([a, b, joined]) => ({
  words: [a as string, b as string] as const,
  emit: [joined as string, (joined as string).toLowerCase()].filter(
    (value, index, all) => all.indexOf(value) === index,
  ),
}))

/** Proper spellings of single words that casing variants cannot reach. */
export const SPELLINGS: Readonly<Record<string, readonly string[]>> = {
  github: ['GitHub'],
  gitlab: ['GitLab'],
  javascript: ['JavaScript'],
  typescript: ['TypeScript'],
  macos: ['macOS'],
  ios: ['iOS'],
  iphone: ['iPhone'],
  ipad: ['iPad'],
  youtube: ['YouTube'],
  linkedin: ['LinkedIn'],
  chatgpt: ['ChatGPT'],
  openai: ['OpenAI'],
  wifi: ['Wi-Fi', 'WiFi'],
  am: ['a.m.', 'AM'],
  pm: ['p.m.', 'PM'],
}

/**
 * Words commonly written in capitals. Upper case is otherwise *not* a casing
 * variant: letting every word go upper case is how "is" became "IS".
 */
export const ACRONYMS: ReadonlySet<string> = new Set([
  'api',
  'pr',
  'ui',
  'ux',
  'cli',
  'url',
  'json',
  'html',
  'css',
  'sql',
  'ai',
  'id',
  'pdf',
  'csv',
  'ci',
  'qa',
  'os',
  'aws',
  'gpu',
  'cpu',
  'ram',
  'ssd',
  'usb',
  'tv',
  'faq',
  'eta',
  'asap',
  'fyi',
  'llm',
  'sdk',
  'ide',
  'dns',
  'http',
  'https',
  'ssh',
  'vpn',
  'mvp',
  'kpi',
  'ceo',
  'cto',
  'hr',
  'npm',
  'mcp',
  'rag',
  'ml',
  'gpt',
  'onnx',
  'stt',
  'tts',
  'vad',
  'ok',
  'yaml',
  'xml',
  'jwt',
  'sso',
  'saas',
  'gguf',
  'ssl',
  'tls',
  'ip',
  'vm',
  'db',
  'eod',
  'eow',
  'otp',
  'pto',
])

/** Ordinal words that can open a list item, and the item number they carry. */
export const ENUMERATORS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  firstly: 1,
  secondly: 2,
  thirdly: 3,
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  '10': 10,
}

/** Words that may join an enumerator into its arc: "and three", "one is". */
export const ENUMERATOR_LEADS: ReadonlySet<string> = new Set(['and', 'then', 'number'])
export const ENUMERATOR_TAILS: ReadonlySet<string> = new Set(['is', 'was', 'would', 'will'])

export const NUMBER_UNITS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
}

export const NUMBER_TEENS: Readonly<Record<string, number>> = {
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
}

export const NUMBER_TENS: Readonly<Record<string, number>> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
}

export const NUMBER_SCALES: Readonly<Record<string, number>> = {
  thousand: 1_000,
  million: 1_000_000,
}
