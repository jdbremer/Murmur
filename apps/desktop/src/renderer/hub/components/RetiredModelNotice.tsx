import { useModels } from '../../hooks/useModels'
import { useSettings } from '../../hooks/useSettings'
import { Banner, Button } from '../../components/Section'
import { formatBytes } from '../../format'
import { retiredInUse } from '../sections/models/catalog-view'

/**
 * "The model you use has been replaced" — on the Dashboard, once per model.
 *
 * Retiring a model takes it off the list for everyone else and changes nothing
 * for the person using it, so this is news rather than a problem: it is not in
 * the readiness hero, it raises no system notification, and Murmur never
 * downloads or switches on its own. "Keep using it" is a real answer and is
 * remembered.
 */
export function RetiredModelNotice(): React.JSX.Element | null {
  const { models, downloads, error, busyModelId, download, select } = useModels()
  const { settings, update } = useSettings()
  if (!models || !settings) return null

  const installed = new Set(models.installed.map((model) => model.modelId))
  const notices = retiredInUse({
    entries: models.catalog.models,
    fits: models.hardware.fits,
    // Selected but not on disk is broken, not replaced: the readiness hero has it.
    selected: [settings.sttModelId, settings.polishModelId].filter(
      (id) => id !== null && installed.has(id),
    ),
    dismissed: settings.dismissedModelNotices,
  })
  if (notices.length === 0) return null

  return (
    <>
      {notices.map(({ retired, replacement }) => {
        const progress = downloads[replacement.id]
        const downloading =
          progress?.status === 'queued' ||
          progress?.status === 'downloading' ||
          progress?.status === 'verifying'
        const percent = progress?.totalBytes
          ? Math.floor((progress.receivedBytes / progress.totalBytes) * 100)
          : 0

        return (
          <Banner
            key={retired.id}
            tone="accent"
            title={`${replacement.displayName} replaces ${retired.displayName}`}
            actions={
              <>
                {installed.has(replacement.id) ? (
                  <Button
                    variant="primary"
                    disabled={busyModelId !== null}
                    onClick={() => void select(retired.kind, replacement.id)}
                  >
                    Switch to {replacement.displayName}
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    disabled={downloading}
                    onClick={() => void download(replacement.id)}
                  >
                    {downloading
                      ? `Downloading… ${percent}%`
                      : `Download · ${formatBytes(replacement.sizeBytes)}`}
                  </Button>
                )}
                <Button
                  onClick={() =>
                    void update({
                      dismissedModelNotices: [...settings.dismissedModelNotices, retired.id],
                    })
                  }
                >
                  Keep using {retired.displayName}
                </Button>
              </>
            }
          >
            Your {retired.kind === 'stt' ? 'speech' : 'polishing'} model still works and nothing has
            changed. We no longer offer it to new users because we now recommend{' '}
            {replacement.displayName} instead.
            {progress?.status === 'error' ? (
              <span className="mt-1 block text-warning">
                {progress.message ?? 'The download failed.'}
              </span>
            ) : error ? (
              <span className="mt-1 block text-warning">{error}</span>
            ) : null}
          </Banner>
        )
      })}
    </>
  )
}
