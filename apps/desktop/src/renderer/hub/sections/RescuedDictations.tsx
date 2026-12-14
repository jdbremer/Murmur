import { useEffect, useRef, useState } from 'react'

import type { RescuedDictation } from '@murmur/shared'

import { Badge, Button } from '../../components/Section'
import { formatTimestamp } from '../../format'
import { errorMessage } from '../../lib/errors'
import { useToast } from '../components/ToastHost'

/**
 * Dictations that failed after the user had spoken, at the top of History.
 *
 * Every failure past the first word now keeps the audio and whatever text was
 * recognised (see `store/rescue.ts`). This is where the user gets them back:
 * "Transcribe again" saves the result as an ordinary history row and puts it
 * on the clipboard. Nothing is pasted — the field they were speaking into is
 * long gone, and pasting into whatever is in front now would be worse.
 *
 * Renders nothing when there is nothing to rescue, which is almost always: a
 * permanent empty "needs attention" box would teach people to ignore it.
 */
export function RescuedDictations(): React.JSX.Element | null {
  const [items, setItems] = useState<RescuedDictation[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  const toast = useToast()
  const active = useRef(true)

  useEffect(() => {
    active.current = true
    void window.murmur.rescue
      .list()
      .then((list) => {
        if (active.current) setItems(list)
      })
      .catch(() => undefined)
    const unsubscribe = window.murmur.rescue.subscribe((list) => {
      if (active.current) setItems(list)
    })
    return () => {
      active.current = false
      unsubscribe()
    }
  }, [])

  if (items.length === 0) return null

  const retry = async (item: RescuedDictation): Promise<void> => {
    setBusyId(item.id)
    try {
      const result = await window.murmur.rescue.retry({ id: item.id })
      toast.show({
        message: result.copied ? 'Recovered and copied' : 'Recovered',
        detail: result.copied
          ? 'Saved to your history, and on your clipboard to paste.'
          : 'Saved to your history.',
        tone: 'positive',
      })
    } catch (cause) {
      toast.show({
        message: 'Could not transcribe that',
        detail: errorMessage(cause),
        tone: 'danger',
      })
    } finally {
      if (active.current) setBusyId(null)
    }
  }

  const copy = async (item: RescuedDictation): Promise<void> => {
    try {
      const copied = await window.murmur.rescue.copy({ id: item.id })
      toast.show(
        copied
          ? { message: 'Copied what was recognised', tone: 'positive' }
          : { message: 'No text was recognised before it failed', tone: 'danger' },
      )
    } catch (cause) {
      toast.show({ message: 'Could not copy that', detail: errorMessage(cause), tone: 'danger' })
    }
  }

  const discard = async (item: RescuedDictation): Promise<void> => {
    // A rescue is the last copy of those words; unlike a history row there is
    // no undo, so ask.
    if (!window.confirm('Discard this recording? It cannot be recovered afterwards.')) return
    try {
      await window.murmur.rescue.discard({ id: item.id })
    } catch (cause) {
      toast.show({ message: 'Could not discard that', detail: errorMessage(cause), tone: 'danger' })
    }
  }

  return (
    <section className="mb-6" aria-label="Dictations that need attention">
      <h3 className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-warning">
        Needs attention
      </h3>
      <div className="divide-y divide-line overflow-hidden rounded-xl border border-warning/30 bg-surface-raised elev-1">
        {items.map((item) => (
          <RescuedRow
            key={item.id}
            item={item}
            busy={busyId === item.id}
            onRetry={() => void retry(item)}
            onCopy={() => void copy(item)}
            onDiscard={() => void discard(item)}
          />
        ))}
      </div>
      <p className="mt-2 px-1 text-[12px] leading-relaxed text-ink-faint">
        These didn’t make it into the app you were using. Murmur kept them for 14 days so your words
        aren’t lost.
      </p>
    </section>
  )
}

function RescuedRow({
  item,
  busy,
  onRetry,
  onCopy,
  onDiscard,
}: {
  item: RescuedDictation
  busy: boolean
  onRetry: () => void
  onCopy: () => void
  onDiscard: () => void
}): React.JSX.Element {
  const text = item.text?.trim() ?? ''
  return (
    <div className="flex items-start gap-3 px-4 py-3">
      <span className="w-14 shrink-0 pt-px text-[12px] tabular-nums text-ink-faint">
        {formatTimestamp(item.ts)}
      </span>

      <div className="min-w-0 flex-1">
        {text ? (
          <p className="select-text whitespace-pre-wrap text-[13px] leading-relaxed text-ink">
            {text}
            {item.hasAudio ? <span className="text-ink-faint"> …</span> : null}
          </p>
        ) : (
          <p className="text-[13px] italic leading-relaxed text-ink-muted">
            {item.hasAudio
              ? `${formatLength(item.durationMs)} of audio, not yet transcribed`
              : 'Nothing was recognised'}
          </p>
        )}
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Badge tone="warning" title={item.message}>
            {item.message}
          </Badge>
          {item.appName ? <Badge tone="neutral">{item.appName}</Badge> : null}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {item.hasAudio ? (
          <Button variant="primary" onClick={onRetry} disabled={busy}>
            {busy ? 'Transcribing…' : 'Transcribe again'}
          </Button>
        ) : (
          <Button variant="primary" onClick={onRetry} disabled={busy || !text}>
            {busy ? 'Saving…' : 'Save to history'}
          </Button>
        )}
        {text ? (
          <Button onClick={onCopy} disabled={busy}>
            Copy
          </Button>
        ) : null}
        <Button variant="danger" onClick={onDiscard} disabled={busy}>
          Discard
        </Button>
      </div>
    </div>
  )
}

/** "45 s", "2:05". */
function formatLength(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
