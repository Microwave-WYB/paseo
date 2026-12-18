/**
 * Pure core of the Muse Realtime Voice call: handshake, event decoding, input
 * resampling and the delegation state machine. `stepMuseCall` maps
 * `(state, event)` to `(state, effects)`; `muse-live.ts` runs the effects.
 */

export const MUSE_MODEL = "muse-realtime-voice-1.0";
export const MUSE_URL = "wss://api.meta.ai/v1/voice/realtime";
export const MUSE_SAMPLE_RATE = 24000;
export const MUSE_TOOL_NAME = "send_to_agent";
export const VOICE_MESSAGE_PREFIX = "[voice] ";

/** First output chunk of a reply is small so playback starts sooner. */
const FIRST_OUTPUT_CHUNK_BYTES = (MUSE_SAMPLE_RATE * 2 * 100) / 1000;
const OUTPUT_CHUNK_BYTES = (MUSE_SAMPLE_RATE * 2 * 200) / 1000;
/** 20 ms of silence closes a reply whose audio was already flushed. */
const CLOSING_SILENCE = Buffer.alloc((MUSE_SAMPLE_RATE * 2 * 20) / 1000);
const MAX_RESULT_CHARS = 600;
const MAX_BRIEFING_MESSAGE_CHARS = 400;

// ---------------------------------------------------------------------------
// Handshake

export interface MuseBriefing {
  agentTitle: string | null;
  agentState: "working" | "idle" | "awaiting approval";
  lastUserMessage: string | null;
  lastAgentMessage: string | null;
}

export interface MuseHandshakeOptions {
  apiKey: string;
  voice: string;
  delegationModel: string;
  endpointingDelayMs: 200 | 400 | 600 | 800 | 1000;
  briefing: MuseBriefing | null;
}

const VOICE_INSTRUCTIONS = [
  "你是主人的中文语音助手。主人正在用 Paseo 指挥一个编程 agent，你是他和这个 agent 之间的传话人。",
  "你自己不能看文件、跑命令或改代码。凡是需要 agent 做的事（看代码、改代码、跑命令、查项目状态、回答关于项目的问题），都交给后端处理，并简短告诉主人你已经转交了。",
  "之后你会收到 agent 的结果，用一两句口语告诉主人。不要念代码、长路径、长列表或网址，只说要点。",
  "闲聊、问候和简单确认可以直接回答。回答一律简短。",
].join("\n");

const DELEGATION_INSTRUCTIONS = [
  "你是转交员。用户的请求要交给一个编程 agent 去做，你不能自己完成，也不要编造结果。",
  `把用户的需求整理成一条清晰、完整、可以直接执行的中文消息，保留用户提到的文件名、命令和约束，然后调用一次 ${MUSE_TOOL_NAME}。`,
  "工具返回后，只用一句很短的话说明已经转交，例如“已经交给 agent 了”。",
].join("\n");

const VOICE_DELEGATION_CAPABILITIES = [
  "## Delegated Backend Capabilities",
  "",
  "The backend can use these tools:",
  `- \`${MUSE_TOOL_NAME}\`: Hand the user's request to the coding agent that is open in Paseo. The agent can read and edit code, run shell commands, inspect files and the project, and answer questions about the project.`,
].join("\n");

export function buildMuseHandshake(options: MuseHandshakeOptions): Record<string, unknown> {
  const briefing = options.briefing ? formatBriefing(options.briefing) : null;
  return {
    model: MUSE_MODEL,
    authorization: { access_token: options.apiKey },
    session: {
      instructions: VOICE_INSTRUCTIONS,
      audio: {
        input: {
          format: { type: "audio/pcm", rate: MUSE_SAMPLE_RATE },
          turn_detection: {
            create_response: true,
            vad_settings: {
              type: "native_vad",
              endpointing_delay_ms: options.endpointingDelayMs,
            },
          },
        },
        output: {
          format: { type: "audio/pcm", rate: MUSE_SAMPLE_RATE },
          voice: options.voice,
        },
      },
      delegation: {
        type: "RESPONSES",
        responses: {
          model: options.delegationModel,
          instructions: DELEGATION_INSTRUCTIONS,
          reasoning: { effort: "low" },
          tools: [
            {
              type: "function",
              name: MUSE_TOOL_NAME,
              description:
                "Send one message to the coding agent that is open in Paseo. The agent works in the background; its result is reported to the user later.",
              parameters: {
                type: "object",
                properties: {
                  text: {
                    type: "string",
                    description:
                      "The user's request, rewritten as a clear, complete message for the agent.",
                  },
                },
                required: ["text"],
              },
            },
          ],
        },
      },
      delegation_instructions: VOICE_DELEGATION_CAPABILITIES,
      ...(briefing ? { preseeded_history: [{ role: "developer", text: briefing }] } : {}),
    },
  };
}

export function formatBriefing(briefing: MuseBriefing): string {
  const lines = [
    `当前打开的 agent：${briefing.agentTitle?.trim() || "（无标题）"}。状态：${formatAgentState(briefing.agentState)}。`,
  ];
  if (briefing.lastUserMessage) {
    lines.push(
      `主人最近发给 agent 的消息：${clip(briefing.lastUserMessage, MAX_BRIEFING_MESSAGE_CHARS)}`,
    );
  }
  if (briefing.lastAgentMessage) {
    lines.push(
      `agent 最近的回复：${clip(toSpeakableText(briefing.lastAgentMessage), MAX_BRIEFING_MESSAGE_CHARS)}`,
    );
  }
  return lines.join("\n");
}

function formatAgentState(state: MuseBriefing["agentState"]): string {
  switch (state) {
    case "working":
      return "正在工作";
    case "idle":
      return "空闲";
    case "awaiting approval":
      return "等待权限确认";
  }
}

// ---------------------------------------------------------------------------
// Server events

export type MuseServerEvent =
  | { type: "session.created" }
  | { type: "error"; errorType: string; message: string; param: string | null }
  | { type: "speech_started" }
  | { type: "speech_stopped" }
  | { type: "user_transcript"; text: string }
  | { type: "response.created" }
  | { type: "audio.delta"; audio: Buffer }
  | { type: "audio.done" }
  | { type: "assistant_transcript"; text: string }
  | { type: "response.done"; status: string }
  | { type: "tool_call"; callId: string; name: string; arguments: string }
  | { type: "delegation.done"; status: string; outputText: string | null }
  | { type: "ignored"; rawType: string };

export function decodeMuseServerEvent(raw: string): MuseServerEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { type: "ignored", rawType: "invalid_json" };
  }
  const envelope = asRecord(parsed);
  const rawType = str(envelope.type);
  const message = asRecord(envelope.message);
  switch (rawType) {
    case "session.created":
      return { type: "session.created" };
    case "error": {
      const error = asRecord(message.error);
      return {
        type: "error",
        errorType: str(error.type) || "error",
        message: str(error.message),
        param: str(error.param) || null,
      };
    }
    case "input_audio_buffer.speech_started":
      return { type: "speech_started" };
    case "input_audio_buffer.speech_stopped":
      return { type: "speech_stopped" };
    case "conversation.item.input_audio_transcription.completed":
      return { type: "user_transcript", text: str(message.transcript) };
    case "response.created":
      return { type: "response.created" };
    case "response.output_audio.delta":
      return { type: "audio.delta", audio: Buffer.from(str(message.delta), "base64") };
    case "response.output_audio.done":
      return { type: "audio.done" };
    case "response.output_audio_transcript.done":
      return { type: "assistant_transcript", text: str(message.transcript) };
    case "response.done":
      return {
        type: "response.done",
        status: str(message.status) || str(asRecord(message.response).status),
      };
    case "delegation.tool_call":
      return {
        type: "tool_call",
        callId: str(message.call_id),
        name: str(message.name),
        arguments: str(message.arguments),
      };
    case "delegation.response.done": {
      const outputText = str(message.output_text);
      return {
        type: "delegation.done",
        status: str(message.status),
        outputText: outputText || null,
      };
    }
    default:
      return { type: "ignored", rawType };
  }
}

// ---------------------------------------------------------------------------
// Input resampling (16-bit mono PCM, linear interpolation, streaming)

export interface ResamplerState {
  /** Last input sample of the previous chunk, used to interpolate across chunk edges. */
  last: number | null;
  /**
   * Position of the next output sample relative to the next chunk, in input samples times
   * the output rate. Integer arithmetic keeps chunked and whole input identical.
   */
  phase: number;
  /** A trailing odd byte from the previous chunk. */
  carry: number | null;
}

export const INITIAL_RESAMPLER: ResamplerState = { last: null, phase: 0, carry: null };

export function resamplePcm16(
  state: ResamplerState,
  chunk: Buffer,
  inputRate: number,
  outputRate: number,
): { state: ResamplerState; output: Buffer } {
  const bytes = state.carry === null ? chunk : Buffer.concat([Buffer.from([state.carry]), chunk]);
  const sampleCount = Math.floor(bytes.length / 2);
  const carry = bytes.length % 2 === 1 ? bytes[bytes.length - 1] : null;
  if (sampleCount === 0) return { state: { ...state, carry }, output: Buffer.alloc(0) };

  const sample = (index: number) => (index < 0 ? (state.last ?? 0) : bytes.readInt16LE(index * 2));
  const out: number[] = [];
  // The first chunk has no previous sample, so start at its first sample.
  let phase = state.last === null ? Math.max(0, state.phase) : state.phase;
  while (Math.floor(phase / outputRate) + 1 < sampleCount) {
    const base = Math.floor(phase / outputRate);
    const weight = phase - base * outputRate;
    out.push(
      Math.round((sample(base) * (outputRate - weight) + sample(base + 1) * weight) / outputRate),
    );
    phase += inputRate;
  }
  const output = Buffer.alloc(out.length * 2);
  out.forEach((value, index) => output.writeInt16LE(value, index * 2));
  return {
    state: { last: sample(sampleCount - 1), phase: phase - sampleCount * outputRate, carry },
    output,
  };
}

// ---------------------------------------------------------------------------
// Agent result → speakable text

/** Strip markdown so the voice model gets prose, not code. */
export function toSpeakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " （代码略） ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "· ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ---------------------------------------------------------------------------
// Call state machine

export type AgentTaskResult =
  | { status: "finished"; lastMessage: string | null }
  | { status: "awaiting_permission"; lastMessage: string | null }
  | { status: "failed"; error: string };

export type MuseCallEvent =
  | { kind: "server"; event: MuseServerEvent; now: number }
  | { kind: "input_audio"; pcm: Buffer; sampleRate: number }
  | { kind: "agent_finished"; taskId: number; result: AgentTaskResult; now: number };

export type MuseClientMessage = { type: string } & Record<string, unknown>;

export type MuseCallEffect =
  | { kind: "send"; message: MuseClientMessage }
  | { kind: "emit_audio"; groupId: string; chunkIndex: number; audio: Buffer; isLast: boolean }
  | { kind: "speech_state"; isSpeaking: boolean }
  | { kind: "run_agent"; taskId: number; text: string }
  | { kind: "log"; level: "info" | "warn"; message: string; data?: Record<string, unknown> };

interface OutputGroup {
  groupId: string;
  chunkIndex: number;
  pending: Buffer[];
  pendingBytes: number;
}

export interface MuseCallState {
  callTag: string;
  resampler: ResamplerState;
  /** Reply audio being streamed to the app; null between replies. */
  output: OutputGroup | null;
  /** After the user barges in, reply audio is dropped until the next reply starts. */
  dropAudio: boolean;
  replyCount: number;
  /** Tool calls answered in the current delegation step, awaiting `delegation.response.create`. */
  answeredCalls: number;
  nextTaskId: number;
  latestTaskId: number | null;
  /** When the user's last turn ended, for first-audio latency. */
  turnEndedAt: number | null;
  /** When an agent result was injected, for result-speech latency. */
  resultInjectedAt: number | null;
  /** Injection time carried by the first reply created after it. */
  resultReplyFrom: number | null;
  /** Reply audio dropped after a barge-in, reported when the reply ends. */
  droppedAudioBytes: number;
}

export function initialMuseCallState(callTag: string): MuseCallState {
  return {
    callTag,
    resampler: INITIAL_RESAMPLER,
    output: null,
    dropAudio: false,
    replyCount: 0,
    answeredCalls: 0,
    nextTaskId: 1,
    latestTaskId: null,
    turnEndedAt: null,
    resultInjectedAt: null,
    resultReplyFrom: null,
    droppedAudioBytes: 0,
  };
}

export interface MuseCallStep {
  state: MuseCallState;
  effects: MuseCallEffect[];
}

export function stepMuseCall(state: MuseCallState, event: MuseCallEvent): MuseCallStep {
  switch (event.kind) {
    case "input_audio":
      return stepInputAudio(state, event.pcm, event.sampleRate);
    case "agent_finished":
      return stepAgentFinished(state, event.taskId, event.result, event.now);
    case "server":
      return stepServerEvent(state, event.event, event.now);
  }
}

function stepInputAudio(state: MuseCallState, pcm: Buffer, sampleRate: number): MuseCallStep {
  const resampled = resamplePcm16(state.resampler, pcm, sampleRate, MUSE_SAMPLE_RATE);
  const effects: MuseCallEffect[] =
    resampled.output.length > 0
      ? [
          {
            kind: "send",
            message: {
              type: "input_audio_buffer.append",
              audio: resampled.output.toString("base64"),
            },
          },
        ]
      : [];
  return { state: { ...state, resampler: resampled.state }, effects };
}

function stepServerEvent(state: MuseCallState, event: MuseServerEvent, now: number): MuseCallStep {
  switch (event.type) {
    case "speech_started":
      // The server trims its own reply; the app must stop playing what it has.
      return {
        state: { ...state, output: null, dropAudio: true },
        effects: [
          { kind: "speech_state", isSpeaking: true },
          {
            kind: "log",
            level: "info",
            message: "Muse speech started",
            data: { interruptedGroup: state.output?.groupId ?? null },
          },
        ],
      };
    case "speech_stopped":
      return {
        state: { ...state, turnEndedAt: now },
        effects: [
          { kind: "speech_state", isSpeaking: false },
          { kind: "log", level: "info", message: "Muse speech stopped" },
        ],
      };
    case "response.created": {
      const replyCount = state.replyCount + 1;
      return {
        state: {
          ...state,
          dropAudio: false,
          replyCount,
          output: newOutputGroup(state.callTag, replyCount),
          resultInjectedAt: null,
          resultReplyFrom: state.resultInjectedAt,
        },
        effects: [],
      };
    }
    case "audio.delta":
      return stepAudioDelta(state, event.audio, now);
    case "audio.done":
      // Muse cancels a reply on barge-in before it reports speech_started, so the group is
      // closed on response.done, once its status says whether the tail should play.
      return { state, effects: [] };
    case "response.done": {
      const ended = stepReplyEnd(state, event.status);
      ended.effects.push({
        kind: "log",
        level: "info",
        message: "Muse reply done",
        data: {
          status: event.status,
          reply: state.replyCount,
          droppedAudioBytes: ended.state.droppedAudioBytes,
        },
      });
      return { state: { ...ended.state, droppedAudioBytes: 0 }, effects: ended.effects };
    }
    case "tool_call":
      return stepToolCall(state, event);
    case "delegation.done": {
      const effects: MuseCallEffect[] = [
        {
          kind: "log",
          level: "info",
          message: "Muse delegation step done",
          data: { status: event.status, outputText: event.outputText },
        },
      ];
      // A step that called tools ends without output_text; continue it once its calls are answered.
      const stepEnded = ["cancelled", "superseded", "failed"].includes(event.status);
      if (state.answeredCalls > 0 && event.outputText === null && !stepEnded) {
        effects.push({ kind: "send", message: { type: "delegation.response.create" } });
      }
      return { state: { ...state, answeredCalls: 0 }, effects };
    }
    case "user_transcript":
      return log(state, "info", "Muse user transcript", { text: event.text });
    case "assistant_transcript":
      return log(state, "info", "Muse assistant transcript", { text: event.text });
    case "error":
      return log(state, "warn", "Muse error event", {
        errorType: event.errorType,
        error: event.message,
        param: event.param,
      });
    case "session.created":
    case "ignored":
      return { state, effects: [] };
  }
}

/**
 * Close the reply's audio group. A completed reply plays its buffered tail; a cancelled one
 * drops it and closes the group with silence so the app's playback queue moves on.
 */
function stepReplyEnd(state: MuseCallState, status: string): MuseCallStep {
  const group = state.output;
  if (!group || state.dropAudio) return { state: { ...state, output: null }, effects: [] };
  if (status === "cancelled") {
    return {
      state: {
        ...state,
        output: null,
        droppedAudioBytes: state.droppedAudioBytes + group.pendingBytes,
      },
      effects: [closeOutputGroup({ ...group, pending: [], pendingBytes: 0 })],
    };
  }
  return { state: { ...state, output: null }, effects: [closeOutputGroup(group)] };
}

function stepAudioDelta(state: MuseCallState, audio: Buffer, now: number): MuseCallStep {
  if (state.dropAudio) {
    return {
      state: { ...state, droppedAudioBytes: state.droppedAudioBytes + audio.length },
      effects: [],
    };
  }
  if (audio.length === 0) return { state, effects: [] };
  const effects: MuseCallEffect[] = [];
  let next = state;
  if (state.turnEndedAt !== null || state.resultReplyFrom !== null) {
    effects.push({
      kind: "log",
      level: "info",
      message: "Muse first reply audio",
      data: {
        reply: state.replyCount,
        sinceUserTurnEndMs: state.turnEndedAt === null ? null : now - state.turnEndedAt,
        sinceResultInjectedMs: state.resultReplyFrom === null ? null : now - state.resultReplyFrom,
      },
    });
    next = { ...next, turnEndedAt: null, resultReplyFrom: null };
  }
  const replyCount = next.output ? next.replyCount : next.replyCount + 1;
  const group = next.output ?? newOutputGroup(next.callTag, replyCount);
  const pending = [...group.pending, audio];
  const pendingBytes = group.pendingBytes + audio.length;
  const threshold = group.chunkIndex === 0 ? FIRST_OUTPUT_CHUNK_BYTES : OUTPUT_CHUNK_BYTES;
  if (pendingBytes < threshold) {
    return { state: { ...next, replyCount, output: { ...group, pending, pendingBytes } }, effects };
  }
  effects.push({
    kind: "emit_audio",
    groupId: group.groupId,
    chunkIndex: group.chunkIndex,
    audio: Buffer.concat(pending),
    isLast: false,
  });
  return {
    state: {
      ...next,
      replyCount,
      output: { ...group, chunkIndex: group.chunkIndex + 1, pending: [], pendingBytes: 0 },
    },
    effects,
  };
}

function stepToolCall(
  state: MuseCallState,
  event: Extract<MuseServerEvent, { type: "tool_call" }>,
): MuseCallStep {
  const text = event.name === MUSE_TOOL_NAME ? parseToolText(event.arguments) : null;
  if (!text) {
    const reason =
      event.name === MUSE_TOOL_NAME
        ? "错误：text 参数为空。"
        : `错误：没有名为 ${event.name} 的工具。`;
    return {
      state: { ...state, answeredCalls: state.answeredCalls + 1 },
      effects: [
        {
          kind: "log",
          level: "warn",
          message: "Muse tool call rejected",
          data: { name: event.name },
        },
        toolOutput(event.callId, reason),
      ],
    };
  }
  const taskId = state.nextTaskId;
  return {
    state: {
      ...state,
      answeredCalls: state.answeredCalls + 1,
      nextTaskId: taskId + 1,
      latestTaskId: taskId,
    },
    effects: [
      { kind: "log", level: "info", message: "Muse delegated to agent", data: { taskId, text } },
      { kind: "run_agent", taskId, text: `${VOICE_MESSAGE_PREFIX}${text}` },
      toolOutput(event.callId, "已经发给 agent，它正在后台处理。结果出来后会再告诉用户。"),
    ],
  };
}

function stepAgentFinished(
  state: MuseCallState,
  taskId: number,
  result: AgentTaskResult,
  now: number,
): MuseCallStep {
  if (taskId !== state.latestTaskId) {
    return log(state, "info", "Ignoring result of superseded agent task", { taskId });
  }
  const report = describeAgentResult(result);
  return {
    state: { ...state, latestTaskId: null, resultInjectedAt: now },
    effects: [
      {
        kind: "log",
        level: "info",
        message: "Agent result injected into Muse",
        data: { taskId, status: result.status, chars: report.length },
      },
      {
        kind: "send",
        message: {
          type: "conversation.item.create",
          item: {
            type: "instruction",
            role: "developer",
            content: [{ type: "input_text", text: report }],
          },
        },
      },
      { kind: "send", message: { type: "response.create" } },
    ],
  };
}

export function describeAgentResult(result: AgentTaskResult): string {
  const ending = "请用中文口语，一两句话把结果告诉主人，不要念代码、路径细节或长列表。";
  switch (result.status) {
    case "finished": {
      const reply = result.lastMessage
        ? clip(toSpeakableText(result.lastMessage), MAX_RESULT_CHARS)
        : "";
      return reply
        ? `agent 完成了刚才转交的任务。它的回复（已截短）：\n${reply}\n${ending}`
        : `agent 完成了刚才转交的任务，但没有文字回复。${ending}`;
    }
    case "awaiting_permission":
      return `agent 停下来等待主人确认一个权限请求，需要主人在 Paseo app 里处理。${ending}`;
    case "failed":
      return `agent 处理刚才的任务时出错了：${clip(result.error, 200)}\n${ending}`;
  }
}

function parseToolText(rawArguments: string): string | null {
  try {
    const text = asRecord(JSON.parse(rawArguments)).text;
    return typeof text === "string" && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

function toolOutput(callId: string, value: string): MuseCallEffect {
  return {
    kind: "send",
    message: {
      type: "delegation.item.create",
      item: { type: "function_call_output", call_id: callId, output: { type: "text", value } },
    },
  };
}

function newOutputGroup(callTag: string, replyCount: number): OutputGroup {
  return { groupId: `${callTag}-${replyCount}`, chunkIndex: 0, pending: [], pendingBytes: 0 };
}

function closeOutputGroup(group: OutputGroup): MuseCallEffect {
  return {
    kind: "emit_audio",
    groupId: group.groupId,
    chunkIndex: group.chunkIndex,
    audio: group.pendingBytes > 0 ? Buffer.concat(group.pending) : CLOSING_SILENCE,
    isLast: true,
  };
}

function log(
  state: MuseCallState,
  level: "info" | "warn",
  message: string,
  data: Record<string, unknown>,
): MuseCallStep {
  return { state, effects: [{ kind: "log", level, message, data }] };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
