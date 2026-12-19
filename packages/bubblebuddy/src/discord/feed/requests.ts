import {
  defineDoc,
  defineSignal,
  type TaskId,
  type ToolExecutionApi,
  type ToolPark,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { Effect } from "effect";

import { tryDurablePromise } from "../../pi/durable.ts";

// How a tool has the feed do something in the channel, in order with the rest of the conversation: the call stores a
// request and sleeps, and the feed wakes it with the outcome in the commit that records the request as handled.

// Stored as a pi-durable document, so every type here is plain JSON.

/** A message to post. */
export type MessageRequest = {
  type: "message";
  content?: string;
  reply?: { messageId: string; ping: boolean };
  stickers?: string[];
  /** Container paths, read as the message is posted. */
  files?: string[];
};

/** Reactions to add to a message, in order. */
export type ReactionsRequest = { type: "reactions"; messageId: string; emojis: string[] };

export type FeedRequest = MessageRequest | ReactionsRequest;

/** What calls ask for, by the call's task. A request stays until its call ends, so a call that reruns finds it. */
export type Requests = Record<TaskId, FeedRequest>;

export const RequestsDoc = defineDoc<{ requests: Requests }>({
  kind: "bubblebuddy.feed-requests",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ requests: {} }),
  checkpointWhen: () => true,
});

/** Wakes a call once its request is handled; `error`: why it failed. */
export const RequestHandled = defineSignal({
  name: "bubblebuddy.feed-request-handled",
  version: 1,
  schema: obj({ error: opt(str()) }),
});

/** Each call makes one request. */
export const REQUEST_HANDLED_KEY = "handled";

/** How this call's request went, or `undefined` if it has yet to be handled, or made. */
export const requestOutcome = Effect.fn("requestOutcome")(function* (api: ToolExecutionApi) {
  const state = yield* tryDurablePromise((context) =>
    api.readSignal(RequestHandled, REQUEST_HANDLED_KEY, context),
  );
  return state?.kind === "value" ? state.value : undefined;
});

/** Makes this call's request; the call returns the sleep, and runs again once `requestOutcome` is there. */
export const requestFromFeed = Effect.fn("requestFromFeed")(function* (
  api: ToolExecutionApi,
  request: FeedRequest,
) {
  yield* tryDurablePromise((context) =>
    api.commit(async (tx) => {
      const { requests } = await tx.doc(RequestsDoc, api.conversationId);
      // A call that runs again after a crash may have made it already.
      requests[api.taskId] ??= request;
    }, context),
  );
  return {
    kind: "sleep",
    signals: [RequestHandled.key(REQUEST_HANDLED_KEY)],
  } satisfies ToolPark;
});
