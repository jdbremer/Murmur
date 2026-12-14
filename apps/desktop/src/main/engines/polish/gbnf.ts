import { FINALS, SEPARATORS, type EditLattice, type LatticeEdge } from './lattice'

/**
 * Compile an {@link EditLattice} to a GBNF grammar for llama-server.
 *
 * Mechanical on purpose: one rule per automaton state, one alternative per
 * edge, each alternative the edge's literal (or a group of them) followed by a
 * reference to the next state. Nothing is decided here, so the grammar accepts
 * exactly what `acceptsLattice` accepts — the tests check both against the
 * same strings.
 *
 * Each state's references sit at the end of their alternative, and llama.cpp
 * does not grow its parse stack for a reference in tail position, so a
 * 300-word dictation is a 1,200-rule chain without a 1,200-deep stack. The
 * separator and ending sets are shared rules rather than repeated groups.
 */
export function compileGrammar(lattice: EditLattice): string {
  const lines = [`root ::= ${lattice.start}`]
  for (const state of lattice.states) {
    const alternatives = (lattice.edges.get(state) ?? []).map(alternative)
    lines.push(`${state} ::= ${alternatives.join(' | ')}`)
  }
  lines.push(`sep ::= ${SEPARATORS.map(literal).join(' | ')}`)
  lines.push(`fin ::= ${FINALS.map(literal).join(' | ')}`)
  return `${lines.join('\n')}\n`
}

function alternative(edge: LatticeEdge): string {
  const parts: string[] = []
  const emitted = emission(edge.emit)
  if (emitted) parts.push(emitted)
  if (edge.to) parts.push(edge.to)
  return parts.length > 0 ? parts.join(' ') : '""'
}

function emission(emit: readonly string[]): string | null {
  if (emit === SEPARATORS) return 'sep'
  if (emit === FINALS) return 'fin'
  const options = [...new Set(emit)]
  if (options.length === 1 && options[0] === '') return null
  if (options.length === 1) return literal(options[0]!)
  return `(${options.map(literal).join(' | ')})`
}

/** A GBNF string literal. */
export function literal(text: string): string {
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
  return `"${escaped}"`
}
