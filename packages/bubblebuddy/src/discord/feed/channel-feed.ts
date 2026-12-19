import {
  type CompactionResult,
  type Conversation,
  type ConversationView,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
  LiveDoc,
  type Page,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  type AttachmentPayload,
  type GuildTextBasedChannel,
  type MessageCreateOptions,
  parseEmoji,
} from "discord.js";
import { Cause, Deferred, Effect, Fiber, Queue, type Scope, Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { Base64Url } from "effect/encoding";

import { tryDurablePromise } from "../../pi/durable.ts";
import { AgentToolError } from "../../pi/effect-tool.ts";
import { listUsableCustomEmojis, listUsableStickers } from "../assets.ts";
import { createTypingIndicator } from "../typing-indicator.ts";
import { DiscordJsError, editMessage, sendMessage, tryDiscordJsPromise } from "../utils.ts";
import { RunCard } from "./cards/run.ts";
import { attach, reduce, type Revision, settleCompaction, unsettledCompactions } from "./reduce.ts";
import { renderCard, renderMessage, renderPosts } from "./render.ts";
import {
  type FeedRequest,
  REQUEST_HANDLED_KEY,
  RequestHandled,
  type ReactionsRequest,
  type Requests,
  RequestsDoc,
} from "./requests.ts";
import {
  FeedDoc,
  type FeedState,
  isPending,
  type CardView,
  type Item,
  liveState,
  markFailed,
  markPosted,
  markShown,
  prune,
  requestKey,
  writeState,
} from "./state.ts";
import { ToolDisplay } from "./tool-display.ts";

interface Options {
  readonly channel: GuildTextBasedChannel;
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly showThinking: Effect.Effect<boolean>;
  /** Opens a container's file to post it, for as long as the scope. */
  readonly openFile: (path: string) => Effect.Effect<AttachmentPayload, Error, Scope.Scope>;
  /** Tells this session's Discord nonces apart from other sessions': Discord checks nonces per author, not channel. */
  readonly sessionName: string;
}

const NONCE_LENGTH = 25;
const ENTRY_PAGE_SIZE = 100;

const showsAsMessage = (tool: string) => ToolDisplay.forTool(tool).type === "message";

/** Whether the model is writing a message to the channel: an answer's text, or a call to a tool that posts. */
const isWriting = (view: ConversationView): boolean => {
  const writing = liveState(view)?.generation?.message?.content.at(-1);
  if (writing?.type === "text") return writing.text.length > 0;
  return writing?.type === "toolCall" && showsAsMessage(writing.name);
};

/** Whether a started call's message has yet to reach the channel, from before the call asks for it. */
const isPosting = (state: FeedState, view: ConversationView): boolean =>
  (liveState(view)?.tools ?? []).some(({ name, status, taskId }) => {
    if (!showsAsMessage(name) || status === "pending" || status === "done") return false;
    const item = state.items.find(({ key }) => taskId !== undefined && key === requestKey(taskId));
    return item === undefined || isPending(item);
  });

/** Why something failed, for the model: Discord's own reason, if it has one. */
const failureReason = (error: unknown): string => {
  const reason = error instanceof DiscordJsError ? error.cause : error;
  return reason instanceof Error ? reason.message : String(reason);
};

/** Adds every reaction it can, in order, then fails with the ones it could not. */
const addReactions = Effect.fn("ChannelFeed.addReactions")(function* (
  channel: GuildTextBasedChannel,
  { messageId, emojis }: ReactionsRequest,
) {
  const customEmojiById = new Map(
    listUsableCustomEmojis({ channel }).map((emoji) => [emoji.id, emoji]),
  );
  const failures: string[] = [];
  for (const input of emojis) {
    const parsed = parseEmoji(input.trim());
    const emoji = parsed?.id
      ? customEmojiById.get(parsed.id)?.identifier
      : parsed?.name || undefined;
    if (emoji === undefined) {
      failures.push(`${input}: invalid or not available`);
      continue;
    }
    yield* tryDiscordJsPromise(() => channel.messages.react(messageId, emoji)).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          failures.push(`${input}: ${failureReason(error)}`);
        }),
      ),
    );
  }
  if (failures.length > 0) return yield* new AgentToolError({ message: failures.join("\n") });
});

const requireUsableStickers = Effect.fnUntraced(function* (
  channel: GuildTextBasedChannel,
  stickerIds: readonly string[],
) {
  const usable = new Set((yield* listUsableStickers({ channel })).map(({ sticker }) => sticker.id));
  const missing = stickerIds.filter((id) => !usable.has(id));
  if (missing.length > 0) {
    return yield* new AgentToolError({
      message: `Sticker(s) not available here: ${missing.join(", ")}.`,
    });
  }
});

/** The transcript's entries after `cursor`, up to `last`. */
const entriesAfter = Effect.fnUntraced(function* (
  conversation: Conversation,
  cursor: EntryId | undefined,
  last: EntryId,
) {
  const entries: EntryRecord[] = [];
  let page: Page<EntryRecord, Cursor> | undefined;
  do {
    const next = page?.next;
    page = yield* tryDurablePromise((context) =>
      conversation.entries(
        {
          ...(cursor === undefined ? {} : { minEntryId: cursor }),
          maxEntryId: last,
          order: "ascending",
        },
        ENTRY_PAGE_SIZE,
        next,
        context,
      ),
    );
    entries.push(...page.items.filter(({ id }) => cursor === undefined || id > cursor));
  } while (page.next !== undefined);
  return entries;
});

/** The entries after `cursor` that a view's window starts after. */
const missedEntries = (
  conversation: Conversation,
  cursor: EntryId | undefined,
  view: ConversationView,
) =>
  view.before === undefined || (cursor !== undefined && view.before <= cursor)
    ? Effect.succeed([])
    : entriesAfter(conversation, cursor, view.before);

/** How a compaction that left `pi.live` ended; `undefined` if that cannot be read. */
const readOutcome = (harness: Harness, taskId: TaskId<CompactionResult>) =>
  // Reads the stored outcome: `waitForTask` would start the harness's tasks.
  tryDurablePromise((context) => harness.getTask(taskId, context)).pipe(
    // A compaction leaves `pi.live` in the commit that ends its task.
    Effect.map((task) => (task?.state.status === "terminal" ? task.state.outcome : undefined)),
    Effect.tap((outcome) => {
      if (outcome === undefined) return Effect.logError("Compaction has no outcome");
      return outcome.status === "completed" || outcome.status === "aborted"
        ? Effect.void
        : Effect.logError("Compaction failed").pipe(Effect.annotateLogs({ outcome }));
    }),
    Effect.catch((error) =>
      Effect.logError("Failed to read how a compaction ended", error).pipe(Effect.as(undefined)),
    ),
  );

/**
 * Shows a conversation in its channel for the rest of the scope, resuming from the stored projection. Everything posted
 * to the channel, tools' messages included, is an item of the projection.
 */
export const make = Effect.fn("ChannelFeed.make")(function* ({
  channel,
  harness,
  conversation,
  showThinking,
  openFile,
  sessionName,
}: Options) {
  const digest = yield* Digest.Digest;
  const lane = yield* Semaphore.make(1);
  const typing = yield* createTypingIndicator({ channel });
  const closed = yield* Effect.promise(() => harness.closed).pipe(Effect.forkScoped);
  let current: ConversationView | undefined;
  /** Typing shows from when the model starts writing a message until the channel has it. */
  const updateTyping = Effect.suspend(() => {
    if (current === undefined) return Effect.void;
    const isTyping =
      closed.pollUnsafe() === undefined && (isWriting(current) || isPosting(state, current));
    return isTyping ? typing.activate : typing.deactivate;
  });
  /** The item being shown, and how to stop once nothing wants it any more. */
  let showing: { readonly key: string; readonly withdrawn: Deferred.Deferred<void> } | undefined;
  /** Asks for a pass; one request covers every change before its pass starts. */
  const passRequests = yield* Queue.sliding<void>(1);
  /** The revisions still to project: one per commit, in commit order. */
  const revisions = yield* Queue.unbounded<Revision>();

  const stored = yield* tryDurablePromise((context) =>
    harness.snapshot(FeedDoc, conversation.id, context),
  );
  let state: FeedState = stored ?? { items: [] };
  // Not stored until it changes: stored without a cursor, it would show the whole history on the next open.
  let persisted = state;

  const persist = Effect.gen(function* () {
    state = prune(state);
    const snapshot = state;
    if (snapshot === persisted) return;
    yield* tryDurablePromise((context) =>
      conversation.commit(async (tx) => {
        // Before any write, as pi-durable requires. A call already woken ignores it.
        await Promise.all(
          snapshot.items.map(async (item) => {
            if (item.view.type !== "request" || isPending(item)) return;
            const outcome = item.error === undefined ? {} : { error: item.error };
            await tx.signal(item.view.taskId, RequestHandled, REQUEST_HANDLED_KEY, outcome);
          }),
        );
        writeState(await tx.doc(FeedDoc, conversation.id), snapshot);
        const { tools = [] } = await tx.doc(LiveDoc, conversation.id);
        const { requests } = await tx.doc(RequestsDoc, conversation.id);
        for (const id of Object.keys(requests)) {
          const isUnfinished = tools.some(
            ({ taskId, status }) => String(taskId) === id && status !== "done",
          );
          if (!isUnfinished) Reflect.deleteProperty(requests, id);
        }
      }, context),
    );
    persisted = snapshot;
  });
  const store = persist.pipe(
    Effect.ignore({ log: "Error", message: "Failed to store channel feed" }),
  );

  /**
   * A post's Discord nonce: a post repeated after a crash between posting and recording it returns the first one, if
   * Discord still remembers the nonce (for a few minutes).
   */
  const nonce = (key: string, part = 0, text = "") =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(`${sessionName}\0${key}\0${part}\0${text}`))
      .pipe(
        Effect.map((hash) => ({
          nonce: Base64Url.encode(hash).slice(0, NONCE_LENGTH),
          enforceNonce: true,
        })),
      );

  const post = (message: MessageCreateOptions) => typing.endWith(sendMessage(channel, message));

  const postAll = Effect.fnUntraced(function* (
    key: string,
    messages: readonly MessageCreateOptions[],
  ) {
    for (const [part, message] of messages.entries()) {
      // With its text: another version may split the answer differently.
      yield* post({ ...message, ...(yield* nonce(key, part, message.content)) });
    }
  });

  const carryOut = Effect.fnUntraced(function* (key: string, request: FeedRequest) {
    if (request.type === "reactions") return yield* addReactions(channel, request);
    if (request.stickers !== undefined) yield* requireUsableStickers(channel, request.stickers);
    const files = yield* Effect.forEach(request.files ?? [], openFile);
    yield* postAll(key, renderMessage(request, files));
  }, Effect.scoped);

  /** Posts or edits a card's message. */
  const showCard = Effect.fnUntraced(function* (
    { key, revision, message, posted }: Item,
    view: CardView,
  ) {
    const card = renderCard(view);
    if (message !== undefined) {
      yield* editMessage(channel, message, card.edit);
      state = markShown(state, key, revision);
      return;
    }
    if (posted === undefined) {
      state = markPosted(state, key, revision);
      yield* store;
    }
    const sent = yield* post({ ...card.post, ...(yield* nonce(key)) });
    // Posting again may return the first post: if that is an older revision, the item stays pending and is edited next.
    state = markShown(state, key, posted ?? revision, sent);
  });

  /** Brings the channel up to an item's revision, and records it. */
  const showItem = Effect.fnUntraced(function* (item: Item) {
    const { key, revision, view } = item;
    switch (view.type) {
      case "answer":
      case "notice":
        yield* postAll(key, renderPosts(view));
        break;
      case "request":
        yield* carryOut(key, view.request);
        break;
      default:
        return yield* showCard(item, view);
    }
    state = markShown(state, key, revision);
  });

  /** Brings Discord up to the current state, item by item in channel order, storing it after each. */
  const pass = Effect.gen(function* () {
    let item = state.items.find(isPending);
    while (item !== undefined) {
      const { key, revision, view } = item;
      const withdrawn = yield* Deferred.make<void>();
      showing = { key, withdrawn };
      yield* showItem(item).pipe(
        Effect.raceFirst(Deferred.await(withdrawn)),
        // A failed item is not retried: later items must not wait on it.
        Effect.catchCause((cause) => {
          // Nothing should interrupt an item from within; a withdrawn one does not get here.
          const isBug = Cause.hasDies(cause) || Cause.hasInterruptsOnly(cause);
          const error = isBug ? "Internal error." : failureReason(Cause.squash(cause));
          state = markFailed(state, key, revision, error);
          // The call that asked for it reports the failure.
          if (view.type === "request" && !isBug) return Effect.void;
          return Effect.logError("Failed to show channel feed item", cause).pipe(
            Effect.annotateLogs({ feedItem: key }),
          );
        }),
      );
      showing = undefined;
      yield* updateTyping;
      yield* store;
      item = state.items.find(isPending);
    }
  }).pipe(
    // Interrupted too: what it showed is not posted again.
    Effect.ensuring(store),
    // A bug outside an item must not end the loop that runs the passes.
    Effect.catchCause((cause) => Effect.logError("Failed to show the channel feed", cause)),
    // Its own trace, as the session outlives the one that opened it.
    Effect.withSpan("ChannelFeed.pass", { root: true }),
    (pass) => lane.withPermit(pass),
  );
  const requestPass = Queue.offer(passRequests, undefined);

  // Untraced: it runs on every change to the conversation, and only updates state.
  const apply = Effect.fnUntraced(
    function* (next: readonly Revision[]) {
      const latest = next.at(-1)?.view;
      if (latest === undefined) return;
      const options = { showThinking: yield* showThinking };
      for (const { view, requests } of next) {
        const missed = yield* missedEntries(conversation, state.cursor, view);
        const entries = missed.length === 0 ? view.entries : [...missed, ...view.entries];
        state = reduce(state, { view: { ...view, entries }, requests }, options);
      }
      for (const taskId of unsettledCompactions(state, latest)) {
        const outcome = yield* readOutcome(harness, taskId);
        state = settleCompaction(state, taskId, outcome);
      }
      current = latest;
      if (showing !== undefined && !state.items.some(({ key }) => key === showing?.key)) {
        yield* Deferred.succeed(showing.withdrawn, undefined);
      }
      yield* updateTyping;
      if (state !== persisted) yield* requestPass;
    },
    Effect.catchCause((cause) =>
      Effect.logError("Failed to project conversation to the channel", cause),
    ),
  );
  /** Brings the state up to the last commit. Not cut off once it took revisions. */
  const project = Effect.uninterruptible(Effect.flatMap(Queue.clear(revisions), apply));

  // Forked before the final pass's finalizer, so it is interrupted after that pass.
  yield* Queue.take(passRequests).pipe(Effect.andThen(pass), Effect.forever, Effect.forkScoped);

  // Runs after the observation's release: the final pass shows everything committed until then.
  yield* Effect.addFinalizer(() =>
    pass.pipe(
      Effect.timeout("3 seconds"),
      Effect.ignore({ log: "Warn", message: "Timed out showing the channel feed" }),
    ),
  );
  // Observers, not watches: a watch folds the commits made while its listener runs, so a run that failed, or a
  // compaction that ended, could be gone before the feed saw it. Both are called at each commit, so one queue has them
  // in order.
  const followed: { view?: ConversationView; requests?: Requests } = {};
  const offerRevision = () => {
    const { view, requests } = followed;
    if (view !== undefined && requests !== undefined) {
      Queue.offerUnsafe(revisions, { view, requests });
    }
  };
  yield* Effect.acquireRelease(
    tryDurablePromise(async (context) => {
      // Only a document that exists can be observed.
      await conversation.commit(async (tx) => {
        await tx.doc(RequestsDoc, conversation.id);
      }, context);
      const observation = await harness.observeDoc(
        RequestsDoc,
        conversation.id,
        {
          advance: (call) => {
            if (call.kind !== "value") return;
            followed.requests = call.value.requests;
            offerRevision();
          },
          end: () => {},
        },
        context,
      );
      if (observation === undefined) throw new Error("The requests document does not exist");
      // Unless a later commit came first.
      followed.requests ??= observation.value.requests;
      return observation;
    }),
    (observation) => Effect.sync(() => observation.detach()),
  );
  const observation = yield* Effect.acquireRelease(
    tryDurablePromise((context) =>
      harness.observeConversation(
        conversation.id,
        {
          advance: (call) => {
            if (call.kind !== "value") return;
            followed.view = call.value;
            offerRevision();
          },
          end: () => {},
        },
        context,
        // Inclusive: the cursor's entry comes again, and is skipped as projected.
        stored?.cursor === undefined ? undefined : { from: stored.cursor },
      ),
    ).pipe(
      Effect.tap((observation) =>
        Effect.sync(() => {
          followed.view ??= observation.value;
        }),
      ),
    ),
    (observation) =>
      Effect.andThen(
        Effect.sync(() => observation.detach()),
        project,
      ),
  );
  if (stored === undefined) state = attach(observation.value);

  yield* apply([{ view: observation.value, requests: followed.requests ?? {} }]);
  // What the last run stored without showing, such as when its final pass timed out.
  if (state.items.some(isPending)) yield* requestPass;
  yield* Queue.peek(revisions).pipe(Effect.andThen(project), Effect.forever, Effect.forkScoped);
  // A harness closes itself after a storage error, which cuts off its run until the session is opened again.
  yield* Effect.gen(function* () {
    const end = yield* Fiber.join(closed);
    yield* updateTyping;
    const run = current === undefined ? undefined : liveState(current)?.run;
    if (end.kind !== "failed" || run === undefined) return;
    // Not an item of the feed, which can no longer be stored, but posted after those it still shows.
    yield* lane.withPermit(post({ embeds: [RunCard.failed("The session could not be saved.")] }));
  }).pipe(
    Effect.ignore({ log: "Warn", message: "Failed to report a closed session" }),
    Effect.forkScoped,
  );
});

/**
 * Whether a feed that closed left something of the conversation to show, once its work has ended. A run or an item
 * still stored means that the feed has not shown how it ended.
 */
export const hasUnshown = (harness: Harness, conversation: Conversation) =>
  tryDurablePromise(async (context) => {
    const state = await harness.snapshot(FeedDoc, conversation.id, context);
    if (state === undefined) return false;
    const { cursor, items, run } = state;
    if (run !== undefined || items.length > 0) return true;
    const newest = await conversation.entries({}, 1, undefined, context);
    return newest.items.some(({ id }) => cursor === undefined || id > cursor);
  });

export * as ChannelFeed from "./channel-feed.ts";
