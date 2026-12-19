class PhaseShiftRecordingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkFrames = 4096;
    this.frameIndex = 0;
    this.buffer = new Float32Array(this.chunkFrames * 2);
    this.stopping = false;
    this.port.onmessage = (event) => {
      if (event.data?.type !== "stop" || this.stopping) return;
      this.flush();
      this.stopping = true;
      this.port.postMessage({ type: "stopped" });
    };
  }

  flush() {
    if (!this.frameIndex) return;
    const output = this.buffer.slice(0, this.frameIndex * 2);
    this.port.postMessage({ type: "pcm", buffer: output.buffer }, [output.buffer]);
    this.frameIndex = 0;
    this.buffer = new Float32Array(this.chunkFrames * 2);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (output) for (const channel of output) channel.fill(0);
    if (this.stopping) return false;
    const left = input?.[0];
    if (!left) return true;
    const right = input[1] || left;
    for (let frame = 0; frame < left.length; frame += 1) {
      const offset = this.frameIndex * 2;
      this.buffer[offset] = left[frame];
      this.buffer[offset + 1] = right[frame];
      this.frameIndex += 1;
      if (this.frameIndex === this.chunkFrames) this.flush();
    }
    return true;
  }
}

registerProcessor("phaseshift-recording-processor", PhaseShiftRecordingProcessor);
