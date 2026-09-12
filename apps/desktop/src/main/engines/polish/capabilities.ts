import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'

const probes = new Map<string, Promise<string>>()

/** Probe the actual binary, since user overrides and installed sidecars may be older. */
export function serverHelp(binary: string): Promise<string> {
  let key: string
  try {
    const stat = statSync(binary)
    key = `${binary}:${stat.mtimeMs}:${stat.size}`
  } catch {
    return Promise.resolve('')
  }
  const cached = probes.get(key)
  if (cached) return cached
  const result = new Promise<string>((resolve) => {
    execFile(
      binary,
      ['--help'],
      { timeout: 5_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => resolve(error ? '' : `${stdout}\n${stderr}`),
    )
  })
  probes.set(key, result)
  return result
}

/** Experimental: the full corpus regressed, so require an explicit opt-in. */
export function phraseReuseArgs(
  help: string,
  modelId: string,
  platform: string = process.platform,
  arch: string = process.arch,
): string[] {
  if (
    platform !== 'darwin' ||
    arch !== 'arm64' ||
    modelId !== 'granite-4.1-3b-instruct-q4_k_m' ||
    process.env['MURMUR_NGRAM'] !== '1'
  )
    return []
  if (
    ![
      '--spec-type',
      'ngram-simple',
      '--spec-ngram-simple-size-n',
      '--spec-ngram-simple-size-m',
    ].every((flag) => help.includes(flag))
  )
    return []
  return [
    '--spec-type',
    'ngram-simple',
    '--spec-ngram-simple-size-n',
    '3',
    '--spec-ngram-simple-size-m',
    '16',
  ]
}
