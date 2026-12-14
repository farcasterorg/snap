import { describe, it, expect } from "vitest";
import {
  normalizeSnapEffect,
  SnapEffectPlayer,
  SNAP_EFFECT_CAPS,
} from "../src/effects";

describe("normalizeSnapEffect", () => {
  it("accepts a versioned tone and clamps every parameter", () => {
    expect(
      normalizeSnapEffect({
        v: 1,
        kind: "tone",
        wave: "triangle",
        from: 99999,
        to: 1,
        dur: 60,
        gain: 5,
      }),
    ).toEqual({
      v: 1,
      kind: "tone",
      wave: "triangle",
      from: SNAP_EFFECT_CAPS.maxFrequency,
      to: SNAP_EFFECT_CAPS.minFrequency,
      dur: SNAP_EFFECT_CAPS.maxDuration,
      gain: SNAP_EFFECT_CAPS.maxVoiceGain,
    });
  });

  it("defaults a malformed wave and missing fields instead of trapping", () => {
    const e = normalizeSnapEffect({ v: 1, kind: "tone", wave: "kazoo" });
    expect(e).toMatchObject({ kind: "tone", wave: "sine", from: 440 });
  });

  it("ignores unknown fields inside a known kind", () => {
    const e = normalizeSnapEffect({
      v: 1,
      kind: "tone",
      from: 220,
      reverb: 0.9,
    });
    expect(e).toMatchObject({ kind: "tone", from: 220 });
    expect(e).not.toHaveProperty("reverb");
  });

  it("resolves unknown versions, kinds, and legacy names to silence", () => {
    expect(normalizeSnapEffect({ v: 2, kind: "tone" })).toBeNull();
    expect(normalizeSnapEffect({ kind: "tone" })).toBeNull();
    expect(normalizeSnapEffect({ v: 1, kind: "sample", url: "x" })).toBeNull();
    expect(normalizeSnapEffect("fire")).toBeNull();
    expect(normalizeSnapEffect(null)).toBeNull();
    expect(normalizeSnapEffect(42)).toBeNull();
  });

  it("caps speech text, rate, and pitch", () => {
    const e = normalizeSnapEffect({
      v: 1,
      kind: "speech",
      text: "x".repeat(500),
      rate: 9,
      pitch: 0.01,
    });
    expect(e).toMatchObject({
      kind: "speech",
      rate: SNAP_EFFECT_CAPS.maxSpeechRate,
      pitch: SNAP_EFFECT_CAPS.minSpeechPitch,
    });
    if (e?.kind === "speech") {
      expect(e.text.length).toBe(SNAP_EFFECT_CAPS.maxSpeechChars);
    }
    expect(normalizeSnapEffect({ v: 1, kind: "speech", text: " " })).toBeNull();
  });
});

function fakeContext() {
  const oscillators: Array<{
    type: string;
    onended: (() => void) | null;
    stopped: boolean;
    connect: () => unknown;
    frequency: {
      setValueAtTime: () => void;
      exponentialRampToValueAtTime: () => void;
    };
    start: () => void;
    stop: () => void;
  }> = [];
  const param = () => ({
    value: 0,
    setValueAtTime: () => {},
    exponentialRampToValueAtTime: () => {},
  });
  const node = () => ({
    connect: (dest: unknown) => dest,
    gain: param(),
    threshold: param(),
    ratio: param(),
  });
  const ctx = {
    currentTime: 0,
    state: "running",
    destination: {},
    resume: async () => {},
    close: async () => {},
    createOscillator: () => {
      const osc = {
        type: "sine",
        onended: null as (() => void) | null,
        stopped: false,
        connect: (dest: unknown) => dest,
        frequency: param(),
        start: () => {},
        stop: () => {
          osc.stopped = true;
        },
      };
      oscillators.push(osc);
      return osc;
    },
    createGain: node,
    createDynamicsCompressor: node,
  };
  return { ctx: ctx as unknown as AudioContext, oscillators };
}

const tone = (gain = 0.1) => ({
  v: 1,
  kind: "tone",
  wave: "sine",
  from: 440,
  to: 440,
  dur: 0.2,
  gain,
});

describe("SnapEffectPlayer", () => {
  it("plays a normalized tone", () => {
    const { ctx, oscillators } = fakeContext();
    const player = new SnapEffectPlayer({ createAudioContext: () => ctx });
    expect(player.play(tone())).toBe(true);
    expect(oscillators).toHaveLength(1);
    expect(player.play("fire")).toBe(false);
    expect(oscillators).toHaveLength(1);
  });

  it("bounds event rate with a burst allowance", () => {
    const { ctx, oscillators } = fakeContext();
    let t = 0;
    const player = new SnapEffectPlayer({
      createAudioContext: () => ctx,
      now: () => t,
    });
    const drain = () => oscillators.forEach((o) => o.onended?.());
    let accepted = 0;
    for (let i = 0; i < 100; i++) {
      if (player.play(tone(0.01))) accepted++;
      drain();
    }
    expect(accepted).toBe(SNAP_EFFECT_CAPS.eventBurst);
    t += 1000;
    accepted = 0;
    for (let i = 0; i < 100; i++) {
      if (player.play(tone(0.01))) accepted++;
      drain();
    }
    expect(accepted).toBe(SNAP_EFFECT_CAPS.eventBurst);
  });

  it("caps simultaneous voices and aggregate gain", () => {
    const { ctx, oscillators } = fakeContext();
    let t = 0;
    const player = new SnapEffectPlayer({
      createAudioContext: () => ctx,
      now: () => (t += 100),
    });
    // Two max-gain voices reach the aggregate ceiling; a third is silent
    // even though the voice count is nowhere near its cap.
    expect(player.play(tone(0.4))).toBe(true);
    expect(player.play(tone(0.4))).toBe(true);
    expect(player.play(tone(0.4))).toBe(false);
    expect(oscillators).toHaveLength(2);
  });

  it("mute and dispose cancel sounding voices", () => {
    const { ctx, oscillators } = fakeContext();
    const player = new SnapEffectPlayer({ createAudioContext: () => ctx });
    player.play(tone());
    player.setMuted(true);
    expect(oscillators[0]!.stopped).toBe(true);
    expect(player.play(tone())).toBe(false);
    player.setMuted(false);
    expect(player.play(tone())).toBe(true);
    player.dispose();
    expect(oscillators[1]!.stopped).toBe(true);
    expect(player.play(tone())).toBe(false);
  });
});
