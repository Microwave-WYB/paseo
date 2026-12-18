import { expect, test } from "vitest";
import {
  INITIAL_PLAYOUT,
  PLAYOUT_FADE_SEC,
  PLAYOUT_JITTER_BUFFER_SEC,
  PLAYOUT_LOOKAHEAD_SEC,
  stepPlayout,
  type PlayoutEffect,
  type PlayoutState,
} from "./playout";

function schedule(state: PlayoutState, now: number, duration: number, streamed = true) {
  const step = stepPlayout(state, { kind: "schedule", now, duration, streamed });
  const [start] = step.effects as Extract<PlayoutEffect, { kind: "start" }>[];
  return { state: step.state, start };
}

test("buffers the first streamed chunk, then plays later chunks back to back", () => {
  const first = schedule(INITIAL_PLAYOUT, 10, 0.64);
  expect(first.start.at).toBeCloseTo(10 + PLAYOUT_JITTER_BUFFER_SEC);
  expect(first.start.endsAt).toBeCloseTo(10.74);
  expect(first.start.resolveAt).toBeCloseTo(10.74 - PLAYOUT_LOOKAHEAD_SEC);

  // The next chunk arrives when the first hands over; it starts exactly where the first ends.
  const second = schedule(first.state, first.start.resolveAt, 0.64);
  expect(second.start.at).toBe(first.start.endsAt);
  expect(second.state.nextStartTime).toBeCloseTo(11.38);
});

test("a chunk that arrives after the audio ran dry starts after a fresh buffer", () => {
  const first = schedule(INITIAL_PLAYOUT, 0, 0.2);
  const late = schedule(first.state, 1, 0.2);
  expect(late.start.at).toBeCloseTo(1 + PLAYOUT_JITTER_BUFFER_SEC);
});

test("a short streamed chunk hands over no earlier than now", () => {
  const { start } = schedule(INITIAL_PLAYOUT, 5, 0.02);
  expect(start.resolveAt).toBeGreaterThanOrEqual(5);
  expect(start.resolveAt).toBeLessThan(start.endsAt);
});

test("a whole file starts now and resolves only when it ends", () => {
  const { start } = schedule(INITIAL_PLAYOUT, 3, 1.5, false);
  expect(start).toEqual({ kind: "start", at: 3, endsAt: 4.5, resolveAt: 4.5 });
});

test("a whole file queued behind voice audio waits for it", () => {
  const voice = schedule(INITIAL_PLAYOUT, 0, 1);
  const cue = schedule(voice.state, 0.5, 0.3, false);
  expect(cue.start.at).toBe(voice.start.endsAt);
});

test("stop fades out and resets the timeline", () => {
  const playing = schedule(INITIAL_PLAYOUT, 0, 5);
  const stopped = stepPlayout(playing.state, { kind: "stop", now: 1 });
  expect(stopped.effects).toEqual([{ kind: "fade_out", from: 1, until: 1 + PLAYOUT_FADE_SEC }]);
  expect(stopped.state).toEqual(INITIAL_PLAYOUT);
  const next = schedule(stopped.state, 1.01, 0.5);
  expect(next.start.at).toBeCloseTo(1.01 + PLAYOUT_JITTER_BUFFER_SEC);
});
