/**
 * What the voice assistant knows about the agent: the opening briefing, the `read_context`
 * answers and the silent progress lines. Pure functions over a snapshot of the agent's
 * timeline; `session.ts` takes the snapshot.
 */
import type {
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallTimelineItem,
} from "../../agent/agent-sdk-types.js";
import { VOICE_MESSAGE_PREFIX, toSpeakableText } from "./muse-live-core.js";

export interface AgentContextSnapshot {
  title: string | null;
  cwd: string | null;
  running: boolean;
  /** Titles of permission requests waiting for the user. */
  pendingPermissions: string[];
  /** Timeline tail, oldest first. */
  rows: Array<{ timestamp: string; item: AgentTimelineItem }>;
  now: number;
}

export interface SpokenTurn {
  role: "user" | "assistant";
  text: string;
}

/** Per-exchange character budget, newest first; older exchanges get less. */
const RECENT_EXCHANGE_BUDGET = [600, 450, 350, 250, 180, 120];
const MAX_TASK_CHARS = 300;
const MAX_CONTEXT_ANSWER_CHARS = 600;
const MAX_SYNC_LINE_CHARS = 80;

// ---------------------------------------------------------------------------
// Timeline reading

interface Exchange {
  user: string | null;
  assistant: string | null;
}

/** User messages and the agent's replies, grouped into exchanges, oldest first. */
function readExchanges(rows: AgentContextSnapshot["rows"]): Exchange[] {
  const exchanges: Exchange[] = [];
  let current: Exchange | null = null;
  let replyParts: string[] = [];
  const closeReply = () => {
    if (current && replyParts.length > 0) current.assistant = replyParts.join("");
    replyParts = [];
  };
  for (const { item } of rows) {
    if (item.type === "user_message") {
      closeReply();
      current = { user: stripVoicePrefix(item.text), assistant: null };
      exchanges.push(current);
    } else if (item.type === "assistant_message") {
      if (!current) {
        current = { user: null, assistant: null };
        exchanges.push(current);
      }
      // A tool call between messages starts a new message; the last one is the answer.
      replyParts.push(item.text);
    } else if (item.type === "tool_call") {
      if (replyParts.length > 0) closeReply();
    }
  }
  closeReply();
  return exchanges;
}

function stripVoicePrefix(text: string): string {
  return text.startsWith(VOICE_MESSAGE_PREFIX) ? text.slice(VOICE_MESSAGE_PREFIX.length) : text;
}

/** Tool calls by their latest row, in the order they started. */
function readToolCalls(rows: AgentContextSnapshot["rows"]) {
  const calls = new Map<string, { item: ToolCallTimelineItem; startedAt: string }>();
  for (const { item, timestamp } of rows) {
    if (item.type !== "tool_call") continue;
    const previous = calls.get(item.callId);
    calls.set(item.callId, { item, startedAt: previous?.startedAt ?? timestamp });
  }
  return [...calls.values()];
}

export function describeToolCall(item: ToolCallTimelineItem): string {
  const detail = item.detail;
  switch (detail.type) {
    case "shell":
      return `运行命令 ${clip(detail.command.replace(/\s+/g, " "), 60)}`;
    case "read":
      return `读 ${baseName(detail.filePath)}`;
    case "edit":
    case "write":
      return `改 ${baseName(detail.filePath)}`;
    case "search":
      return `搜索 ${clip(detail.query, 40)}`;
    case "fetch":
      return "查网页";
    case "sub_agent":
      return `子任务 ${clip(detail.description ?? detail.subAgentType ?? "", 40)}`.trim();
    case "plan":
      return "写计划";
    default:
      return describeUnknownTool(item.name);
  }
}

/** Tool names are not speech; say what kind of step it is. */
function describeUnknownTool(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("background")) {
    if (/result|output|status|wait|poll|read/.test(lower)) return "查看后台任务的结果";
    if (/start|spawn|run|launch/.test(lower)) return "在后台启动任务";
    return "处理后台任务";
  }
  if (/bash|shell|exec|command|terminal/.test(lower)) return "运行一个命令";
  if (/read|view|cat|open/.test(lower)) return "看一个文件";
  if (/edit|write|patch|apply/.test(lower)) return "改一个文件";
  if (/search|grep|find|glob/.test(lower)) return "搜索代码";
  if (/web|fetch|browse|http/.test(lower)) return "查网页";
  return "处理一个步骤";
}

function baseName(filePath: string): string {
  return filePath.split(/[\\/]/).findLast(Boolean) ?? filePath;
}

function lastUserMessage(rows: AgentContextSnapshot["rows"]) {
  return rows.findLast((row) => row.item.type === "user_message") ?? null;
}

function secondsSince(timestamp: string, now: number): number | null {
  const at = Date.parse(timestamp);
  return Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 1000)) : null;
}

function describeState(snapshot: AgentContextSnapshot): string {
  if (snapshot.pendingPermissions.length > 0) {
    return `停下来等主人确认权限：${snapshot.pendingPermissions.map((title) => clip(title, 60)).join("；")}`;
  }
  if (!snapshot.running) return "空闲，没有在做事";
  const parts = ["正在做事"];
  const lastUser = lastUserMessage(snapshot.rows);
  const elapsed = lastUser ? secondsSince(lastUser.timestamp, snapshot.now) : null;
  if (elapsed !== null) parts.push(`这一轮已经 ${formatDuration(elapsed)}`);
  const running = readToolCalls(snapshot.rows).findLast((call) => call.item.status === "running");
  if (running) {
    const stepElapsed = secondsSince(running.startedAt, snapshot.now);
    parts.push(
      `当前一步：${describeToolCall(running.item)}${stepElapsed === null ? "" : `（已 ${formatDuration(stepElapsed)}）`}`,
    );
  }
  return parts.join("，");
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`;
}

// ---------------------------------------------------------------------------
// Opening briefing

/** Background for `session.instructions`: a snapshot at call start, not to be read out. */
export function formatBriefingBackground(snapshot: AgentContextSnapshot): string {
  const lines = [
    "## 背景（通话开始时的情况，供你参考；开场不要主动复述，主人问起再说）",
    `- 项目：${snapshot.title?.trim() || "（无标题）"}${snapshot.cwd ? `，工作目录 ${snapshot.cwd}` : ""}`,
    `- 状态：${describeState(snapshot)}`,
  ];
  const task = lastUserMessage(snapshot.rows);
  if (task?.item.type === "user_message") {
    lines.push(
      `- 主人最后交代的任务：${clip(toSpeakableText(stripVoicePrefix(task.item.text)), MAX_TASK_CHARS)}`,
    );
  }
  return lines.join("\n");
}

/**
 * The latest exchanges as `preseeded_history`, oldest first. Muse answers about these turns
 * but never acts on them, so an old request is not redone.
 */
export function buildPreseededHistory(snapshot: AgentContextSnapshot): SpokenTurn[] {
  const exchanges = readExchanges(snapshot.rows).slice(-RECENT_EXCHANGE_BUDGET.length);
  const turns: SpokenTurn[] = [];
  exchanges.forEach((exchange, index) => {
    const budget = RECENT_EXCHANGE_BUDGET[exchanges.length - 1 - index];
    const userBudget = Math.round(budget / 3);
    if (exchange.user) {
      turns.push({ role: "user", text: clip(toSpeakableText(exchange.user), userBudget) });
    }
    if (exchange.assistant) {
      turns.push({
        role: "assistant",
        text: clip(toSpeakableText(exchange.assistant), budget - userBudget),
      });
    }
  });
  return turns.filter((turn) => turn.text.length > 0);
}

// ---------------------------------------------------------------------------
// read_context

export type ContextDetail = "status" | "recent";

export function formatContextAnswer(snapshot: AgentContextSnapshot, detail: ContextDetail): string {
  return clip(
    detail === "status" ? formatStatus(snapshot) : formatRecent(snapshot),
    MAX_CONTEXT_ANSWER_CHARS,
  );
}

function formatStatus(snapshot: AgentContextSnapshot): string {
  const lines = [`状态：${describeState(snapshot)}。`];
  const task = lastUserMessage(snapshot.rows);
  if (task?.item.type === "user_message") {
    lines.push(`在做的任务：${clip(toSpeakableText(stripVoicePrefix(task.item.text)), 160)}`);
  }
  const taskIndex = task ? snapshot.rows.indexOf(task) : -1;
  const steps = readToolCalls(snapshot.rows.slice(taskIndex + 1))
    .filter((call) => call.item.status !== "running")
    .slice(-4)
    .map(
      (call) => `${describeToolCall(call.item)}${call.item.status === "failed" ? "（失败）" : ""}`,
    );
  if (steps.length > 0) lines.push(`这一轮做过的步骤：${steps.join("；")}`);
  const exchanges = readExchanges(snapshot.rows);
  const reply = exchanges.at(-1)?.assistant;
  if (reply) {
    lines.push(
      `${snapshot.running ? "目前说到" : "最后的结果"}：${clip(toSpeakableText(reply), 240)}`,
    );
  }
  return lines.join("\n");
}

function formatRecent(snapshot: AgentContextSnapshot): string {
  const exchanges = readExchanges(snapshot.rows).slice(-3);
  if (exchanges.length === 0) return "还没有任何对话。";
  const lines = exchanges.map((exchange, index) => {
    const newest = index === exchanges.length - 1;
    const asked = exchange.user ? `主人：${clip(toSpeakableText(exchange.user), 80)}` : "";
    const answered = exchange.assistant
      ? `我：${clip(toSpeakableText(exchange.assistant), newest ? 220 : 100)}`
      : "";
    return [asked, answered].filter(Boolean).join(" → ");
  });
  return [`状态：${describeState(snapshot)}。`, "最近的对话（旧到新）：", ...lines].join("\n");
}

// ---------------------------------------------------------------------------
// Silent sync

/** One progress line for the voice model, or null for events it does not need. */
export function describeAgentActivity(event: AgentStreamEvent): string | null {
  switch (event.type) {
    case "turn_started":
      return "开始处理一条新消息";
    case "turn_failed":
      return `这一轮出错了：${clip(event.error, 60)}`;
    case "turn_canceled":
      return "这一轮被取消了";
    case "permission_requested":
      return `停下来等主人确认权限：${clip(event.request.title ?? event.request.name, 60)}`;
    case "timeline": {
      const item = event.item;
      if (item.type !== "tool_call") return null;
      const step = describeToolCall(item);
      switch (item.status) {
        // "Finished starting a background task" must not sound like the task finished.
        case "running":
          return clip(`正在${step}`, MAX_SYNC_LINE_CHARS);
        case "completed":
          return clip(`${step}这一步做完了`, MAX_SYNC_LINE_CHARS);
        case "failed":
          return clip(`${step}失败`, MAX_SYNC_LINE_CHARS);
        case "canceled":
          return null;
      }
      return null;
    }
    default:
      return null;
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}
