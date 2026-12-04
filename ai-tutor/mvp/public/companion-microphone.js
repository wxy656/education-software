class CompanionMicrophone extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(320);
    this.length = 0;
    this.energy = 0;
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (!channel) return true;
    for (const sample of channel) {
      this.samples[this.length++] = Math.max(-1, Math.min(1, sample)) * 0x7fff;
      this.energy += sample * sample;
      if (this.length === this.samples.length) {
        const pcm = this.samples.buffer;
        this.port.postMessage({ pcm, level: Math.sqrt(this.energy / this.length) }, [pcm]);
        this.samples = new Int16Array(320);
        this.length = 0;
        this.energy = 0;
      }
    }
    return true;
  }
}

registerProcessor('companion-microphone', CompanionMicrophone);
