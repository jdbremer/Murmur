import { availableParallelism } from 'node:os'

/**
 * Threads for a CPU inference sidecar (audit #38).
 *
 * Both sidecars used a hard-coded 4. On an 8-core/16-thread Windows desktop —
 * where whisper is CPU-only — that left most of the machine idle and made a
 * long take far likelier to hit its decode budget; on a dual-core laptop it
 * oversubscribed.
 *
 * Half the logical CPUs approximates the physical (or performance) cores on
 * both SMT x86 and Apple Silicon, which is where llama.cpp and whisper.cpp
 * scale; past 8 they gain little and starve the rest of the system. Whisper
 * and the polish model can decode at the same time (a partial during a
 * speculative polish), and half each keeps that from oversubscribing.
 */
export function inferenceThreads(logical: number = safeParallelism()): number {
  return Math.max(2, Math.min(8, Math.floor(logical / 2)))
}

function safeParallelism(): number {
  try {
    return availableParallelism()
  } catch {
    return 8
  }
}
