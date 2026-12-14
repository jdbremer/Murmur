import { describe, expect, it } from 'vitest'

import { settleTokens, splitTail } from '../src/renderer/bar/caption-text'
import { BarPresenter, CAPTION, describePill, PILL } from '../src/renderer/bar/visual'

/** The live-caption Island's pure parts (CaptionLine.tsx draws them). */
describe('caption text', () => {
  it('shimmers only the word that may still grow', () => {
    expect(splitTail(' If I hosted this my')).toEqual({ stable: 'If I hosted this ', tail: 'my' })
    expect(splitTail('Kuber')).toEqual({ stable: '', tail: 'Kuber' })
    expect(splitTail('')).toEqual({ stable: '', tail: '' })
  })

  it('fades what the polish removed and drops in what it added', () => {
    const { raw, inserted } = settleTokens('um so I think we ship it', 'So, I think we ship it.')
    expect(raw.filter((t) => t.mark === 'gone').map((t) => t.text)).toEqual(['um'])
    expect(inserted.filter((t) => t.mark === 'fresh').map((t) => t.text)).toEqual(['So', ',', '.'])
    // Punctuation sits against its word.
    expect(inserted.map((t) => (t.space ? ' ' : '') + t.text).join('')).toBe(
      'So, I think we ship it.',
    )
  })

  it('pairs each kept or recased word with its raw place, for the slide', () => {
    const { raw, inserted } = settleTokens('um so I think', 'So, I think.')
    expect(inserted.map((t) => [t.text, t.from === -1 ? null : raw[t.from]!.text])).toEqual([
      ['So', 'so'],
      [',', null],
      ['I', 'I'],
      ['think', 'think'],
      ['.', null],
    ])
  })

  it('treats identical lines as all kept', () => {
    const { raw, inserted } = settleTokens('Ship it.', 'Ship it.')
    expect([...raw, ...inserted].every((t) => t.mark === 'keep')).toBe(true)
  })
})

describe('the caption strip', () => {
  const listening = { state: 'listening', handsFree: false, level: 0.5, command: false } as const

  it('is one fixed size from the first word to the settle', () => {
    for (const phase of ['live', 'working', 'settle'] as const) {
      const visual = describePill(listening, false, 'island', phase)
      expect([visual.width, visual.height, visual.caption]).toEqual([
        CAPTION.width,
        CAPTION.height,
        phase,
      ])
    }
    expect(describePill(listening, false, 'island').width).toBe(PILL.width)
  })

  it('keeps the light and spectrum while live, and drops both to settle', () => {
    expect(describePill(listening, false, 'island', 'live')).toMatchObject({
      shape: 'spectrum',
      lit: true,
    })
    expect(
      describePill({ state: 'inserted', charCount: 3, method: 'paste' }, false, 'island', 'settle'),
    ).toMatchObject({ shape: 'step', lit: false, tone: null, label: '' })
  })

  it('is only the Island and the Lantern', () => {
    expect(describePill(listening, false, 'glow', 'live').caption).toBeNull()
    expect(describePill(listening, false, 'lantern', 'live').caption).toBe('live')
  })

  it('holds the ✓ for its full time after the settle', () => {
    const presenter = new BarPresenter()
    presenter.receive({ state: 'inserted', charCount: 3, method: 'paste' }, 1000, 2000)
    expect(presenter.present(2500).state).toBe('inserted')
    expect(presenter.expiresAt()).toBe(2000 + 900)
  })
})
