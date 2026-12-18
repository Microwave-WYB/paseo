import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import { WebSocket } from "ws";
import type pino from "pino";
import type { SessionOutboundMessage } from "../../messages.js";
import {
  MUSE_URL,
  buildMuseHandshake,
  decodeMuseServerEvent,
  initialMuseCallState,
  stepMuseCall,
  type AgentTaskResult,
  type MuseCallEffect,
  type MuseCallEvent,
  type MuseCallState,
  type MuseServerEvent,
  type MuseContextDetail,
  type MuseHandshakeOptions,
  type MusePreseededTurn,
  type MuseTranscriptEntry,
} from "./muse-live-core.js";

const INPUT_SAMPLE_RATE = 16000;
const HANDSHAKE_TIMEOUT_MS = 20_000;
/** Muse drops a session after ~2 min without input; fill gaps in app audio with silence. */
const KEEPALIVE_INTERVAL_MS = 500;
const KEEPALIVE_IDLE_MS = 1000;
const KEEPALIVE_SILENCE = Buffer.alloc((INPUT_SAMPLE_RATE * 2 * KEEPALIVE_INTERVAL_MS) / 1000);

export interface MuseLiveConfig {
  keyFile: string;
  voice: string;
  delegationModel: string;
  endpointingDelayMs: MuseHandshakeOptions["endpointingDelayMs"];
  url: string;
}

/** Demo switch: `PASEO_VOICE_MUSE=1` replaces voice mode's STT → agent → TTS loop with Muse. */
export function resolveMuseLiveConfig(env: NodeJS.ProcessEnv): MuseLiveConfig | null {
  if (env.PASEO_VOICE_MUSE !== "1") return null;
  const delay = Number(env.PASEO_VOICE_MUSE_ENDPOINTING_MS ?? 600);
  return {
    keyFile:
      env.PASEO_VOICE_MUSE_KEY_FILE ?? path.join(homedir(), ".config", "voice-bridge", "muse.key"),
    voice: env.PASEO_VOICE_MUSE_VOICE ?? "summit",
    delegationModel: env.PASEO_VOICE_MUSE_DELEGATION_MODEL ?? "muse-ember-1.1",
    endpointingDelayMs:
      ([200, 400, 600, 800, 1000] as const).find((value) => value === delay) ?? 600,
    url: env.PASEO_VOICE_MUSE_URL ?? MUSE_URL,
  };
}

export type MuseAgentSignal = { kind: "progress"; line: string } | { kind: "turn_ended" };

export interface MuseLiveCallOptions {
  config: MuseLiveConfig;
  logger: pino.Logger;
  background: string | null;
  preseededHistory: MusePreseededTurn[];
  emit: (message: SessionOutboundMessage) => void;
  runAgent: (text: string, signal: AbortSignal) => Promise<AgentTaskResult>;
  /** Read-only answer for `read_context`. */
  readContext: (detail: MuseContextDetail) => Promise<string>;
  /** The agent's latest reply, told when it finishes a turn the call did not ask for. */
  readLastReply: () => Promise<string | null>;
  /** Progress lines and turn ends from the agent while the call is open; returns the unsubscribe. */
  watchAgent: (listener: (signal: MuseAgentSignal) => void) => () => void;
  onTranscript: (entry: MuseTranscriptEntry) => void;
  onClosed: (reason: string) => void;
}

/** Thin runner around `stepMuseCall`: owns the socket, timers and agent tasks. */
export class MuseLiveCall {
  private state: MuseCallState;
  private readonly abort = new AbortController();
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private unwatchAgent: (() => void) | null = null;
  private lastInputAt = Date.now();
  private closed = false;

  private constructor(
    private readonly socket: WebSocket,
    private readonly options: MuseLiveCallOptions,
    readonly sessionTag: string,
  ) {
    this.state = initialMuseCallState(sessionTag);
  }

  static async start(options: MuseLiveCallOptions): Promise<MuseLiveCall> {
    const apiKey = (await readFile(options.config.keyFile, "utf8")).trim();
    if (!apiKey) throw new Error(`Muse API key file is empty: ${options.config.keyFile}`);
    const sessionTag = uuidv4();
    const url = `${options.config.url}?session_id=${sessionTag}`;
    const socket = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 });
    const startedAt = Date.now();
    const created = await new Promise<Extract<MuseServerEvent, { type: "session.created" }>>(
      (resolve, reject) => {
        const timeout = setTimeout(() => {
          socket.terminate();
          reject(new Error("Muse handshake timed out"));
        }, HANDSHAKE_TIMEOUT_MS);
        const fail = (error: Error) => {
          clearTimeout(timeout);
          socket.removeAllListeners();
          reject(error);
        };
        socket.once("open", () => {
          socket.send(
            JSON.stringify(
              buildMuseHandshake({
                apiKey,
                voice: options.config.voice,
                delegationModel: options.config.delegationModel,
                endpointingDelayMs: options.config.endpointingDelayMs,
                background: options.background,
                preseededHistory: options.preseededHistory,
              }),
            ),
          );
        });
        socket.once("message", (data) => {
          const event = decodeMuseServerEvent(data.toString());
          if (event.type === "session.created") {
            clearTimeout(timeout);
            socket.removeAllListeners();
            resolve(event);
            return;
          }
          const detail =
            event.type === "error" ? `${event.errorType}: ${event.message}` : event.type;
          fail(new Error(`Muse handshake failed: ${detail}`));
        });
        socket.once("error", (error) => fail(error));
        socket.once("close", (code, reason) =>
          fail(new Error(`Muse closed during handshake (${code} ${reason.toString()})`)),
        );
      },
    );
    const settings = {
      sessionTag,
      requestedVoice: options.config.voice,
      voice: created.voice,
      outputFormat: created.outputFormat,
      outputRate: created.outputRate,
      elapsedMs: Date.now() - startedAt,
    };
    options.logger.info(settings, "Muse session created");
    if (created.voice !== options.config.voice) {
      options.logger.warn(settings, "Muse is not using the requested voice");
    }
    const call = new MuseLiveCall(socket, options, sessionTag);
    call.attach();
    return call;
  }

  appendInput(audioBase64: string, format: string): void {
    if (this.closed) return;
    this.lastInputAt = Date.now();
    this.dispatch({
      kind: "input_audio",
      pcm: Buffer.from(audioBase64, "base64"),
      sampleRate: parseSampleRate(format) ?? INPUT_SAMPLE_RATE,
    });
  }

  close(reason = "closed by client"): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    if (this.keepalive) clearInterval(this.keepalive);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.unwatchAgent?.();
    this.socket.removeAllListeners();
    this.socket.on("error", () => undefined);
    if (this.socket.readyState === WebSocket.OPEN) this.socket.close(1000, "done");
    else this.socket.terminate();
    this.options.logger.info({ sessionTag: this.sessionTag, reason }, "Muse session closed");
    this.options.onClosed(reason);
  }

  private attach(): void {
    this.socket.on("message", (data) => {
      this.dispatch({
        kind: "server",
        event: decodeMuseServerEvent(data.toString()),
        now: Date.now(),
      });
    });
    this.socket.on("close", (code, reason) =>
      this.close(`Muse closed (${code} ${reason.toString()})`),
    );
    this.socket.on("error", (error) => {
      this.options.logger.warn({ err: error }, "Muse socket error");
      this.close("socket error");
    });
    this.unwatchAgent = this.options.watchAgent((signal) =>
      this.dispatch(
        signal.kind === "progress"
          ? { kind: "agent_activity", line: signal.line, now: Date.now() }
          : { kind: "agent_turn_ended", now: Date.now() },
      ),
    );
    this.keepalive = setInterval(() => {
      if (Date.now() - this.lastInputAt < KEEPALIVE_IDLE_MS) return;
      this.dispatch({ kind: "input_audio", pcm: KEEPALIVE_SILENCE, sampleRate: INPUT_SAMPLE_RATE });
    }, KEEPALIVE_INTERVAL_MS);
  }

  private dispatch(event: MuseCallEvent): void {
    if (this.closed) return;
    const step = stepMuseCall(this.state, event);
    this.state = step.state;
    for (const effect of step.effects) this.run(effect);
  }

  private run(effect: MuseCallEffect): void {
    switch (effect.kind) {
      case "send":
        if (this.socket.readyState !== WebSocket.OPEN) return;
        this.socket.send(
          JSON.stringify({
            event_id: `evt_${uuidv4()}`,
            type: effect.message.type,
            message: effect.message,
          }),
        );
        return;
      case "emit_audio":
        this.options.emit({
          type: "audio_output",
          payload: {
            audio: effect.audio.toString("base64"),
            format: "pcm",
            id: uuidv4(),
            isVoiceMode: true,
            groupId: effect.groupId,
            chunkIndex: effect.chunkIndex,
            isLastChunk: effect.isLast,
          },
        });
        return;
      case "speech_state":
        this.options.emit({
          type: "voice_input_state",
          payload: { isSpeaking: effect.isSpeaking },
        });
        return;
      case "run_agent":
        void this.options.runAgent(effect.text, this.abort.signal).then(
          (result) => this.finishTask(effect.taskId, result),
          (error: unknown) =>
            this.finishTask(effect.taskId, {
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            }),
        );
        return;
      case "read_context":
        void this.options.readContext(effect.detail).then(
          (text) => this.answerContext(effect.callId, text),
          (error: unknown) =>
            this.answerContext(
              effect.callId,
              `读取失败：${error instanceof Error ? error.message : String(error)}`,
            ),
        );
        return;
      case "read_last_reply":
        void this.options.readLastReply().then(
          (lastMessage) =>
            this.dispatch({ kind: "agent_turn_finished", lastMessage, now: Date.now() }),
          (error: unknown) =>
            this.options.logger.warn({ err: error }, "Failed to read the agent's latest reply"),
        );
        return;
      case "schedule_sync":
        if (this.syncTimer) clearTimeout(this.syncTimer);
        this.syncTimer = setTimeout(() => {
          this.syncTimer = null;
          this.dispatch({ kind: "sync_due", now: Date.now() });
        }, effect.delayMs);
        return;
      case "transcript":
        this.options.onTranscript(effect.entry);
        return;
      case "log":
        this.options.logger[effect.level](
          { sessionTag: this.sessionTag, ...effect.data },
          effect.message,
        );
        return;
    }
  }

  private answerContext(callId: string, text: string): void {
    this.dispatch({ kind: "context_read", callId, text, now: Date.now() });
  }

  private finishTask(taskId: number, result: AgentTaskResult): void {
    this.dispatch({ kind: "agent_finished", taskId, result, now: Date.now() });
  }
}

function parseSampleRate(format: string): number | null {
  const match = /rate=(\d+)/i.exec(format);
  return match ? Number(match[1]) : null;
}
