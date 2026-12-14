/**
 * Emulator wiring for snap effect audio. The player itself lives in
 * @farcaster/snap/effects so every client renders the same capped,
 * versioned payload; this file only owns emulator policy: one player
 * for the page, M to mute. Backgrounding cancels voices inside the
 * player. Playback is non-authoritative: silence is always conformant.
 */
import { SnapEffectPlayer } from "@farcaster/snap/effects";

let player: SnapEffectPlayer | null = null;
let muteListenerAdded = false;

function ensurePlayer(): SnapEffectPlayer {
  player ??= new SnapEffectPlayer();
  if (!muteListenerAdded && typeof window !== "undefined") {
    muteListenerAdded = true;
    window.addEventListener("keydown", (e) => {
      if (e.key.toLowerCase() === "m" && player) {
        player.setMuted(!player.isMuted);
      }
    });
  }
  return player;
}

export function playSnapEffect(effect: unknown) {
  if (typeof window === "undefined") return;
  ensurePlayer().play(effect);
}

/** Cancel sounding voices, e.g. when a session ends. */
export function stopSnapEffects() {
  player?.dispose();
  player = null;
}
