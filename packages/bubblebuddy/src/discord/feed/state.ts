import { type Draft } from "@earendil-works/chord/delta";
import { type JsonValue } from "@earendil-works/chord/json";
import {
  type CompactionReason,
  type CompactionResult,
  type ConversationView,
  defineDoc,
  type EntryId,
  LiveDoc,
  type LiveState,
  type RunFailureReason,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";
import { type Snowflake } from "discord.js";

import { type FeedRequest } from "./requests.ts";
import { type CardTool } from "./tool-display.ts";

// Stored as a pi-durable document, so every type here is plain JSON.

/** A tool call's outcome. */
export type ToolResult = {
  isError: boolean;
  details?: JsonValue;
};

/** A grouped tool call's row in its run's tools card. */
export type ToolRow = {
  phase: "running" | "success" | "error";
  callId: string;
  toolName: string;
  description?: string;
  /** The generation that called the tool. */
  generation?: TaskId;
};

/** `attempt`: the last attempt seen retrying; `errors`: each failed attempt's error seen, oldest first. */
export type RetryStatus = {
  phase: "retrying" | "success" | "failure" | "aborted";
  attempt: number;
  errors: string[];
};

export type CompactionProgress = {
  reason: CompactionReason;
  /** Runs while the conversation keeps working, instead of holding it up. */
  background: boolean;
} & ({ phase: "running" | "success" | "aborted" } | { phase: "error"; errorMessage: string });

/** A one-off message: how a run ended, or that an answer was cut short. */
export type Notice =
  | { type: "aborted" }
  | { type: "truncated" }
  | { type: "failure"; reason: Exclude<RunFailureReason, "aborted">; message: string };

export type AnswerBlock = { type: "text" | "thinking"; text: string };

/**
 * What an item shows: answers and notices are posted, requests are carried out, and every other view is a card, posted
 * once and edited after.
 */
export type ItemView =
  | { type: "answer"; blocks: AnswerBlock[] }
  | { type: "notice"; notice: Notice }
  /** What the call `taskId` asked for, kept until the call ends so that it is not carried out again. */
  | { type: "request"; taskId: TaskId; request: FeedRequest }
  | { type: "toolGroup"; rows: ToolRow[] }
  | {
      type: "toolCard";
      toolName: CardTool;
      callId: string;
      generation?: TaskId;
      arguments: JsonValue;
      result?: ToolResult;
    }
  | { type: "retry"; status: RetryStatus }
  | { type: "compaction"; taskId: TaskId<CompactionResult>; status: CompactionProgress };

/** A call that will show on its own card, or as a row of a tools card. */
export type UnstartedCall = {
  callId: string;
  /** The key of the item it starts, unless its row joins the open tools card. */
  key: string;
  view: Extract<ItemView, { type: "toolGroup" | "toolCard" }>;
};

/** One message, or run of messages, the channel shows for the conversation. */
export type Item = {
  /** Identifies what the item shows across revisions, restarts, and Discord nonces. */
  key: string;
  /** Bumped on every change to how `view` shows. */
  revision: number;
  /** The revision Discord shows; 0 before it is posted. */
  shown: number;
  /**
   * The revision in a card's first post, stored before posting it. Until `message` is recorded, that post may already be
   * in the channel, and posting again may return it.
   */
  posted?: number;
  /** The posted card, for edits. */
  message?: Snowflake;
  /** Why the latest revision could not be shown; it is not retried. */
  error?: string;
  view: ItemView;
};

/** The channel's projection of the conversation; stored so a restart resumes where it left off. */
export type FeedState = {
  /** Entries up to here are projected; absent: from the start of the transcript. */
  cursor?: EntryId;
  /** The run being followed, identified by its first input. */
  run?: SubmissionId;
  /** The run whose failure was last reported; `pi.live` keeps a failure until the next run starts. */
  reportedFailure?: SubmissionId;
  /** The last answer's calls yet to start, in call order; each shows once it does. */
  unstarted?: UnstartedCall[];
  /** The tools card that takes further grouped calls: the last item, until anything follows it in the channel. */
  openGroup?: string;
  /** Items still to post or edit, in channel order. */
  items: Item[];
};

export const isRowFinal = (row: ToolRow) => row.phase !== "running";

/** A view shown as one or more messages. */
export type PostsView = Extract<ItemView, { readonly type: "answer" | "notice" }>;

/** A view shown as one card, posted once and edited after. */
export type CardView = Exclude<ItemView, PostsView | { readonly type: "request" }>;

/** The key of what the call `taskId` asked for. */
export const requestKey = (taskId: TaskId) => `request:${taskId}`;

/** Whether a view no longer changes; a request only goes with its call. */
export const isFinal = (view: ItemView): boolean => {
  switch (view.type) {
    case "answer":
    case "notice":
      return true;
    case "request":
      return false;
    case "toolGroup":
      return view.rows.every(isRowFinal);
    case "toolCard":
      return view.result !== undefined;
    case "retry":
      return view.status.phase !== "retrying";
    case "compaction":
      return view.status.phase !== "running";
  }
};

/** Whether Discord does not show an item's latest revision yet. */
export const isPending = (item: Item) => item.shown < item.revision;

const patchItem = (state: FeedState, key: string, patch: Partial<Item>): FeedState => ({
  ...state,
  items: state.items.map((item) => (item.key === key ? { ...item, ...patch } : item)),
});

/** Records that `revision` of a card is about to be its first post. */
export const markPosted = (state: FeedState, key: string, revision: number): FeedState =>
  patchItem(state, key, { posted: revision });

/** Records that Discord shows `revision` of an item, in `message` if it is a newly posted card. */
export const markShown = (
  state: FeedState,
  key: string,
  revision: number,
  message?: Snowflake,
): FeedState =>
  patchItem(state, key, { shown: revision, ...(message === undefined ? {} : { message }) });

/** Records that `revision` of an item could not be shown. */
export const markFailed = (
  state: FeedState,
  key: string,
  revision: number,
  error: string,
): FeedState => patchItem(state, key, { shown: revision, error });

/** Drops final items Discord already shows, except the open tools card. */
export const prune = (state: FeedState): FeedState => {
  const items = state.items.filter(
    (item) => !isFinal(item.view) || isPending(item) || item.key === state.openGroup,
  );
  return items.length === state.items.length ? state : { ...state, items };
};

/** Replaces the stored document with `state`: a document is only written through its draft. */
export const writeState = (doc: Draft<FeedState>, state: FeedState) => {
  for (const key of Object.keys(doc)) {
    if (!Object.hasOwn(state, key)) Reflect.deleteProperty(doc, key);
  }
  Object.assign(doc, state);
};

export const liveState = (view: ConversationView) =>
  view.docs[LiveDoc.definition.kind] as LiveState | undefined;

export const FeedDoc = defineDoc<FeedState>({
  kind: "bubblebuddy.discord-feed",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
  // Each commit rewrites the whole state, so every value is a full base.
  checkpointWhen: () => true,
});
