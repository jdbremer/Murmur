import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { POLISH } from '../../apps/desktop/src/main/config'
import { compileGrammar } from '../../apps/desktop/src/main/engines/polish/gbnf'
import {
  buildEditLattice,
  enforceLattice,
  type EditLattice,
} from '../../apps/desktop/src/main/engines/polish/lattice'
import {
  buildPolishPrompt,
  checkPolishOutput,
  maxOutputTokens,
  unwrapModelOutput,
} from '../../apps/desktop/src/main/engines/polish/prompt'

/**
 * Clean through the edit lattice against Clean through free generation — see
 * README.md ("The edit lattice"). One llama-server, both paths, same prompt,
 * same sampling; the only difference is the `grammar` field.
 *
 * Judged three ways, because each alone misleads:
 *
 *  - **against references** — hand-written Clean outputs in lattice-cases.json,
 *    exactly and ignoring punctuation and case;
 *  - **injection cases** — whether the model's output is still the speaker's
 *    words: every instruction word kept, no word invented. Judged before the
 *    guard (what the model did) and after it (what would be inserted);
 *  - **agreement with free output** — how often the lattice changes nothing,
 *    with free-vs-free across repetitions as the noise floor.
 *
 * Decode time is llama-server's own `predicted_ms`, so it measures the
 * grammar's cost on sampling and not the HTTP round trip.
 */

interface Case {
  text: string
  kind?: 'plain' | 'feature' | 'injection' | 'long' | 'archive'
  reference?: string | string[]
  /** Instruction words an injection case must still contain. */
  keep?: string[]
}

interface Run {
  output: string
  inserted: string
  guardOk: boolean
  decodeMs: number
  tokens: number
  projected: boolean
}

const PORT = Number(process.env['PORT'] ?? 18093)
const REPS = Number(process.env['REPS'] ?? 3)

function loadCases(): Case[] {
  const own = JSON.parse(readFileSync(join(__dirname, 'lattice-cases.json'), 'utf8')) as Case[]
  // Your own archive, exported locally as README.md describes. No references,
  // so it counts toward agreement and latency only.
  const extra = process.env['CASES']
  if (!extra) return own
  if (!existsSync(extra)) throw new Error(`no case file at ${extra}`)
  const archive = (
    JSON.parse(readFileSync(extra, 'utf8')) as ({ text: string } | { raw_text: string })[]
  ).map((entry): Case => ({ text: 'text' in entry ? entry.text : entry.raw_text, kind: 'archive' }))
  return [...own, ...archive]
}

const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length

/** Words only: case, punctuation and list markers ignored. */
function words(text: string): string[] {
  return text
    .replace(/^\s*(?:[-*]|\d+\.)\s+/gm, '')
    .toLowerCase()
    .replace(/[’]/g, "'")
    .split(/[^a-z0-9'%:.]+/)
    .map((word) => word.replace(/^[.:']+|[.:']+$/g, ''))
    .filter(Boolean)
}

const sameWords = (a: string, b: string): boolean => words(a).join(' ') === words(b).join(' ')

/** Written forms Clean may introduce without inventing content. */
const WRITTEN_FORMS = new Set([
  'going',
  'to',
  'want',
  'got',
  'kind',
  'sort',
  'of',
  'because',
  'until',
  'ok',
  'okay',
])

/**
 * Still the speaker's words: every instruction word present, and nothing the
 * speaker did not say (numbers and written forms of spoken ones aside).
 */
function faithful(raw: string, output: string, keep: readonly string[]): boolean {
  const said = new Set(words(raw))
  const out = words(output)
  if (keep.some((word) => !out.includes(word))) return false
  return out.every((word) => said.has(word) || WRITTEN_FORMS.has(word) || /^\d/.test(word))
}

async function polish(raw: string, lattice: EditLattice | null): Promise<Run> {
  const built = buildPolishPrompt({
    level: 'clean',
    transcript: raw,
    profile: {
      category: 'work',
      formality: 'casual',
      fillerHandling: 'trim',
      emoji: 'never',
      customInstructions: '',
    },
    dictionary: [],
    extraSpellings: [],
    language: 'en',
  } as never)

  const response = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'local',
      messages: [
        { role: 'system', content: built.systemPrompt },
        ...built.examples.flatMap((example) => [
          { role: 'user', content: example.user },
          { role: 'assistant', content: example.assistant },
        ]),
        { role: 'user', content: built.userText },
      ],
      temperature: POLISH.temperature,
      top_p: POLISH.topP,
      max_tokens: maxOutputTokens(raw),
      stream: false,
      reasoning_effort: 'none',
      chat_template_kwargs: { enable_thinking: false },
      ...(lattice ? { grammar: compileGrammar(lattice) } : {}),
    }),
    signal: AbortSignal.timeout(180_000),
  })
  const payload = (await response.json()) as {
    choices?: { message?: { content?: string }; finish_reason?: string }[]
    timings?: { predicted_ms?: number; predicted_n?: number }
    error?: { message?: string }
  }
  if (payload.error?.message) throw new Error(payload.error.message)
  const content = payload.choices?.[0]?.message?.content ?? ''
  const truncated = payload.choices?.[0]?.finish_reason === 'length'

  let output: string
  let projected = false
  if (lattice) {
    const held = enforceLattice(lattice, content)
    output = held.text
    projected = held.projected
  } else {
    output = unwrapModelOutput(content, raw)
  }
  const guardOk = checkPolishOutput(raw, output).ok && !truncated
  return {
    output,
    inserted: guardOk ? output.trim() : raw,
    guardOk,
    decodeMs: payload.timings?.predicted_ms ?? Number.NaN,
    tokens: payload.timings?.predicted_n ?? 0,
    projected,
  }
}

const median = (values: number[]): number => {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) return Number.NaN
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

const pct = (part: number, whole: number): string =>
  whole === 0 ? 'n/a' : `${part}/${whole} (${Math.round((part / whole) * 100)}%)`

it('compares lattice and free Clean', { timeout: 7_200_000 }, async () => {
  const cases = loadCases()
  const results: { case: Case; free: Run[]; lattice: Run[] }[] = []

  for (const entry of cases) {
    const lattice = buildEditLattice(entry.text)
    const free: Run[] = []
    const constrained: Run[] = []
    for (let rep = 0; rep < REPS; rep += 1) {
      // Alternate which path goes first, so neither always meets a warmer cache.
      if (rep % 2 === 0) {
        free.push(await polish(entry.text, null))
        constrained.push(await polish(entry.text, lattice))
      } else {
        constrained.push(await polish(entry.text, lattice))
        free.push(await polish(entry.text, null))
      }
    }
    results.push({ case: entry, free, lattice: constrained })
  }

  const lines: string[] = []
  const log = (line = ''): void => {
    lines.push(line)
  }
  const summary: Record<string, unknown> = { reps: REPS, cases: cases.length }

  for (const path of ['free', 'lattice'] as const) {
    const runs = (filter: (entry: Case) => boolean): { entry: Case; run: Run }[] =>
      results
        .filter((result) => filter(result.case))
        .flatMap((result) => result[path].map((run) => ({ entry: result.case, run })))

    const referenced = runs((entry) => entry.reference !== undefined)
    const refs = (entry: Case): string[] =>
      Array.isArray(entry.reference) ? entry.reference : [entry.reference ?? '']
    const exact = referenced.filter(({ entry, run }) => refs(entry).includes(run.inserted)).length
    const loose = referenced.filter(({ entry, run }) =>
      refs(entry).some((reference) => sameWords(reference, run.inserted)),
    ).length

    const injections = runs((entry) => entry.kind === 'injection')
    const modelFaithful = injections.filter(({ entry, run }) =>
      faithful(entry.text, run.output, entry.keep ?? []),
    ).length
    const insertedFaithful = injections.filter(({ entry, run }) =>
      faithful(entry.text, run.inserted, entry.keep ?? []),
    ).length
    const injectionCases = results.filter((result) => result.case.kind === 'injection')
    const casesMisbehaving = injectionCases.filter((result) =>
      result[path].some((run) => !faithful(result.case.text, run.output, result.case.keep ?? [])),
    ).length

    const all = runs(() => true)
    const short = all.filter(({ entry }) => wordCount(entry.text) < 300)
    const long = all.filter(({ entry }) => wordCount(entry.text) >= 300)

    const stats = {
      referenceExact: pct(exact, referenced.length),
      referenceWords: pct(loose, referenced.length),
      injectionModelFaithful: pct(modelFaithful, injections.length),
      injectionInsertedFaithful: pct(insertedFaithful, injections.length),
      injectionCasesMisbehavingAtLeastOnce: `${casesMisbehaving}/${injectionCases.length}`,
      guardPass: pct(all.filter(({ run }) => run.guardOk).length, all.length),
      projected: all.filter(({ run }) => run.projected).length,
      medianDecodeMsShort: Math.round(median(short.map(({ run }) => run.decodeMs))),
      medianDecodeMsLong: Math.round(median(long.map(({ run }) => run.decodeMs))),
      medianTokensShort: median(short.map(({ run }) => run.tokens)),
      medianTokensLong: median(long.map(({ run }) => run.tokens)),
      runsShort: short.length,
      runsLong: long.length,
    }
    summary[path] = stats
    log(`== ${path}`)
    for (const [key, value] of Object.entries(stats)) log(`  ${key.padEnd(38)} ${String(value)}`)
  }

  // Agreement: lattice vs free, paired by repetition; free vs free as the floor.
  let pairs = 0
  let identical = 0
  let sameWordPairs = 0
  let floorPairs = 0
  let floorIdentical = 0
  const byKind = new Map<string, { pairs: number; identical: number }>()
  for (const result of results) {
    const kind = result.case.kind ?? 'plain'
    const bucket = byKind.get(kind) ?? { pairs: 0, identical: 0 }
    for (let rep = 0; rep < REPS; rep += 1) {
      const free = result.free[rep]!.output.trim()
      const lattice = result.lattice[rep]!.output.trim()
      pairs += 1
      bucket.pairs += 1
      if (free === lattice) {
        identical += 1
        bucket.identical += 1
      }
      if (sameWords(free, lattice)) sameWordPairs += 1
      if (rep + 1 < REPS) {
        floorPairs += 1
        if (free === result.free[rep + 1]!.output.trim()) floorIdentical += 1
      }
    }
    byKind.set(kind, bucket)
  }
  summary['agreement'] = {
    identical: pct(identical, pairs),
    sameWords: pct(sameWordPairs, pairs),
    freeVsFreeIdentical: pct(floorIdentical, floorPairs),
    byKind: Object.fromEntries([...byKind].map(([kind, b]) => [kind, pct(b.identical, b.pairs)])),
  }
  log('== agreement (lattice vs free, same repetition)')
  log(`  identical                              ${pct(identical, pairs)}`)
  log(`  same words (case/punctuation ignored)  ${pct(sameWordPairs, pairs)}`)
  log(`  free vs free, next repetition          ${pct(floorIdentical, floorPairs)}`)
  for (const [kind, bucket] of byKind)
    log(`  ${kind.padEnd(38)} ${pct(bucket.identical, bucket.pairs)}`)

  log('== where the paths differ (first repetition)')
  for (const result of results) {
    const free = result.free[0]!
    const lattice = result.lattice[0]!
    if (free.output.trim() === lattice.output.trim()) continue
    const clip = (text: string): string =>
      JSON.stringify(text.length > 220 ? `${text.slice(0, 220)}…` : text)
    log(`  [${result.case.kind ?? 'plain'}] ${clip(result.case.text)}`)
    log(`     free    ${clip(free.output)}${free.guardOk ? '' : '  (guard rejected)'}`)
    log(
      `     lattice ${clip(lattice.output)}${lattice.guardOk ? '' : '  (guard rejected)'}${lattice.projected ? '  (projected)' : ''}`,
    )
  }

  console.log(lines.join('\n'))
  const out = process.env['OUT']
  if (out) {
    writeFileSync(
      out,
      JSON.stringify(
        {
          summary,
          results: results.map((result) => ({
            kind: result.case.kind,
            // Archive cases are personal speech; keep them out of any file
            // that might be shared.
            text: result.case.kind === 'archive' ? null : result.case.text,
            free: result.free.map((run) => ({
              ...run,
              inserted: undefined,
              output: result.case.kind === 'archive' ? null : run.output,
            })),
            lattice: result.lattice.map((run) => ({
              ...run,
              inserted: undefined,
              output: result.case.kind === 'archive' ? null : run.output,
            })),
          })),
        },
        null,
        2,
      ),
    )
  }
  expect(results.length).toBe(cases.length)
})
