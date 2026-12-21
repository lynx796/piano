/** In-place radix-2 complex FFT, plus a cached real-input magnitude helper. */

export class FFT {
  readonly n: number
  private rev: Uint32Array
  private cos: Float32Array
  private sin: Float32Array
  private re: Float32Array
  private im: Float32Array
  readonly window: Float32Array

  constructor(n: number) {
    if (n & (n - 1)) throw new Error('FFT size must be a power of two')
    this.n = n
    this.rev = new Uint32Array(n)
    const bits = Math.log2(n)
    for (let i = 0; i < n; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1)
      this.rev[i] = r
    }
    this.cos = new Float32Array(n / 2)
    this.sin = new Float32Array(n / 2)
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((-2 * Math.PI * i) / n)
      this.sin[i] = Math.sin((-2 * Math.PI * i) / n)
    }
    this.re = new Float32Array(n)
    this.im = new Float32Array(n)
    this.window = new Float32Array(n)
    for (let i = 0; i < n; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))
  }

  /** Magnitude spectrum (n/2 bins) of a windowed real frame. */
  magnitudes(frame: Float32Array, out: Float32Array): void {
    const { n, re, im, rev, cos, sin, window } = this
    for (let i = 0; i < n; i++) {
      re[rev[i]] = frame[i] * window[i]
      im[rev[i]] = 0
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1
      const step = n / size
      for (let start = 0; start < n; start += size) {
        for (let k = 0; k < half; k++) {
          const c = cos[k * step]
          const s = sin[k * step]
          const a = start + k
          const b = a + half
          const tr = re[b] * c - im[b] * s
          const ti = re[b] * s + im[b] * c
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] += tr
          im[a] += ti
        }
      }
    }
    for (let i = 0; i < n / 2; i++) out[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i])
  }
}
