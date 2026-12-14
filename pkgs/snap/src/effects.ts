/**
 * Snap effect audio: the host-side player for `ui.effect` (UI_EFFECT).
 *
 * A snap describes a sound, the host renders it:
 *
 *   @effect({ "v": 1, "kind": "tone", "wave": "triangle",
 *             "from": 130, "to": 72, "dur": 0.2, "gain": 0.32 })
 *   @effect({ "v": 1, "kind": "speech", "text": "the juice must flow",
 *             "rate": 1.0, "pitch": 1.15 })
 *
 * The payload is a versioned discriminated value. Unknown versions,
 * unknown kinds, and malformed payloads resolve to silence, never a
 * trap: a snap written against a newer host stays playable on an older
 * one, it just loses the sounds the older host does not know. Unknown
 * fields inside a known kind are ignored for the same reason.
 *
 * Playback is non-authoritative. Effects are presentation only: never
 * checkpointed, never part of a state root, and a muted, backgrounded,
 * or autoplay-blocked client is fully conformant. Nothing a host does
 * or fails to do here can affect simulation or checkpoint validity.
 *
 * The host owns every cap, because the snap is untrusted input:
 * frequency, duration, per-voice gain, simultaneous voices, aggregate
 * active gain, and event rate are all bounded here, not by the snap.
 * Voices cancel on mute, on background, and on dispose (session end).
 */

export const SNAP_EFFECT_VERSION = 1;

export const SNAP_EFFECT_CAPS = {
  minFrequency: 20,
  maxFrequency: 8000,
  maxDuration: 1.0,
  maxVoiceGain: 0.4,
  maxVoices: 8,
  /** Sum of gains of simultaneously active voices. */
  maxAggregateGain: 0.8,
  /** Sustained effects per second, with a burst allowance. */
  maxEventsPerSecond: 30,
  eventBurst: 12,
  maxSpeechChars: 200,
  minSpeechRate: 0.5,
  maxSpeechRate: 2,
  minSpeechPitch: 0.5,
  maxSpeechPitch: 2,
} as const;

export type SnapToneWave = "sine" | "square" | "triangle" | "sawtooth";

export interface SnapToneEffect {
  v: 1;
  kind: "tone";
  wave: SnapToneWave;
  from: number;
  to: number;
  dur: number;
  gain: number;
}

export interface SnapSpeechEffect {
  v: 1;
  kind: "speech";
  text: string;
  rate: number;
  pitch: number;
  gain: number;
}

export type SnapEffect = SnapToneEffect | SnapSpeechEffect;

const WAVES: readonly string[] = ["sine", "square", "triangle", "sawtooth"];

function clamp(v: unknown, lo: number, hi: number, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v)
    ? Math.min(hi, Math.max(lo, v))
    : dflt;
}

/**
 * Validate and clamp an untrusted effect payload. Returns null for
 * anything this host should render as silence: non-objects (including
 * legacy string effect names, which are a host vocabulary this format
 * deliberately replaces), unknown versions, unknown kinds, and speech
 * with no text.
 */
export function normalizeSnapEffect(effect: unknown): SnapEffect | null {
  if (effect == null || typeof effect !== "object") return null;
  const e = effect as Record<string, unknown>;
  if (e.v !== SNAP_EFFECT_VERSION) return null;
  const caps = SNAP_EFFECT_CAPS;
  if (e.kind === "tone") {
    const from = clamp(e.from, caps.minFrequency, caps.maxFrequency, 440);
    return {
      v: 1,
      kind: "tone",
      wave: WAVES.includes(e.wave as string)
        ? (e.wave as SnapToneWave)
        : "sine",
      from,
      to: clamp(e.to, caps.minFrequency, caps.maxFrequency, from),
      dur: clamp(e.dur, 0.01, caps.maxDuration, 0.15),
      gain: clamp(e.gain, 0, caps.maxVoiceGain, 0.1),
    };
  }
  if (e.kind === "speech") {
    const text =
      typeof e.text === "string" ? e.text.slice(0, caps.maxSpeechChars) : "";
    if (!text.trim()) return null;
    return {
      v: 1,
      kind: "speech",
      text,
      rate: clamp(e.rate, caps.minSpeechRate, caps.maxSpeechRate, 1),
      pitch: clamp(e.pitch, caps.minSpeechPitch, caps.maxSpeechPitch, 1),
      gain: clamp(e.gain, 0, 1, 1),
    };
  }
  return null;
}

interface ActiveVoice {
  gain: number;
  stop: () => void;
}

export interface SnapEffectPlayerOptions {
  /** Injectable for tests and non-browser hosts. Defaults to AudioContext. */
  createAudioContext?: () => AudioContext;
  /** Injectable clock in milliseconds, for rate limiting. */
  now?: () => number;
}

/**
 * The host surface. `SnapEffectPlayer` below is the reference WebAudio
 * implementation, not a requirement: a host may swap in a device synth
 * (AVAudioEngine, Oboe, a game engine's mixer) behind this interface.
 * What conformance binds is the payload and the caps, not the renderer.
 * Native hosts should still run untrusted payloads through
 * `normalizeSnapEffect` and enforce `SNAP_EFFECT_CAPS` equivalents:
 * rate, voices, aggregate gain, cancellation on mute/background/end.
 */
export interface SnapEffectPlayerLike {
  /** Accept the raw UI_EFFECT argument. True when accepted for playback. */
  play(effect: unknown): boolean;
  setMuted(muted: boolean): void;
  readonly isMuted: boolean;
  /** Cancel sounding voices and release resources at session end. */
  dispose(): void;
}

/**
 * One player per snap session. `play` accepts the raw UI_EFFECT
 * argument; everything untrusted is normalized and capped inside.
 * Call `dispose` at session end; `setMuted(true)` and backgrounding
 * the page cancel sounding voices immediately.
 */
export class SnapEffectPlayer implements SnapEffectPlayerLike {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private voices = new Set<ActiveVoice>();
  private muted = false;
  private disposed = false;
  private tokens: number = SNAP_EFFECT_CAPS.eventBurst;
  private lastRefill: number;
  private readonly createAudioContext: () => AudioContext;
  private readonly now: () => number;
  private readonly onVisibility = () => {
    if (typeof document !== "undefined" && document.hidden) this.cancelAll();
  };

  constructor(options: SnapEffectPlayerOptions = {}) {
    this.createAudioContext =
      options.createAudioContext ?? (() => new AudioContext());
    this.now = options.now ?? (() => Date.now());
    this.lastRefill = this.now();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    if (muted) this.cancelAll();
  }

  get isMuted() {
    return this.muted;
  }

  dispose() {
    this.disposed = true;
    this.cancelAll();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    if (this.ctx && this.ctx.state !== "closed") {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.master = null;
  }

  /** Returns true when the effect was accepted for playback. */
  play(effect: unknown): boolean {
    if (this.disposed || this.muted) return false;
    const normalized = normalizeSnapEffect(effect);
    if (!normalized) return false;
    if (!this.takeToken()) return false;
    try {
      if (normalized.kind === "tone") return this.playTone(normalized);
      return this.playSpeech(normalized);
    } catch {
      // No audio device, autoplay policy, no speech engine: silence.
      return false;
    }
  }

  private takeToken(): boolean {
    const caps = SNAP_EFFECT_CAPS;
    const t = this.now();
    const elapsed = Math.max(0, t - this.lastRefill) / 1000;
    this.tokens = Math.min(
      caps.eventBurst,
      this.tokens + elapsed * caps.maxEventsPerSecond,
    );
    this.lastRefill = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private ensureContext(): AudioContext {
    this.ctx ??= this.createAudioContext();
    if (!this.master) {
      // Master chain: gain into a limiter, so even a snap that maxes
      // every voice cannot exceed the aggregate ceiling at the output.
      const limiter = this.ctx.createDynamicsCompressor();
      limiter.threshold.value = -12;
      limiter.ratio.value = 12;
      limiter.connect(this.ctx.destination);
      this.master = this.ctx.createGain();
      this.master.gain.value = 1;
      this.master.connect(limiter);
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  private playTone(e: SnapToneEffect): boolean {
    const caps = SNAP_EFFECT_CAPS;
    if (this.voices.size >= caps.maxVoices) return false;
    const activeGain = [...this.voices].reduce((sum, v) => sum + v.gain, 0);
    const gain = Math.min(e.gain, caps.maxAggregateGain - activeGain);
    if (gain <= 0) return false;

    const ctx = this.ensureContext();
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gainNode = ctx.createGain();
    osc.connect(gainNode).connect(this.master!);
    osc.type = e.wave;
    osc.frequency.setValueAtTime(e.from, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(e.to, 1), t + e.dur);
    gainNode.gain.setValueAtTime(gain, t);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, t + e.dur);

    const voice: ActiveVoice = {
      gain,
      stop: () => {
        try {
          osc.stop();
        } catch {
          // Already stopped.
        }
      },
    };
    this.voices.add(voice);
    osc.onended = () => this.voices.delete(voice);
    osc.start(t);
    osc.stop(t + e.dur + 0.02);
    return true;
  }

  private playSpeech(e: SnapSpeechEffect): boolean {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return false;
    }
    const utter = new SpeechSynthesisUtterance(e.text);
    utter.rate = e.rate;
    utter.pitch = e.pitch;
    utter.volume = e.gain;
    window.speechSynthesis.speak(utter);
    return true;
  }

  private cancelAll() {
    for (const voice of this.voices) voice.stop();
    this.voices.clear();
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }
}
