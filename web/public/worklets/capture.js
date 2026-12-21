// Forwards microphone audio to the main thread in blocks of 1024 samples, with the block's end time.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buf = new Float32Array(1024)
    this.fill = 0
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch) {
      let i = 0
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.buf.length - this.fill)
        this.buf.set(ch.subarray(i, i + n), this.fill)
        this.fill += n
        i += n
        if (this.fill === this.buf.length) {
          const endTime = currentTime + (i - ch.length) / sampleRate
          this.port.postMessage({ samples: this.buf, endTime }, [this.buf.buffer])
          this.buf = new Float32Array(1024)
          this.fill = 0
        }
      }
    }
    return true
  }
}
registerProcessor('capture', Capture)
