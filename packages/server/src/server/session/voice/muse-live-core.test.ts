import { describe, expect, it } from "vitest";
import {
  buildMuseHandshake,
  decodeMuseServerEvent,
  initialMuseCallState,
  INITIAL_RESAMPLER,
  resamplePcm16,
  stepMuseCall,
  toSpeakableText,
  type MuseCallEffect,
  type MuseCallEvent,
  type MuseCallState,
  type MuseServerEvent,
} from "./muse-live-core.js";

function server(event: MuseServerEvent, now = 0): MuseCallEvent {
  return { kind: "server", event, now };
}

function run(events: MuseCallEvent[], state = initialMuseCallState("call")) {
  const effects: MuseCallEffect[] = [];
  for (const event of events) {
    const step = stepMuseCall(state, event);
    state = step.state;
    effects.push(...step.effects);
  }
  return { state, effects };
}

function sent(effects: MuseCallEffect[]) {
  return effects.flatMap((effect) => (effect.kind === "send" ? [effect.message] : []));
}

function audio(effects: MuseCallEffect[]) {
  return effects.flatMap((effect) => (effect.kind === "emit_audio" ? [effect] : []));
}

function pcm(samples: number[]): Buffer {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => buffer.writeInt16LE(value, index * 2));
  return buffer;
}

const toolCall = (callId: string, text: string): MuseServerEvent => ({
  type: "tool_call",
  callId,
  name: "send_to_agent",
  arguments: JSON.stringify({ text }),
});

describe("buildMuseHandshake", () => {
  it("declares one delegated tool, the Chinese voice and the agent briefing", () => {
    const handshake = buildMuseHandshake({
      apiKey: "key",
      voice: "summit",
      delegationModel: "muse-ember-1.1",
      endpointingDelayMs: 600,
      briefing: {
        agentTitle: "Fix login",
        agentState: "idle",
        lastUserMessage: "Fix the login bug",
        lastAgentMessage: "Done. See ```ts\ncode\n```",
      },
    }) as {
      authorization: { access_token: string };
      session: {
        audio: { output: { voice: string } };
        delegation: { type: string; responses: { tools: Array<{ name: string }> } };
        preseeded_history: Array<{ role: string; text: string }>;
      };
    };
    expect(handshake.authorization.access_token).toBe("key");
    expect(handshake.session.audio.output.voice).toBe("summit");
    expect(handshake.session.delegation.type).toBe("RESPONSES");
    expect(handshake.session.delegation.responses.tools.map((tool) => tool.name)).toEqual([
      "send_to_agent",
    ]);
    const [history] = handshake.session.preseeded_history;
    expect(history.role).toBe("developer");
    expect(history.text).toContain("Fix login");
    expect(history.text).toContain("Fix the login bug");
    expect(history.text).not.toContain("code");
  });
});

describe("decodeMuseServerEvent", () => {
  it("reads the event from the envelope message", () => {
    expect(
      decodeMuseServerEvent(
        JSON.stringify({
          event_id: "e1",
          type: "delegation.tool_call",
          message: {
            type: "delegation.tool_call",
            delegation_id: "dlg_1",
            call_id: "call_1",
            name: "send_to_agent",
            arguments: '{"text":"list files"}',
          },
        }),
      ),
    ).toEqual({
      type: "tool_call",
      callId: "call_1",
      name: "send_to_agent",
      arguments: '{"text":"list files"}',
    });
    const delta = decodeMuseServerEvent(
      JSON.stringify({
        type: "response.output_audio.delta",
        message: { type: "response.output_audio.delta", delta: pcm([1, 2]).toString("base64") },
      }),
    );
    expect(delta).toEqual({ type: "audio.delta", audio: pcm([1, 2]) });
    expect(decodeMuseServerEvent('{"type":"future.event","message":{}}')).toEqual({
      type: "ignored",
      rawType: "future.event",
    });
  });
});

describe("resamplePcm16", () => {
  it("turns 16 kHz into 24 kHz the same way whether the input is chunked or whole", () => {
    const samples = Array.from({ length: 1600 }, (_, index) =>
      Math.round(Math.sin(index / 7) * 10000),
    );
    const whole = resamplePcm16(INITIAL_RESAMPLER, pcm(samples), 16000, 24000).output;

    let state = INITIAL_RESAMPLER;
    const parts: Buffer[] = [];
    // Odd-sized chunks split samples across chunk edges.
    for (let offset = 0; offset < samples.length * 2; offset += 333) {
      const result = resamplePcm16(
        state,
        pcm(samples).subarray(offset, offset + 333),
        16000,
        24000,
      );
      state = result.state;
      parts.push(result.output);
    }
    expect(Buffer.concat(parts)).toEqual(whole);
    expect(whole.length / 2).toBeGreaterThanOrEqual(2397);
    expect(whole.length / 2).toBeLessThanOrEqual(2400);
  });

  it("interpolates between input samples", () => {
    const { output } = resamplePcm16(INITIAL_RESAMPLER, pcm([0, 300, 600, 900]), 16000, 24000);
    expect(Array.from({ length: output.length / 2 }, (_, i) => output.readInt16LE(i * 2))).toEqual([
      0, 200, 400, 600, 800,
    ]);
  });
});

describe("stepMuseCall delegation", () => {
  it("sends the tool request to the agent and continues the delegation step", () => {
    const { effects, state } = run([
      server(toolCall("call_1", "列一下当前目录的文件")),
      server({ type: "delegation.done", status: "completed", outputText: null }),
    ]);
    expect(effects).toContainEqual({
      kind: "run_agent",
      taskId: 1,
      text: "[voice] 列一下当前目录的文件",
    });
    expect(sent(effects).map((message) => message.type)).toEqual([
      "delegation.item.create",
      "delegation.response.create",
    ]);
    expect(sent(effects)[0]).toMatchObject({
      item: { type: "function_call_output", call_id: "call_1", output: { type: "text" } },
    });
    expect(state.answeredCalls).toBe(0);
  });

  it("does not continue a step that ended with the voice model's answer", () => {
    const { effects } = run([
      server(toolCall("call_1", "hi")),
      server({ type: "delegation.done", status: "completed", outputText: null }),
      server({ type: "delegation.done", status: "completed", outputText: "已经交给 agent 了" }),
    ]);
    expect(
      sent(effects).filter((message) => message.type === "delegation.response.create"),
    ).toHaveLength(1);
  });

  it("answers an unknown tool with an error and runs nothing", () => {
    const { effects } = run([
      server({ type: "tool_call", callId: "call_9", name: "rm_rf", arguments: "{}" }),
    ]);
    expect(effects.some((effect) => effect.kind === "run_agent")).toBe(false);
    expect(sent(effects)[0]).toMatchObject({
      type: "delegation.item.create",
      item: { call_id: "call_9" },
    });
  });

  it("injects the latest agent result as a developer instruction and asks Muse to speak", () => {
    const { effects } = run([
      server(toolCall("call_1", "first")),
      server(toolCall("call_2", "second")),
      {
        kind: "agent_finished",
        taskId: 1,
        result: { status: "finished", lastMessage: "stale" },
        now: 0,
      },
      {
        kind: "agent_finished",
        taskId: 2,
        result: { status: "finished", lastMessage: "Files:\n```\na.ts\nb.ts\n```\nTwo files." },
        now: 0,
      },
    ]);
    const messages = sent(effects).filter((message) => message.type !== "delegation.item.create");
    expect(messages.map((message) => message.type)).toEqual([
      "conversation.item.create",
      "response.create",
    ]);
    const text = JSON.stringify(messages[0]);
    expect(text).toContain('"role":"developer"');
    expect(text).toContain("Two files.");
    expect(text).not.toContain("stale");
    expect(text).not.toContain("a.ts");
  });
});

describe("stepMuseCall audio", () => {
  const delta = (bytes: number): MuseServerEvent => ({
    type: "audio.delta",
    audio: Buffer.alloc(bytes, 1),
  });

  it("coalesces reply audio and closes the group when the reply audio ends", () => {
    const { effects } = run([
      server({ type: "response.created" }),
      server(delta(1920)),
      server(delta(1920)),
      server(delta(1920)),
      server(delta(1920)),
      server({ type: "audio.done" }),
      server({ type: "response.done", status: "completed" }),
    ]);
    const chunks = audio(effects);
    expect(
      chunks.map(({ chunkIndex, isLast, audio: bytes }) => [chunkIndex, isLast, bytes.length]),
    ).toEqual([
      [0, false, 5760],
      [1, true, 1920],
    ]);
    expect(new Set(chunks.map((chunk) => chunk.groupId))).toEqual(new Set(["call-1"]));
  });

  it("drops the buffered tail of a reply that Muse cancels before reporting the barge-in", () => {
    // Order observed from Muse: audio.done and response.done(cancelled) arrive before speech_started.
    const { effects } = run([
      server({ type: "response.created" }),
      server(delta(4800)),
      server(delta(3000)),
      server({ type: "audio.done" }),
      server({ type: "response.done", status: "cancelled" }),
      server({ type: "speech_started" }),
    ]);
    expect(
      audio(effects).map(({ chunkIndex, isLast, audio: bytes }) => [
        chunkIndex,
        isLast,
        bytes.length,
      ]),
    ).toEqual([
      [0, false, 4800],
      [1, true, 960],
    ]);
    expect(audio(effects)[1].audio.every((byte) => byte === 0)).toBe(true);
    expect(effects).toContainEqual({
      kind: "log",
      level: "info",
      message: "Muse reply done",
      data: { status: "cancelled", reply: 1, droppedAudioBytes: 3000 },
    });
  });

  it("stops playback on barge-in and drops the rest of the interrupted reply", () => {
    let { state, effects } = run([server({ type: "response.created" }), server(delta(4800))]);
    expect(audio(effects)).toHaveLength(1);
    ({ state, effects } = run(
      [
        server({ type: "speech_started" }),
        server(delta(9600)),
        server({ type: "response.done", status: "cancelled" }),
      ],
      state,
    ));
    expect(effects[0]).toEqual({ kind: "speech_state", isSpeaking: true });
    expect(audio(effects)).toHaveLength(0);
    expect(effects).toContainEqual({
      kind: "log",
      level: "info",
      message: "Muse reply done",
      data: { status: "cancelled", reply: 1, droppedAudioBytes: 9600 },
    });

    ({ effects } = run([server({ type: "response.created" }), server(delta(4800))], state));
    expect(audio(effects)[0]).toMatchObject({ groupId: "call-2", chunkIndex: 0 });
  });

  it("logs the delay from the end of the user's turn to the first reply audio", () => {
    const { effects } = run([
      server({ type: "speech_stopped" }, 1000),
      server({ type: "response.created" }, 1200),
      server(delta(100), 1450),
      server(delta(100), 1500),
    ]);
    const latency = effects.filter(
      (effect): effect is Extract<MuseCallEffect, { kind: "log" }> =>
        effect.kind === "log" && effect.message === "Muse first reply audio",
    );
    expect(latency).toHaveLength(1);
    expect(latency[0].data).toMatchObject({ sinceUserTurnEndMs: 450 });
  });

  it("measures result latency on the first reply created after the result was injected", () => {
    const { effects } = run([
      server(toolCall("call_1", "ls")),
      server({ type: "response.created" }, 100),
      {
        kind: "agent_finished",
        taskId: 1,
        result: { status: "finished", lastMessage: "done" },
        now: 200,
      },
      server(delta(100), 250),
      server({ type: "response.done", status: "completed" }, 300),
      server({ type: "response.created" }, 400),
      server(delta(100), 900),
    ]);
    const latency = effects.flatMap((effect) =>
      effect.kind === "log" && effect.message === "Muse first reply audio" ? [effect.data] : [],
    );
    expect(latency).toEqual([{ reply: 2, sinceUserTurnEndMs: null, sinceResultInjectedMs: 700 }]);
  });

  it("resamples app input before appending it", () => {
    const state: MuseCallState = initialMuseCallState("call");
    const { effects } = run(
      [{ kind: "input_audio", pcm: pcm([0, 300, 600, 900]), sampleRate: 16000 }],
      state,
    );
    const [message] = sent(effects);
    expect(message.type).toBe("input_audio_buffer.append");
    expect(Buffer.from(message.audio as string, "base64").length).toBe(10);
  });
});

describe("stepMuseCall transcripts", () => {
  const transcripts = (effects: MuseCallEffect[]) =>
    effects.flatMap((effect) => (effect.kind === "transcript" ? [effect.entry] : []));

  it("records what the user said and what the reply said once it ends", () => {
    const { effects } = run([
      server({ type: "user_transcript", text: " 列一下文件 " }),
      server({ type: "user_transcript", text: "  " }),
      server({ type: "response.created" }),
      server({ type: "assistant_transcript", text: "好，我看一下。" }),
      server({ type: "response.done", status: "completed" }),
      server({ type: "response.created" }),
      server({ type: "assistant_transcript", text: "看完了，有两个" }),
      server({ type: "response.done", status: "cancelled" }),
      server({ type: "response.created" }),
      server({ type: "response.done", status: "completed" }),
    ]);
    expect(transcripts(effects)).toEqual([
      { speaker: "user", text: "列一下文件", interrupted: false },
      { speaker: "assistant", text: "好，我看一下。", interrupted: false },
      { speaker: "assistant", text: "看完了，有两个", interrupted: true },
    ]);
  });
});

describe("toSpeakableText", () => {
  it("drops code blocks and markdown syntax", () => {
    expect(toSpeakableText("## Result\n- **ok** `a.ts`\n```sh\nls\n```\n[docs](http://x)")).toBe(
      "Result · ok a.ts （代码略） docs",
    );
  });
});
