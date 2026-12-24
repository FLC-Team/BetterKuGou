const BLOCK_FRAMES = 512

class AudioOutputProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.sequence = 0
    this.epoch = 0
    this.credits = 0
    this.inFlight = 0
    this.host = null
    this.pendingAt = null
    this.flushing = false
    this.failed = false
    this.filled = 0
    this.block = new Float32Array(BLOCK_FRAMES * 2)
    this.reportAt = 0
    this.port.onmessage = ({ data }) => this.control(data)
  }

  control(message) {
    if (message.type === 'connect') {
      this.host = message.port
      this.epoch = message.epoch
      this.credits = message.credits
      this.host.onmessage = ({ data }) => this.onHostMessage(data)
      this.host.onmessageerror = () => this.fail({ code: 'AUDIO_OUTPUT_PORT' })
      this.host.start?.()
    } else if (message.type === 'flush' && this.host && !this.failed) {
      this.epoch = message.epoch
      this.filled = 0
      this.sequence = 0
      this.credits = 0
      this.inFlight = 0
      this.flushing = true
      this.pendingAt = currentFrame
      try { this.host.postMessage({ type: 'flush', epoch: this.epoch }) } catch { this.fail({ code: 'AUDIO_OUTPUT_DISCONNECTED' }) }
    } else if (message.type === 'dispose') {
      this.host?.close?.()
      this.host = null
    }
  }

  onHostMessage(message) {
    if (message?.type === 'error') { this.fail(message); return }
    if (message?.epoch !== this.epoch || this.failed) return
    if (message.type === 'flushed') {
      this.flushing = false
      this.pendingAt = null
      this.credits = message.credits
    } else if (message.type === 'credit' && !this.flushing && this.inFlight > 0) {
      this.inFlight--
      this.pendingAt = this.inFlight ? currentFrame : null
      this.credits = Math.min(32, this.credits + 1)
    }
    if (!this.flushing && ['credit', 'clock'].includes(message.type) && currentFrame >= this.reportAt &&
      Number.isFinite(message.renderedFrames)) {
      const frames = Math.max(0, this.sequence * BLOCK_FRAMES + this.filled - message.renderedFrames)
      this.reportAt = currentFrame + sampleRate / 10
      this.port.postMessage({ type: 'latency', frames })
    }
  }

  fail(message) {
    if (this.failed) return
    this.failed = true
    this.host?.close?.()
    this.host = null
    this.port.postMessage({ type: 'error', code: message.code, message: message.message })
  }

  /** Transfer a bounded number of planar blocks. The graph output stays silent on this branch. */
  process(inputs) {
    if (!this.host || this.failed) return true
    if (this.pendingAt != null && currentFrame - this.pendingAt > sampleRate * 0.65) {
      this.fail({ code: 'AUDIO_OUTPUT_TIMEOUT' })
      return true
    }
    const left = inputs[0]?.[0]
    const right = inputs[0]?.[1] || left
    if (!left || this.flushing || this.credits <= 0) return true

    let cursor = 0
    while (cursor < left.length && this.credits > 0) {
      const frames = Math.min(left.length - cursor, BLOCK_FRAMES - this.filled)
      this.block.set(left.subarray(cursor, cursor + frames), this.filled)
      this.block.set(right.subarray(cursor, cursor + frames), BLOCK_FRAMES + this.filled)
      this.filled += frames
      cursor += frames
      if (this.filled === BLOCK_FRAMES) {
        this.credits--
        this.inFlight++
        this.pendingAt ??= currentFrame
        // Electron's utility port clones the typed array. Its transfer list accepts ports, not PCM buffers.
        try { this.host.postMessage({ type: 'pcm', epoch: this.epoch, sequence: this.sequence++, pcm: this.block }) } catch {
          this.fail({ code: 'AUDIO_OUTPUT_DISCONNECTED' })
          return true
        }
        this.filled = 0
      }
    }
    return true
  }
}

registerProcessor('bk-audio-output', AudioOutputProcessor)
