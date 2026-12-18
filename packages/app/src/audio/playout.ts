/**
 * Playout timeline for the web audio engine. Streamed voice chunks are placed back to back on
 * the AudioContext clock instead of starting each one when the previous `ended` event fires;
 * that event arrives a few milliseconds late, and the hole it leaves is heard as a click at
 * every chunk boundary. Times are AudioContext seconds.
 */

/** Lead given to the first streamed chunk after silence, so later chunks arrive in time. */
export const PLAYOUT_JITTER_BUFFER_SEC = 0.1;
/** A streamed chunk's `play()` resolves this long before it ends, so the next one is queued. */
export const PLAYOUT_LOOKAHEAD_SEC = 0.1;
/** Stopping ramps the gain down over this long instead of cutting the waveform. */
export const PLAYOUT_FADE_SEC = 0.005;

export interface PlayoutState {
  /** Where the next chunk starts to continue the audio already scheduled. */
  nextStartTime: number;
}

export const INITIAL_PLAYOUT: PlayoutState = { nextStartTime: 0 };

export type PlayoutEvent =
  /** `streamed` is a voice PCM chunk; anything else is a whole file such as a cue. */
  | { kind: "schedule"; now: number; duration: number; streamed: boolean }
  | { kind: "stop"; now: number };

export type PlayoutEffect =
  | { kind: "start"; at: number; endsAt: number; resolveAt: number }
  | { kind: "fade_out"; from: number; until: number };

export interface PlayoutStep {
  state: PlayoutState;
  effects: PlayoutEffect[];
}

export function stepPlayout(state: PlayoutState, event: PlayoutEvent): PlayoutStep {
  switch (event.kind) {
    case "schedule": {
      const { now, duration, streamed } = event;
      // Earlier audio still playing: continue it without a gap. Otherwise this is the start of
      // a new stretch of audio (or the stream ran dry), so buffer a little before starting.
      let at = now;
      if (state.nextStartTime > now) at = state.nextStartTime;
      else if (streamed) at = now + PLAYOUT_JITTER_BUFFER_SEC;
      const endsAt = at + duration;
      const resolveAt = streamed ? Math.max(now, endsAt - PLAYOUT_LOOKAHEAD_SEC) : endsAt;
      return {
        state: { nextStartTime: endsAt },
        effects: [{ kind: "start", at, endsAt, resolveAt }],
      };
    }
    case "stop":
      return {
        state: INITIAL_PLAYOUT,
        effects: [{ kind: "fade_out", from: event.now, until: event.now + PLAYOUT_FADE_SEC }],
      };
  }
}
