/** Stop waiting immediately without cancelling a shared model load or leaking listeners. */
export async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // The caller has already started `work`. Observe a late rejection even if
  // cancellation happened synchronously while that promise was being created.
  if (signal.aborted) void work.catch(() => undefined)
  signal.throwIfAborted()
  let abort: () => void = () => undefined
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([work, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
