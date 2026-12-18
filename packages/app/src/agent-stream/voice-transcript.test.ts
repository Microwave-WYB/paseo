import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import { continuesTurn } from "./turn-membership";
import { foldVoiceRequests } from "./voice-transcript";

let clock = 0;
function spoken(speaker: "user" | "assistant", message: string): StreamItem {
  clock += 1;
  return {
    kind: "notification",
    sourceType: "notification",
    id: `n${clock}`,
    timestamp: new Date(clock * 1000),
    level: "info",
    message,
    voiceTranscript: { speaker },
  };
}
function notice(message: string): StreamItem {
  clock += 1;
  return {
    kind: "notification",
    sourceType: "notification",
    id: `n${clock}`,
    timestamp: new Date(clock * 1000),
    level: "info",
    message,
  };
}
function user(text: string, turnId?: string): StreamItem {
  clock += 1;
  return { kind: "user_message", id: `u${clock}`, text, timestamp: new Date(clock * 1000), turnId };
}
function assistant(text: string, turnId?: string): StreamItem {
  clock += 1;
  return {
    kind: "assistant_message",
    id: `a${clock}`,
    text,
    timestamp: new Date(clock * 1000),
    turnId,
  };
}

const summary = (items: StreamItem[]) =>
  items.map((item) =>
    item.kind === "notification"
      ? `${item.voiceTranscript?.speaker}:${item.message}${item.voiceRequest ? ` → ${item.voiceRequest}` : ""}`
      : `${item.kind}:${"text" in item ? item.text : ""}`,
  );

describe("foldVoiceRequests", () => {
  it("folds the request under the words it came from, across a spoken reply", () => {
    const tail = [
      spoken("user", "帮我列一下文件"),
      spoken("assistant", "好，我看一下"),
      user("[voice] 请列一下当前目录有哪些文件"),
      assistant("有三个文件"),
    ];
    expect(summary(foldVoiceRequests(tail, []).tail)).toEqual([
      "user:帮我列一下文件 → 请列一下当前目录有哪些文件",
      "assistant:好，我看一下",
      "assistant_message:有三个文件",
    ]);
  });

  it("puts spoken rows in the run they belong to and leaves the rest unowned", () => {
    const folded = foldVoiceRequests(
      [
        spoken("user", "列文件"),
        spoken("assistant", "好"),
        user("[voice] 请列文件", "t1"),
        spoken("assistant", "我看一下"),
        assistant("有三个文件", "t1"),
        spoken("assistant", "看完了"),
        spoken("user", "进度怎么样"),
        spoken("assistant", "还在跑"),
        notice("bg-1 completed"),
        assistant("后台任务完成", "t2"),
      ],
      [],
    ).tail;
    expect(
      folded.map(
        (item) =>
          `${item.kind === "notification" ? item.message : item.kind}:${item.turnId ?? "-"}`,
      ),
    ).toEqual([
      "列文件:t1",
      "好:t1",
      "我看一下:t1",
      "assistant_message:t1",
      // Told after the run ended; the next run is a different turn.
      "看完了:-",
      "进度怎么样:-",
      "还在跑:-",
      "bg-1 completed:t2",
      "assistant_message:t2",
    ]);
  });

  it("folds a request that landed in the head", () => {
    const tail = [spoken("user", "跑测试")];
    const head = [user("[voice] 请运行测试"), assistant("开始了")];
    const folded = foldVoiceRequests(tail, head);
    expect(summary(folded.tail)).toEqual(["user:跑测试 → 请运行测试"]);
    expect(summary(folded.head)).toEqual(["assistant_message:开始了"]);
  });

  it("leaves typed messages and requests separated by other work alone", () => {
    const tail = [
      spoken("user", "进度怎么样"),
      assistant("还在跑"),
      user("[voice] 请继续"),
      spoken("user", "你好"),
      user("typed by hand"),
    ];
    const folded = foldVoiceRequests(tail, []);
    expect(folded.tail).toBe(tail);
  });

  it("folds only the first request of one spoken turn", () => {
    const tail = [spoken("user", "做两件事"), user("[voice] 第一件"), user("[voice] 第二件")];
    expect(summary(foldVoiceRequests(tail, []).tail)).toEqual([
      "user:做两件事 → 第一件",
      "user_message:[voice] 第二件",
    ]);
  });

  it("returns the same lists when nothing folds", () => {
    const tail = [user("hi"), assistant("hello")];
    const head: StreamItem[] = [];
    const folded = foldVoiceRequests(tail, head);
    expect(folded.tail).toBe(tail);
    expect(folded.head).toBe(head);
  });
});

describe("spoken turns in turn membership", () => {
  it("starts a turn at spoken words and ends unowned speech where the next run begins", () => {
    const before = assistant("上一轮的回复", "t0");
    const said = spoken("user", "进度怎么样");
    const answer = spoken("assistant", "还在跑");
    const ownRun = assistant("后台任务完成", "t2");
    expect(continuesTurn(before, said)).toBe(false);
    expect(continuesTurn(said, answer)).toBe(true);
    expect(continuesTurn(answer, ownRun)).toBe(false);
  });
});
