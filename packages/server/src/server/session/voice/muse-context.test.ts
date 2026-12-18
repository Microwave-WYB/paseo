import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "../../agent/agent-sdk-types.js";
import {
  buildPreseededHistory,
  describeAgentActivity,
  describeToolCall,
  formatBriefingBackground,
  formatContextAnswer,
  type AgentContextSnapshot,
} from "./muse-context.js";

const T0 = Date.parse("2026-12-18T10:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function shell(
  callId: string,
  command: string,
  status: "running" | "completed",
): AgentTimelineItem {
  return {
    type: "tool_call",
    callId,
    name: "bash",
    status,
    error: null,
    detail: { type: "shell", command },
  };
}

function snapshot(
  rows: Array<[number, AgentTimelineItem]>,
  overrides: Partial<AgentContextSnapshot> = {},
): AgentContextSnapshot {
  return {
    title: "Fix login",
    cwd: "/home/me/app",
    running: false,
    pendingPermissions: [],
    rows: rows.map(([seconds, item]) => ({ timestamp: at(seconds), item })),
    now: T0 + 100_000,
    ...overrides,
  };
}

const longTask: Array<[number, AgentTimelineItem]> = [
  [0, { type: "user_message", text: "看一下 README" }],
  [5, { type: "assistant_message", text: "README 说这是一个登录服务。" }],
  [40, { type: "user_message", text: "[voice] 在终端里执行 sleep 60，跑完告诉我" }],
  [42, { type: "assistant_message", text: "好的，我来执行。" }],
  [43, shell("c1", "sleep 60", "running")],
];

describe("formatBriefingBackground", () => {
  it("names the project, the running step with its age and the last task", () => {
    const text = formatBriefingBackground(snapshot(longTask, { running: true }));
    expect(text).toContain("项目：Fix login，工作目录 /home/me/app");
    expect(text).toContain("这一轮已经 1 分钟");
    expect(text).toContain("当前一步：运行命令 sleep 60（已 57 秒）");
    expect(text).toContain("主人最后交代的任务：在终端里执行 sleep 60，跑完告诉我");
    expect(text).not.toContain("[voice]");
    expect(text).toContain("开场不要主动复述");
  });

  it("puts a pending permission ahead of the running step", () => {
    const text = formatBriefingBackground(
      snapshot(longTask, { running: true, pendingPermissions: ["Run rm -rf build"] }),
    );
    expect(text).toContain("状态：停下来等主人确认权限：Run rm -rf build");
  });
});

describe("buildPreseededHistory", () => {
  it("replays the latest exchanges as user and assistant turns, older ones shorter", () => {
    const rows: Array<[number, AgentTimelineItem]> = [];
    for (let index = 0; index < 8; index++) {
      rows.push([index * 10, { type: "user_message", text: `问题 ${index} ${"问".repeat(400)}` }]);
      rows.push([
        index * 10 + 1,
        {
          type: "assistant_message",
          text: `回答 ${index} ${"答".repeat(800)}\n\`\`\`ts\ncode\n\`\`\``,
        },
      ]);
    }
    const turns = buildPreseededHistory(snapshot(rows));
    expect(turns).toHaveLength(12);
    expect(turns[0]).toMatchObject({ role: "user", text: expect.stringMatching(/^问题 2/) });
    expect(turns.at(-1)).toMatchObject({
      role: "assistant",
      text: expect.stringMatching(/^回答 7/),
    });
    expect(turns.at(-1)?.text.length).toBeGreaterThan(turns[1].text.length);
    const total = turns.reduce((sum, turn) => sum + turn.text.length, 0);
    expect(total).toBeLessThanOrEqual(2000);
    expect(turns.some((turn) => turn.text.includes("code"))).toBe(false);
  });

  it("uses the final message of a reply split by tool calls", () => {
    const turns = buildPreseededHistory(
      snapshot([
        [0, { type: "user_message", text: "列文件" }],
        [1, { type: "assistant_message", text: "我先看看。" }],
        [2, shell("c1", "ls", "completed")],
        [3, { type: "assistant_message", text: "有三个文件。" }],
      ]),
    );
    expect(turns).toEqual([
      { role: "user", text: "列文件" },
      { role: "assistant", text: "有三个文件。" },
    ]);
  });
});

describe("formatContextAnswer", () => {
  it("answers status with the running step and what was said so far", () => {
    const text = formatContextAnswer(snapshot(longTask, { running: true }), "status");
    expect(text).toContain("状态：正在做事");
    expect(text).toContain("当前一步：运行命令 sleep 60");
    expect(text).toContain("在做的任务：在终端里执行 sleep 60");
    expect(text).toContain("目前说到：好的，我来执行。");
    expect(text.length).toBeLessThanOrEqual(600);
  });

  it("answers status for an idle agent with the steps and the final result", () => {
    const text = formatContextAnswer(
      snapshot([
        ...longTask.slice(0, 4),
        [103, shell("c1", "sleep 60", "completed")],
        [104, { type: "assistant_message", text: "跑完了，退出码 0。" }],
      ]),
      "status",
    );
    expect(text).toContain("空闲");
    expect(text).toContain("这一轮做过的步骤：运行命令 sleep 60");
    expect(text).toContain("最后的结果：跑完了，退出码 0。");
  });

  it("answers recent with the last exchanges, oldest first", () => {
    const text = formatContextAnswer(snapshot(longTask.slice(0, 4)), "recent");
    expect(text.indexOf("看一下 README")).toBeLessThan(text.indexOf("sleep 60"));
    expect(text).toContain("我：README 说这是一个登录服务。");
  });
});

describe("describeToolCall", () => {
  it("never reads out an unknown tool's name", () => {
    const tool = (name: string): AgentTimelineItem => ({
      type: "tool_call",
      callId: name,
      name,
      status: "running",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    });
    expect(describeToolCall(tool("background_bash_start") as never)).toBe("在后台启动任务");
    expect(describeToolCall(tool("background-bash-result") as never)).toBe("查看后台任务的结果");
    expect(describeToolCall(tool("exec_command") as never)).toBe("运行一个命令");
    expect(describeToolCall(tool("mcp__linear__create_issue") as never)).toBe("处理一个步骤");
  });
});

describe("describeAgentActivity", () => {
  it("reports tool steps, turn boundaries and permission requests, and skips the rest", () => {
    expect(
      describeAgentActivity({
        type: "timeline",
        provider: "claude",
        item: shell("c1", "npm test", "running"),
      }),
    ).toBe("正在运行命令 npm test");
    // A finished turn is spoken, not synced.
    expect(describeAgentActivity({ type: "turn_completed", provider: "claude" })).toBeNull();
    expect(
      describeAgentActivity({
        type: "permission_requested",
        provider: "claude",
        request: { id: "p1", provider: "claude", name: "Bash", kind: "tool", title: "Run npm i" },
      }),
    ).toBe("停下来等主人确认权限：Run npm i");
    expect(
      describeAgentActivity({
        type: "timeline",
        provider: "claude",
        item: { type: "assistant_message", text: "hi" },
      }),
    ).toBeNull();
  });
});
