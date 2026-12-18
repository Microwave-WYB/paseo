import type { NotificationItem, StreamItem } from "@/types/stream";

/** Prefix the daemon puts on a request it sends to the agent on behalf of a voice call. */
export const VOICE_REQUEST_PREFIX = "[voice] ";

type SpokenTurn = NotificationItem & { voiceTranscript: { speaker: "user" | "assistant" } };

export function isSpokenTurn(item: StreamItem | null): item is SpokenTurn {
  return item?.kind === "notification" && item.voiceTranscript !== undefined;
}

export function isSpokenUserTurn(item: StreamItem | null): item is SpokenTurn {
  return isSpokenTurn(item) && item.voiceTranscript.speaker === "user";
}

interface StreamLists {
  tail: StreamItem[];
  head: StreamItem[];
}

/**
 * A voice call records what the user said, then sends the agent a `[voice] …` message with the
 * request it made of that. Fold the message into the spoken turn so the chat shows the user's
 * words with the request as a detail line, and the turn starts at the words. Only replies spoken
 * in between may separate the two; anything else leaves the message as it is. Returns the input
 * lists unchanged when nothing folds, so caches keyed on them keep hitting.
 */
export function foldVoiceRequests(tail: StreamItem[], head: StreamItem[]): StreamLists {
  // The head changes on every streamed tick; fold the history once unless the head can matter.
  if (!headAffectsFold(tail, head)) {
    let folded = foldedTails.get(tail);
    if (!folded) {
      folded = foldLists(tail, []).tail;
      foldedTails.set(tail, folded);
    }
    return { tail: folded, head };
  }
  return foldLists(tail, head);
}

const foldedTails = new WeakMap<StreamItem[], StreamItem[]>();

function headAffectsFold(tail: StreamItem[], head: StreamItem[]): boolean {
  if (head.length === 0) return false;
  if (isSpokenTurn(tail.at(-1) ?? null)) return true;
  return head.some(
    (item) =>
      isSpokenTurn(item) ||
      (item.kind === "user_message" && item.text.startsWith(VOICE_REQUEST_PREFIX)),
  );
}

function foldLists(tail: StreamItem[], head: StreamItem[]): StreamLists {
  const lists: StreamLists = { tail, head };
  const copied = { tail: false, head: false };
  const write = (list: keyof StreamLists, index: number, item: StreamItem | null) => {
    if (!copied[list]) {
      lists[list] = [...lists[list]];
      copied[list] = true;
    }
    if (item) lists[list][index] = item;
  };
  const hidden: Record<keyof StreamLists, Set<number>> = { tail: new Set(), head: new Set() };

  let open: { list: keyof StreamLists; index: number; item: SpokenTurn } | null = null;
  for (const list of ["tail", "head"] as const) {
    const items = list === "tail" ? tail : head;
    items.forEach((item, index) => {
      if (isSpokenUserTurn(item)) {
        open = item.voiceRequest === undefined ? { list, index, item } : null;
        return;
      }
      if (isSpokenTurn(item)) return;
      if (open && item.kind === "user_message" && item.text.startsWith(VOICE_REQUEST_PREFIX)) {
        const folded: SpokenTurn = {
          ...open.item,
          voiceRequest: item.text.slice(VOICE_REQUEST_PREFIX.length),
          ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
        };
        write(open.list, open.index, folded);
        write(list, index, null);
        hidden[list].add(index);
      }
      open = null;
    });
  }
  for (const list of ["tail", "head"] as const) {
    if (hidden[list].size > 0) {
      lists[list] = lists[list].filter((_, index) => !hidden[list].has(index));
    }
  }
  stampSpokenTurns(lists, write);
  return lists;
}

/**
 * Speech has no run of its own. Spoken rows that sit inside a run (between rows of one turn,
 * or after the words that started it) take that run's turn ID, so the chat keeps them in that
 * turn; the rest stay unowned, and the next run starts a new turn after them. A notice between
 * unowned speech and the next run, such as "background task completed", opens that run.
 */
function stampSpokenTurns(
  lists: StreamLists,
  write: (list: keyof StreamLists, index: number, item: StreamItem | null) => void,
): void {
  const rows = [
    ...lists.tail.map((item, index) => ({ list: "tail" as const, index, item })),
    ...lists.head.map((item, index) => ({ list: "head" as const, index, item })),
  ];
  let previousTurnId: string | undefined;
  let afterUnownedSpeech = false;
  rows.forEach((row, position) => {
    const { item } = row;
    if (afterUnownedSpeech && item.kind === "notification" && !isSpokenTurn(item)) {
      const run = rows
        .slice(position + 1)
        .find((candidate) => candidate.item.kind !== "notification");
      if (item.turnId === undefined && run?.item.turnId !== undefined) {
        write(row.list, row.index, { ...item, turnId: run.item.turnId });
      }
      return;
    }
    afterUnownedSpeech = false;
    if (!isSpokenTurn(item) || item.turnId !== undefined) {
      previousTurnId = item.turnId ?? (isSpokenTurn(item) ? previousTurnId : undefined);
      return;
    }
    const next = rows.slice(position + 1).find((candidate) => !isSpokenTurn(candidate.item));
    if (previousTurnId !== undefined && next?.item.turnId === previousTurnId) {
      write(row.list, row.index, { ...item, turnId: previousTurnId });
    } else {
      afterUnownedSpeech = true;
    }
  });
}
