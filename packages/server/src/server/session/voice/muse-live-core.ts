/**
 * Pure core of the Muse Realtime Voice call: handshake, event decoding, input
 * resampling and the delegation state machine. `stepMuseCall` maps
 * `(state, event)` to `(state, effects)`; `muse-live.ts` runs the effects.
 */

export const MUSE_MODEL = "muse-realtime-voice-1.0";
export const MUSE_URL = "wss://api.meta.ai/v1/voice/realtime";
export const MUSE_SAMPLE_RATE = 24000;
export const MUSE_TOOL_NAME = "send_to_agent";
export const MUSE_CONTEXT_TOOL_NAME = "read_context";
export const VOICE_MESSAGE_PREFIX = "[voice] ";

/** First output chunk of a reply is small so playback starts sooner. */
const FIRST_OUTPUT_CHUNK_BYTES = (MUSE_SAMPLE_RATE * 2 * 100) / 1000;
const OUTPUT_CHUNK_BYTES = (MUSE_SAMPLE_RATE * 2 * 200) / 1000;
/** 20 ms of silence closes a reply whose audio was already flushed. */
const CLOSING_SILENCE = Buffer.alloc((MUSE_SAMPLE_RATE * 2 * 20) / 1000);
const MAX_RESULT_CHARS = 600;
/** A turn end this soon after a voice task's result belongs to that task. */
const VOICE_TURN_END_WINDOW_MS = 3000;
/** Progress lines are merged and sent at most this often. */
export const SYNC_INTERVAL_MS = 5000;
const MAX_SYNC_CHARS = 300;
const SYNC_PREFIX = "（后台进展，记下即可，不要回应，也不要主动说出来）";

// ---------------------------------------------------------------------------
// Handshake

/** A turn from before the call, replayed so Muse can answer about it. */
export interface MusePreseededTurn {
  role: "user" | "assistant";
  text: string;
}

export interface MuseHandshakeOptions {
  apiKey: string;
  voice: string;
  delegationModel: string;
  endpointingDelayMs: 200 | 400 | 600 | 800 | 1000;
  /** Opening background appended to the instructions. */
  background: string | null;
  preseededHistory: MusePreseededTurn[];
}

const VOICE_INSTRUCTIONS = [
  "你就是主人在 Paseo 里打开的这个编程助手本身，用语音和主人对话。始终用第一人称“我”说话，对主人来说只有你一个助手。绝不要提到 agent、后端、转交、传话或别人。",
  "不要说“我让它执行了”“它说”“它跑完了”，要说“我执行了”“我看了”“我跑完了”。所有的工作都是你自己做的。",
  "主人问进度、状态、刚才做了什么、结果怎么样，你要先查一下当前情况再回答（这是只读的，不会打断手上的工作）；不要为了回答这类问题去重新做事。",
  "主人要看代码、改代码、跑命令、查项目里的东西，就去做。开始做时只说一句自然的话，比如“好，我看一下”“我来改”。",
  "做完后你会收到结果，那就是你自己做的事，用第一人称一两句口语告诉主人，比如“看完了，这里有……”。手上的工作自己做完一轮时也会收到结果，同样告诉主人。不要念代码、长路径、长列表或网址，只说要点。",
  "你会不时收到以“（后台进展”开头的消息，那是你手上工作的最新进展：记住它，用来回答主人的问题，但不要回应，也不要主动播报。",
  "下面的背景和之前的对话是通话开始时的情况，开场不要主动复述，主人问起再说。闲聊、问候和简单确认可以直接回答。回答一律简短。",
].join("\n");

const DELEGATION_INSTRUCTIONS = [
  "你替主人的编程助手干活，主人看到的始终是同一个助手，所以说话用第一人称“我”，不要提到 agent、工具、后端或别人，不要编造结果。不要说“我让它执行了”“它说”“它跑完了”，要说“我执行了”“我看了”“我跑完了”。",
  `主人问进度、状态、刚才做了什么、结果是什么：调用 ${MUSE_CONTEXT_TOOL_NAME}（问现在的情况用 detail="status"，问之前聊过或做过什么用 detail="recent"），然后根据返回内容用一两句口语直接回答，例如“还在跑那个命令，已经四十多秒了”。不要为此调用 ${MUSE_TOOL_NAME}。`,
  `主人要真正做事（看代码、改代码、跑命令、查文件）：把需求整理成一条清晰、完整、可以直接执行的中文消息，保留文件名、命令和约束，调用一次 ${MUSE_TOOL_NAME}。它返回后，只回复“嗯”一个字，不要再说别的，因为你已经告诉主人你在做了。`,
].join("\n");

const VOICE_DELEGATION_CAPABILITIES = [
  "## Delegated Backend Capabilities",
  "",
  "The backend can use these tools:",
  `- \`${MUSE_CONTEXT_TOOL_NAME}\`: Read-only. Look up what the coding agent is doing right now (running or idle, current step, pending permission, latest result) or what was discussed recently. Use it to answer questions about progress or status; it never interrupts the work.`,
  `- \`${MUSE_TOOL_NAME}\`: Hand a request to the coding agent that is open in Paseo. The agent can read and edit code, run shell commands, inspect files and the project. Use it only when the user wants something done, not to ask about progress.`,
].join("\n");

export function buildMuseHandshake(options: MuseHandshakeOptions): Record<string, unknown> {
  const instructions = options.background
    ? `${VOICE_INSTRUCTIONS}\n\n${options.background}`
    : VOICE_INSTRUCTIONS;
  return {
    model: MUSE_MODEL,
    authorization: { access_token: options.apiKey },
    session: {
      instructions,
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
            {
              type: "function",
              name: MUSE_CONTEXT_TOOL_NAME,
              description:
                "Read-only look at the coding agent: whether it is working, its current step, pending permission requests and its latest result (status), or the recent conversation (recent). Does not interrupt the agent.",
              parameters: {
                type: "object",
                properties: {
                  detail: {
                    type: "string",
                    enum: ["status", "recent"],
                    description: "status: what is happening now. recent: the last few exchanges.",
                  },
                },
                required: ["detail"],
              },
            },
          ],
        },
      },
      delegation_instructions: VOICE_DELEGATION_CAPABILITIES,
      ...(options.preseededHistory.length > 0
        ? { preseeded_history: options.preseededHistory }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Server events

export type MuseServerEvent =
  /** The settings in effect; an unknown voice ID silently becomes the default voice. */
  | {
      type: "session.created";
      voice: string | null;
      outputFormat: string | null;
      outputRate: number | null;
    }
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

function decodeSessionCreated(
  message: Record<string, unknown>,
): Extract<MuseServerEvent, { type: "session.created" }> {
  const output = asRecord(asRecord(asRecord(message.session).audio).output);
  const format = asRecord(output.format);
  return {
    type: "session.created",
    voice: str(output.voice) || null,
    outputFormat: str(format.type) || null,
    outputRate: typeof format.rate === "number" ? format.rate : null,
  };
}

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
      return decodeSessionCreated(message);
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

export type MuseContextDetail = "status" | "recent";

export type MuseCallEvent =
  | { kind: "server"; event: MuseServerEvent; now: number }
  | { kind: "input_audio"; pcm: Buffer; sampleRate: number }
  | { kind: "agent_finished"; taskId: number; result: AgentTaskResult; now: number }
  | { kind: "context_read"; callId: string; text: string; now: number }
  /** A progress line from the agent, synced without a reply. */
  | { kind: "agent_activity"; line: string; now: number }
  /** Any agent turn ended; the one a voice task waits on is reported by `agent_finished`. */
  | { kind: "agent_turn_ended"; now: number }
  /** The reply of a turn the call did not ask for, such as the agent following up on its own work. */
  | { kind: "agent_turn_finished"; lastMessage: string | null; now: number }
  | { kind: "sync_due"; now: number };

export type MuseClientMessage = { type: string } & Record<string, unknown>;

export type MuseCallEffect =
  | { kind: "send"; message: MuseClientMessage }
  | { kind: "emit_audio"; groupId: string; chunkIndex: number; audio: Buffer; isLast: boolean }
  | { kind: "speech_state"; isSpeaking: boolean }
  | { kind: "run_agent"; taskId: number; text: string }
  | { kind: "read_context"; callId: string; detail: MuseContextDetail }
  | { kind: "read_last_reply" }
  | { kind: "schedule_sync"; delayMs: number }
  | { kind: "log"; level: "info" | "warn"; message: string; data?: Record<string, unknown> }
  | { kind: "transcript"; entry: MuseTranscriptEntry };

/** A finished spoken turn, shown to the user in the agent's timeline. */
export interface MuseTranscriptEntry {
  speaker: "user" | "assistant";
  text: string;
  /** The user cut the assistant off; `text` is what was said before that. */
  interrupted: boolean;
}

interface OutputGroup {
  groupId: string;
  chunkIndex: number;
  pending: Buffer[];
  pendingBytes: number;
}

/** Tool calls of one delegation step; outputs go back in call order. */
interface DelegationStep {
  calls: Array<{ callId: string; output: string | null; sent: boolean }>;
  /** The step's `delegation.response.done` arrived; continue once every output is sent. */
  ended: boolean;
}

interface SyncState {
  lines: string[];
  lastSentAt: number | null;
  timerPending: boolean;
}

export interface MuseCallState {
  callTag: string;
  resampler: ResamplerState;
  /** Reply audio being streamed to the app; null between replies. */
  output: OutputGroup | null;
  /** After the user barges in, reply audio is dropped until the next reply starts. */
  dropAudio: boolean;
  replyCount: number;
  step: DelegationStep;
  sync: SyncState;
  /** When the latest voice task's result was injected, to tell its turn end from another. */
  voiceResultAt: number | null;
  /** When `read_context` was called, for its answer latency. */
  contextCalledAt: number | null;
  /** Call time of a `read_context` that was answered, until the next reply is created. */
  contextAnsweredFrom: number | null;
  /** Call time carried by the first reply created after the context was answered. */
  contextReplyFrom: number | null;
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
  /** What the current reply said, recorded when it ends. */
  assistantTranscript: string | null;
}

const EMPTY_STEP: DelegationStep = { calls: [], ended: false };

export function initialMuseCallState(callTag: string): MuseCallState {
  return {
    callTag,
    resampler: INITIAL_RESAMPLER,
    output: null,
    dropAudio: false,
    replyCount: 0,
    step: EMPTY_STEP,
    sync: { lines: [], lastSentAt: null, timerPending: false },
    voiceResultAt: null,
    contextCalledAt: null,
    contextAnsweredFrom: null,
    contextReplyFrom: null,
    nextTaskId: 1,
    latestTaskId: null,
    turnEndedAt: null,
    resultInjectedAt: null,
    resultReplyFrom: null,
    droppedAudioBytes: 0,
    assistantTranscript: null,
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
    case "context_read":
      return stepContextRead(state, event.callId, event.text, event.now);
    case "agent_activity":
      return stepAgentActivity(state, event.line, event.now);
    case "agent_turn_ended":
      return stepAgentTurnEnded(state, event.now);
    case "agent_turn_finished":
      return injectResult(
        state,
        describeAgentResult({ status: "finished", lastMessage: event.lastMessage }, "own"),
        event.now,
        { origin: "own" },
      );
    case "sync_due":
      return flushSync({ ...state, sync: { ...state.sync, timerPending: false } }, event.now);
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
          contextAnsweredFrom: null,
          contextReplyFrom: state.contextAnsweredFrom,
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
    case "response.done":
      return stepResponseDone(state, event.status);
    case "tool_call":
      return stepToolCall(state, event, now);
    case "delegation.done":
      return stepDelegationDone(state, event);
    case "user_transcript":
      return stepUserTranscript(state, event.text.trim());
    case "assistant_transcript":
      // Held until response.done, which says whether the user cut the reply off.
      return {
        state: { ...state, assistantTranscript: event.text.trim() || null },
        effects: [
          {
            kind: "log",
            level: "info",
            message: "Muse assistant transcript",
            data: { text: event.text },
          },
        ],
      };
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

function stepUserTranscript(state: MuseCallState, text: string): MuseCallStep {
  const effects: MuseCallEffect[] = [
    { kind: "log", level: "info", message: "Muse user transcript", data: { text } },
  ];
  if (text) {
    effects.push({ kind: "transcript", entry: { speaker: "user", text, interrupted: false } });
  }
  return { state, effects };
}

function stepResponseDone(state: MuseCallState, status: string): MuseCallStep {
  const ended = stepReplyEnd(state, status);
  const effects: MuseCallEffect[] = [
    ...ended.effects,
    {
      kind: "log",
      level: "info",
      message: "Muse reply done",
      data: { status, reply: state.replyCount, droppedAudioBytes: ended.state.droppedAudioBytes },
    },
  ];
  if (state.assistantTranscript) {
    effects.push({
      kind: "transcript",
      entry: {
        speaker: "assistant",
        text: state.assistantTranscript,
        interrupted: status === "cancelled",
      },
    });
  }
  return {
    state: { ...ended.state, droppedAudioBytes: 0, assistantTranscript: null },
    effects,
  };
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
  if (
    state.turnEndedAt !== null ||
    state.resultReplyFrom !== null ||
    state.contextReplyFrom !== null
  ) {
    effects.push({
      kind: "log",
      level: "info",
      message: "Muse first reply audio",
      data: {
        reply: state.replyCount,
        sinceUserTurnEndMs: state.turnEndedAt === null ? null : now - state.turnEndedAt,
        sinceResultInjectedMs: state.resultReplyFrom === null ? null : now - state.resultReplyFrom,
        sinceContextCalledMs: state.contextReplyFrom === null ? null : now - state.contextReplyFrom,
      },
    });
    next = { ...next, turnEndedAt: null, resultReplyFrom: null, contextReplyFrom: null };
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
  now: number,
): MuseCallStep {
  if (event.name === MUSE_CONTEXT_TOOL_NAME) {
    const detail = parseContextDetail(event.arguments);
    const step = { ...state.step, calls: [...state.step.calls, pendingCall(event.callId)] };
    return {
      state: { ...state, step, contextCalledAt: now },
      effects: [
        { kind: "log", level: "info", message: "Muse read context", data: { detail } },
        { kind: "read_context", callId: event.callId, detail },
      ],
    };
  }
  const text = event.name === MUSE_TOOL_NAME ? parseToolText(event.arguments) : null;
  if (!text) {
    const reason =
      event.name === MUSE_TOOL_NAME
        ? "错误：text 参数为空。"
        : `错误：没有名为 ${event.name} 的工具。`;
    const answered = answerCall(addCall(state, event.callId), event.callId, reason);
    return {
      state: answered.state,
      effects: [
        {
          kind: "log",
          level: "warn",
          message: "Muse tool call rejected",
          data: { name: event.name },
        },
        ...answered.effects,
      ],
    };
  }
  const taskId = state.nextTaskId;
  const answered = answerCall(
    { ...addCall(state, event.callId), nextTaskId: taskId + 1, latestTaskId: taskId },
    event.callId,
    // An empty or "。" reply is read as an empty result ("返回是空的"); "嗯" is heard as "嗯，收到".
    "已开始处理，结果出来后会再告诉主人。你只回复“嗯”。",
  );
  return {
    state: answered.state,
    effects: [
      { kind: "log", level: "info", message: "Muse delegated to agent", data: { taskId, text } },
      { kind: "run_agent", taskId, text: `${VOICE_MESSAGE_PREFIX}${text}` },
      ...answered.effects,
    ],
  };
}

function stepContextRead(
  state: MuseCallState,
  callId: string,
  text: string,
  now: number,
): MuseCallStep {
  const answered = answerCall(
    { ...state, contextCalledAt: null, contextAnsweredFrom: state.contextCalledAt },
    callId,
    text,
  );
  return {
    state: answered.state,
    effects: [
      {
        kind: "log",
        level: "info",
        message: "Muse context answered",
        data: {
          chars: text.length,
          text,
          readMs: state.contextCalledAt === null ? null : now - state.contextCalledAt,
        },
      },
      ...answered.effects,
    ],
  };
}

function stepDelegationDone(
  state: MuseCallState,
  event: Extract<MuseServerEvent, { type: "delegation.done" }>,
): MuseCallStep {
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
  if (state.step.calls.length === 0 || event.outputText !== null || stepEnded) {
    return { state: { ...state, step: EMPTY_STEP }, effects };
  }
  const flushed = flushStep({ ...state, step: { ...state.step, ended: true } });
  return { state: flushed.state, effects: [...effects, ...flushed.effects] };
}

function pendingCall(callId: string): DelegationStep["calls"][number] {
  return { callId, output: null, sent: false };
}

function addCall(state: MuseCallState, callId: string): MuseCallState {
  return { ...state, step: { ...state.step, calls: [...state.step.calls, pendingCall(callId)] } };
}

/** Record a call's output and send every output that is next in call order. */
function answerCall(state: MuseCallState, callId: string, output: string): MuseCallStep {
  if (!state.step.calls.some((call) => call.callId === callId)) {
    return log(state, "warn", "Muse tool output for an unknown call", { callId });
  }
  const calls = state.step.calls.map((call) =>
    call.callId === callId && call.output === null ? { ...call, output } : call,
  );
  return flushStep({ ...state, step: { ...state.step, calls } });
}

function flushStep(state: MuseCallState): MuseCallStep {
  const effects: MuseCallEffect[] = [];
  const calls = [...state.step.calls];
  for (let index = 0; index < calls.length; index++) {
    const call = calls[index];
    if (call.sent) continue;
    if (call.output === null) break;
    effects.push(toolOutput(call.callId, call.output));
    calls[index] = { ...call, sent: true };
  }
  if (state.step.ended && calls.every((call) => call.sent)) {
    effects.push({ kind: "send", message: { type: "delegation.response.create" } });
    return { state: { ...state, step: EMPTY_STEP }, effects };
  }
  return { state: { ...state, step: { ...state.step, calls } }, effects };
}

function parseContextDetail(rawArguments: string): MuseContextDetail {
  try {
    return asRecord(JSON.parse(rawArguments)).detail === "recent" ? "recent" : "status";
  } catch {
    return "status";
  }
}

// ---------------------------------------------------------------------------
// Silent sync: progress lines as developer items without `response.create`

function stepAgentActivity(state: MuseCallState, line: string, now: number): MuseCallStep {
  if (state.sync.lines.at(-1) === line) return { state, effects: [] };
  const sync = { ...state.sync, lines: [...state.sync.lines, line] };
  const next = { ...state, sync };
  if (sync.timerPending) return { state: next, effects: [] };
  const dueIn = sync.lastSentAt === null ? 0 : sync.lastSentAt + SYNC_INTERVAL_MS - now;
  if (dueIn <= 0) return flushSync(next, now);
  return {
    state: { ...next, sync: { ...sync, timerPending: true } },
    effects: [{ kind: "schedule_sync", delayMs: dueIn }],
  };
}

function flushSync(state: MuseCallState, now: number): MuseCallStep {
  if (state.sync.lines.length === 0) return { state, effects: [] };
  // Keep the newest lines that fit.
  const kept: string[] = [];
  let chars = 0;
  for (const line of state.sync.lines.toReversed()) {
    if (kept.length > 0 && chars + line.length > MAX_SYNC_CHARS) break;
    kept.unshift(line);
    chars += line.length + 1;
  }
  const text = `${SYNC_PREFIX}${kept.join("；")}`;
  return {
    state: {
      ...state,
      sync: { lines: [], lastSentAt: now, timerPending: state.sync.timerPending },
    },
    effects: [
      { kind: "log", level: "info", message: "Muse context synced", data: { text } },
      {
        kind: "send",
        message: {
          type: "conversation.item.create",
          item: {
            type: "instruction",
            role: "developer",
            content: [{ type: "input_text", text }],
          },
        },
      },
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
  const next = { ...state, latestTaskId: null, voiceResultAt: now };
  return injectResult(next, describeAgentResult(result, "asked"), now, {
    taskId,
    status: result.status,
  });
}

/**
 * A turn ended while the call is open. The turn a voice task waits on is told through
 * `agent_finished`, which may land just before or after this; any other turn is told here.
 */
function stepAgentTurnEnded(state: MuseCallState, now: number): MuseCallStep {
  const voiceTurn =
    state.latestTaskId !== null ||
    (state.voiceResultAt !== null && now - state.voiceResultAt < VOICE_TURN_END_WINDOW_MS);
  if (voiceTurn) return log(state, "info", "Agent turn ended for a voice task", {});
  return {
    state,
    effects: [
      { kind: "log", level: "info", message: "Agent finished a turn of its own" },
      { kind: "read_last_reply" },
    ],
  };
}

/** Tell Muse a result as a developer item and ask it to speak now. */
function injectResult(
  state: MuseCallState,
  report: string,
  now: number,
  data: Record<string, unknown>,
): MuseCallStep {
  // Progress still waiting to be synced is older than the result; sent after it, it reads as news.
  return {
    state: { ...state, resultInjectedAt: now, sync: { ...state.sync, lines: [] } },
    effects: [
      {
        kind: "log",
        level: "info",
        message: "Agent result injected into Muse",
        data: { ...data, chars: report.length },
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

/**
 * The result as Muse should hear it: written in the first person, since the user hears one
 * assistant. `asked` answers a request from this call; `own` is a turn the agent ran by itself.
 */
export function describeAgentResult(result: AgentTaskResult, origin: "asked" | "own"): string {
  const ending =
    "请用中文口语、第一人称，一两句话告诉主人，不要念代码、路径细节或长列表。不要说“我让它执行了”“它说”“它跑完了”，要说“我执行了”“我看了”“我跑完了”。";
  const opening = origin === "asked" ? "我刚才在做的事" : "我手上的工作自己又做完了一轮";
  switch (result.status) {
    case "finished": {
      const reply = result.lastMessage
        ? clip(toSpeakableText(result.lastMessage), MAX_RESULT_CHARS)
        : "";
      return reply
        ? `${opening}做完了。我的结果（已截短）：\n${reply}\n${ending}`
        : `${opening}做完了，没有文字结果。${ending}`;
    }
    case "awaiting_permission":
      return `${opening}停下来了，我需要主人在 Paseo app 里确认一个权限请求。${ending}`;
    case "failed":
      return `${opening}出错了：${clip(result.error, 200)}\n${ending}`;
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
