import { EventEmitter } from 'node:events'

import { beforeEach, describe, expect, it } from 'vitest'

import { createNullLogger } from '../src/main/logging'
import { superviseRenderer, type SupervisedWindow } from '../src/main/windows/supervise'

/**
 * Renderer supervision (reliability audit, finding 15): a dead capture page
 * used to stay dead until the app restarted.
 */

class FakeContents extends EventEmitter {
  reloads = 0
  crashes = 0
  destroyed = false
  reload(): void {
    this.reloads += 1
  }
  forcefullyCrashRenderer(): void {
    this.crashes += 1
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
}

let contents: FakeContents
let window: SupervisedWindow
let clock: number
let timers: { at: number; run: () => void }[]
let gone: string[]
let recovered: number

function advance(ms: number): void {
  clock += ms
  const due = timers.filter((timer) => timer.at <= clock)
  timers = timers.filter((timer) => timer.at > clock)
  for (const timer of due) timer.run()
}

function crash(reason = 'crashed'): void {
  contents.emit('render-process-gone', {}, { reason, exitCode: 11 })
}

beforeEach(() => {
  contents = new FakeContents()
  window = {
    isDestroyed: () => false,
    webContents: contents as unknown as SupervisedWindow['webContents'],
  }
  clock = 0
  timers = []
  gone = []
  recovered = 0
  superviseRenderer(window, {
    name: 'capture',
    log: createNullLogger(),
    onGone: (reason) => gone.push(reason),
    onRecovered: () => (recovered += 1),
    hangMs: 5_000,
    maxCrashes: 3,
    now: () => clock,
    setTimer: (run, ms) => {
      const timer = { at: clock + ms, run }
      timers.push(timer)
      return timer
    },
    clearTimer: (handle) => {
      timers = timers.filter((timer) => timer !== handle)
    },
  })
})

describe('superviseRenderer', () => {
  it('reloads a crashed page and reports both edges', () => {
    crash()
    expect(gone).toEqual(['crashed'])
    advance(0)
    expect(contents.reloads).toBe(1)

    contents.emit('did-finish-load')
    expect(recovered).toBe(1)
    // An ordinary later load (a dev reload) is not a recovery.
    contents.emit('did-finish-load')
    expect(recovered).toBe(1)
  })

  it('ignores a clean exit', () => {
    crash('clean-exit')
    advance(10_000)
    expect(gone).toEqual([])
    expect(contents.reloads).toBe(0)
  })

  it('backs off between repeated crashes and gives up on a crash loop', () => {
    crash()
    advance(0)
    crash()
    advance(500)
    expect(contents.reloads).toBe(1)
    advance(500)
    expect(contents.reloads).toBe(2)
    crash()
    advance(4_000)
    expect(contents.reloads).toBe(3)

    crash()
    advance(60_000)
    expect(contents.reloads).toBe(3)
  })

  it('forgets old crashes', () => {
    for (let index = 0; index < 3; index += 1) {
      crash()
      advance(70_000)
    }
    crash()
    advance(0)
    expect(contents.reloads).toBe(4)
  })

  it('crashes a page that stays hung, which then reloads', () => {
    contents.emit('unresponsive')
    advance(4_999)
    expect(contents.crashes).toBe(0)
    advance(1)
    expect(contents.crashes).toBe(1)
  })

  it('leaves alone a page that recovers from a stall in time', () => {
    contents.emit('unresponsive')
    advance(3_000)
    contents.emit('responsive')
    advance(10_000)
    expect(contents.crashes).toBe(0)
  })

  it('does not touch a destroyed window', () => {
    crash()
    contents.destroyed = true
    advance(0)
    expect(contents.reloads).toBe(0)
  })
})
