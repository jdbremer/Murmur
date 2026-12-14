import { useCallback, useEffect, useState } from 'react'

import type { FailureStage, Reliability } from '@murmur/shared'

import { Button, Card, InlineError } from '../../../components/Section'
import { formatNumber } from '../../../format'
import { errorMessage } from '../../../lib/errors'

/**
 * How often dictation failed on this machine, and where (audit Phase 4).
 *
 * The counts come from a log that holds no words — the stage, the error code
 * and the message the pill showed — so this card, and the report it can save,
 * are safe to show anyone. "Didn't catch that" is counted apart: a press with
 * no speech in it is not the app failing.
 */
const STAGE_LABELS: Record<FailureStage, string> = {
  listening: 'Listening',
  transcribing: 'Transcribing',
  polishing: 'Polishing',
  inserting: 'Inserting',
  idle: 'Starting',
}

export function ReliabilityCard(): React.JSX.Element | null {
  const [reliability, setReliability] = useState<Reliability | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    const load = (): void => {
      window.murmur.insights
        .reliability()
        .then((value) => {
          if (active) setReliability(value)
        })
        .catch((cause: unknown) => {
          if (active) setError(errorMessage(cause))
        })
    }
    load()
    const unsubscribe = window.murmur.history.subscribe(load)
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const exportReport = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const { path } = await window.murmur.diagnostics.export()
      setSaved(path)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [])

  const openLogs = useCallback(async () => {
    try {
      await window.murmur.diagnostics.openLogs()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }, [])

  if (!reliability) return null

  const attempts = reliability.dictations + reliability.failures
  const rate = attempts > 0 ? (reliability.dictations / attempts) * 100 : null
  const worst = Math.max(1, ...reliability.byStage.map((row) => row.count))

  return (
    <Card className="mt-4">
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.07em] text-ink-faint">
          Reliability
        </h2>
        <p className="text-[12px] text-ink-muted">Last {reliability.days} days</p>
      </div>

      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
        <p className="text-[22px] font-semibold tabular-nums text-ink">
          {rate === null ? '—' : `${rate >= 99.95 ? '100' : rate.toFixed(1)}%`}
        </p>
        <p className="text-[13px] text-ink-muted">
          {formatNumber(reliability.dictations)} landed · {formatNumber(reliability.failures)}{' '}
          failed
          {reliability.noSpeech > 0 ? ` · ${formatNumber(reliability.noSpeech)} heard nothing` : ''}
        </p>
      </div>

      {reliability.byStage.length > 0 && (
        <dl className="mt-3 space-y-1.5">
          {reliability.byStage.map((row) => (
            <div key={row.stage} className="flex items-center gap-3">
              <dt className="w-24 shrink-0 text-[12px] text-ink-muted">
                {STAGE_LABELS[row.stage]}
              </dt>
              <dd className="flex flex-1 items-center gap-2">
                <span
                  className="h-1.5 rounded-full bg-danger/60"
                  style={{ width: `${Math.max(4, (row.count / worst) * 100)}%` }}
                />
                <span className="text-[12px] tabular-nums text-ink">{formatNumber(row.count)}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}

      {reliability.recent.length > 0 && (
        <ul className="mt-3 space-y-1 border-t border-line pt-3">
          {reliability.recent.slice(0, 5).map((row) => (
            <li key={`${row.ts}-${row.code}`} className="flex gap-3 text-[12px]">
              <span className="w-28 shrink-0 tabular-nums text-ink-faint">
                {new Date(row.ts).toLocaleString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })}
              </span>
              <span className="text-ink-muted">
                {STAGE_LABELS[row.stage]} — {row.detail || row.code}
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button onClick={() => void exportReport()} disabled={busy}>
          Save diagnostic report…
        </Button>
        <Button onClick={() => void openLogs()}>Open log folder</Button>
        {saved && <p className="text-[12px] text-ink-muted">Saved. It has no transcripts in it.</p>}
      </div>
      <InlineError>{error}</InlineError>
    </Card>
  )
}
