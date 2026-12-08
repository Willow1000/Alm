import { ChildProcess, spawn } from "node:child_process"

export const SAMPLE_RATE = 16000
const FRAME_SAMPLES = 320 // 20 ms
const FRAME_BYTES = FRAME_SAMPLES * 2
const PRE_ROLL_FRAMES = 10 // 200 ms kept before speech starts
// How long a pause ends an utterance. Shorter answers sooner but splits a
// sentence at a mid-thought pause; the next part is then picked up as its own line.
const HANGOVER_FRAMES = 25 // 500 ms
const MIN_VOICED_FRAMES = 15 // shorter bursts are clicks, not speech
const MAX_FRAMES = 15 * 50 // cut very long utterances at 15 s
// A frame counts as speech when it stands clear of the room's own noise,
// which is measured continuously as a low percentile of recent frame levels.
// Speech always has gaps between words, so that percentile stays at the noise
// level even while someone is talking.
const MIN_THRESHOLD = 0.003
const NOISE_MARGIN = 4
// Anything this loud is taken as speech whatever the background, so talk over
// music or a talker who never pauses is still captured.
const ALWAYS_LOUD = 0.02
const NOISE_WINDOW_FRAMES = 200 // 4 s
const NOISE_PERCENTILE = 0.1
// An utterance must be mostly voice, not a keyboard click padded with silence.
const MIN_VOICED_RATIO = 0.2

const TARGET_PEAK = 0.7
const MAX_GAIN = 30

/** Brings a quiet utterance up to a healthy level so it transcribes reliably. */
export function normalise(pcm: Buffer): Buffer {
  let peak = 0
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = Math.abs(pcm.readInt16LE(i))
    if (v > peak) peak = v
  }
  const gain = Math.min(MAX_GAIN, (TARGET_PEAK * 32767) / Math.max(peak, 1))
  if (gain <= 1.05) return pcm
  const out = Buffer.alloc(pcm.length)
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain))), i)
  }
  return out
}

export function pcmToWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(SAMPLE_RATE * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/**
 * Splits a 16 kHz mono s16le stream into utterances using frame energy
 * against a slowly adapting noise floor.
 */
export class Segmenter {
  private carry: Buffer = Buffer.alloc(0)
  private preRoll: Buffer[] = []
  private frames: Buffer[] = []
  private voiced = 0
  private quiet = 0
  private active = false
  private noise = 0
  private recent: number[] = []

  constructor(
    private onSegment: (pcm: Buffer, durationMs: number) => void,
    private onSpeaking: (speaking: boolean) => void = () => {}
  ) {}

  push(chunk: Buffer): void {
    const data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk
    let offset = 0
    for (; offset + FRAME_BYTES <= data.length; offset += FRAME_BYTES) {
      this.frame(data.subarray(offset, offset + FRAME_BYTES))
    }
    this.carry = Buffer.from(data.subarray(offset))
  }

  flush(): void {
    if (this.active) this.end()
    this.carry = Buffer.alloc(0)
    this.preRoll = []
  }

  private frame(frame: Buffer): void {
    let sum = 0
    for (let i = 0; i < FRAME_BYTES; i += 2) {
      const s = frame.readInt16LE(i) / 32768
      sum += s * s
    }
    const rms = Math.sqrt(sum / FRAME_SAMPLES)
    this.recent.push(rms)
    if (this.recent.length > NOISE_WINDOW_FRAMES) this.recent.shift()
    if (this.recent.length % 25 === 0 || !this.noise) {
      const sorted = [...this.recent].sort((x, y) => x - y)
      this.noise = sorted[Math.floor(sorted.length * NOISE_PERCENTILE)]
    }
    const loud =
      rms > Math.min(ALWAYS_LOUD, Math.max(MIN_THRESHOLD, this.noise * NOISE_MARGIN))

    if (!this.active) {
      if (!loud) {
        this.preRoll.push(Buffer.from(frame))
        if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift()
        return
      }
      this.active = true
      this.frames = this.preRoll
      this.preRoll = []
      this.voiced = 0
      this.quiet = 0
      this.onSpeaking(true)
    }

    this.frames.push(Buffer.from(frame))
    if (loud) {
      this.voiced++
      this.quiet = 0
    } else {
      this.quiet++
    }
    if (this.quiet >= HANGOVER_FRAMES || this.frames.length >= MAX_FRAMES) this.end()
  }

  private end(): void {
    const frames = this.frames
    const voiced = this.voiced
    this.frames = []
    this.active = false
    this.onSpeaking(false)
    if (voiced >= MIN_VOICED_FRAMES && voiced / frames.length >= MIN_VOICED_RATIO) {
      this.onSegment(Buffer.concat(frames), frames.length * 20)
    }
  }
}

export type SourceId = "them" | "me"

export interface CaptureHandlers {
  onSegment: (source: SourceId, pcm: Buffer, startedAt: number) => void
  onSpeaking: (source: SourceId, speaking: boolean) => void
  onError: (source: SourceId, message: string) => void
}

/**
 * Records PulseAudio/PipeWire sources with `parec`: the output monitor carries
 * everyone else on the call, the input source carries the user.
 */
export class AudioCapture {
  private procs: ChildProcess[] = []
  private segmenters: Segmenter[] = []

  constructor(
    private sources: { id: SourceId; device: string }[],
    private handlers: CaptureHandlers
  ) {}

  start(): void {
    for (const { id, device } of this.sources) {
      const segmenter = new Segmenter(
        (pcm, durationMs) => this.handlers.onSegment(id, pcm, Date.now() - durationMs),
        (speaking) => this.handlers.onSpeaking(id, speaking)
      )
      const proc = spawn(
        "parec",
        [
          `--device=${device}`,
          "--format=s16le",
          `--rate=${SAMPLE_RATE}`,
          "--channels=1",
          "--raw",
          "--latency-msec=40",
          "--client-name=Cluely"
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      )
      let stderr = ""
      proc.stdout!.on("data", (chunk: Buffer) => segmenter.push(chunk))
      proc.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
      proc.on("error", (err: NodeJS.ErrnoException) =>
        this.handlers.onError(
          id,
          err.code === "ENOENT"
            ? "Audio capture needs `parec` (install pulseaudio-utils)."
            : err.message
        )
      )
      proc.on("exit", (code) => {
        if (code && this.procs.includes(proc)) {
          this.handlers.onError(id, stderr.trim() || `parec exited with code ${code}`)
        }
      })
      this.procs.push(proc)
      this.segmenters.push(segmenter)
    }
  }

  stop(): void {
    const procs = this.procs
    this.procs = []
    for (const proc of procs) proc.kill()
    for (const segmenter of this.segmenters) segmenter.flush()
    this.segmenters = []
  }
}
