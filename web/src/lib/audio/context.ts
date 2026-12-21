/** Shared AudioContext. Safari only starts audio after a user gesture, so call unlock() from a tap handler. */

let ctx: AudioContext | null = null
let master: GainNode | null = null

export function audio(): AudioContext {
  if (!ctx) {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    ctx = new AC({ latencyHint: 'interactive' })
    master = ctx.createGain()
    master.gain.value = 0.9
    master.connect(ctx.destination)
  }
  return ctx
}

export function masterOut(): GainNode {
  audio()
  return master!
}

export function setMasterVolume(v: number): void {
  masterOut().gain.value = Math.max(0, Math.min(1.5, v))
}

export async function unlock(): Promise<void> {
  const c = audio()
  if (c.state !== 'running') await c.resume()
  // iOS: play one silent buffer inside the gesture to fully unlock output.
  const b = c.createBuffer(1, 1, c.sampleRate)
  const s = c.createBufferSource()
  s.buffer = b
  s.connect(c.destination)
  s.start()
}

/** Convert a performance.now() timestamp (ms) to AudioContext time (s), and back. */
export function toCtxTime(perfMs: number): number {
  const c = audio()
  const ts = c.getOutputTimestamp?.()
  if (ts && ts.contextTime !== undefined && ts.performanceTime !== undefined && ts.performanceTime > 0) {
    return ts.contextTime + (perfMs - ts.performanceTime) / 1000
  }
  return c.currentTime + (perfMs - performance.now()) / 1000
}

export function toPerfMs(ctxTime: number): number {
  const c = audio()
  const ts = c.getOutputTimestamp?.()
  if (ts && ts.contextTime !== undefined && ts.performanceTime !== undefined && ts.performanceTime > 0) {
    return ts.performanceTime + (ctxTime - ts.contextTime) * 1000
  }
  return performance.now() + (ctxTime - c.currentTime) * 1000
}
