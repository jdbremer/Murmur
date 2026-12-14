import { z } from 'zod'

import { DictationErrorCodeSchema } from './dictation'

/**
 * How often dictation fails on this machine, and where (audit Phase 4).
 *
 * Built from `dictation_failures`, which holds no words — only the stage a
 * dictation died in, its error code, the engine, and the short message the
 * pill showed. Without it none of the reliability fixes can be measured in
 * the field: a timeout looks the same as a success to the history.
 */
export const FailureStageSchema = z.enum([
  'listening',
  'transcribing',
  'polishing',
  'inserting',
  'idle',
])
export type FailureStage = z.infer<typeof FailureStageSchema>

export const FailureRowSchema = z.object({
  ts: z.number().int(),
  stage: FailureStageSchema,
  code: DictationErrorCodeSchema,
  engine: z.string().nullable(),
  detail: z.string(),
})
export type FailureRow = z.infer<typeof FailureRowSchema>

export const ReliabilitySchema = z.object({
  /** The window the counts cover. */
  days: z.number().int().positive(),
  /** Dictations that landed in the window. */
  dictations: z.number().int().nonnegative(),
  /** Real failures: everything but "didn't catch that". */
  failures: z.number().int().nonnegative(),
  /** Presses that heard no speech — counted, but not a fault. */
  noSpeech: z.number().int().nonnegative(),
  byStage: z.array(z.object({ stage: FailureStageSchema, count: z.number().int() })),
  byCode: z.array(z.object({ code: DictationErrorCodeSchema, count: z.number().int() })),
  /** The latest failures, newest first. */
  recent: z.array(FailureRowSchema),
})
export type Reliability = z.infer<typeof ReliabilitySchema>

export const DiagnosticExportResultSchema = z.object({
  /** Where the report was written; null when the user cancelled the save. */
  path: z.string().nullable(),
})
export type DiagnosticExportResult = z.infer<typeof DiagnosticExportResultSchema>
