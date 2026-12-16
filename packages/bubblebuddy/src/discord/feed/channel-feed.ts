import {
  type CompactionResult,
  type Conversation,
  type ConversationView,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
  type Page,
  type TaskId,
} from "@earendil-works/pi-durable";
import { type GuildTextBasedChannel } from "discord.js";
import { Cause, Effect, Queue, Semaphore } from "effect";
import { Digest } from "effect/crypto";
import { Base64Url } from "effect/encoding";

import { tryDurablePromise } from "../../pi/durable.ts";
import { Posting } from "../posting.ts";
import { createTypingIndicator } from "../typing-indicator.ts";
import { editMessage, sendChunkedMessage, sendMessage } from "../utils.ts";
import { ToolPolicy } from "./policies.ts";
import { attach, reduce, settleCompaction, unsettledCompactions } from "./reduce.ts";
import { renderCard, renderPosts } from "./render.ts";
import {
  FeedDoc,
  type FeedState,
  isCard,
  isPending,
  type Item,
  liveState,
  markPosted,
  markShown,
  prune,
  writeState,
} from "./state.ts";

interface Options {
  readonly channel: GuildTextBasedChannel;
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly showThinking: Effect.Effect<boolean>;
  /** Tells this session's Discord nonces apart from other sessions': Discord checks nonces per author, not channel. */
  readonly sessionName: string;
}

const NONCE_LENGTH = 25;
const ENTRY_PAGE_SIZE = 100;

/** Whether the model is writing a message to the channel: an answer's text, or a call to a tool that posts. */
const isWriting = (view: ConversationView): boolean => {
  const writing = liveState(view)?.generation?.message?.content.at(-1);
  if (writing?.type === "text") return writing.text.length > 0;
  return writing?.type === "toolCall" && ToolPolicy.forTool(writing.name) === "posts";
};

/** The running call to a tool that posts; such tools run one at a time. */
const postingCall = (view: ConversationView): string | undefined =>
  liveState(view)?.tools?.find(
    ({ name, status }) => status === "running" && ToolPolicy.forTool(name) === "posts",
  )?.callId;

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
 * to the channel, the conversation's output and tools' posts, goes through one lane.
 */
export const make = Effect.fn("ChannelFeed.make")(function* ({
  channel,
  harness,
  conversation,
  showThinking,
  sessionName,
}: Options) {
  const digest = yield* Digest.Digest;
  const lane = yield* Semaphore.make(1);
  const typing = yield* createTypingIndicator({ channel });
  let current: ConversationView | undefined;
  /** The posting call whose message has landed: it may run on, but nothing more is on its way. */
  let landedCall: string | undefined;
  /** Typing shows from when the model starts writing a message until the channel has it. */
  const updateTyping = Effect.suspend(() => {
    if (current === undefined) return Effect.void;
    const call = postingCall(current);
    const onItsWay = isWriting(current) || (call !== undefined && call !== landedCall);
    return onItsWay ? typing.activate : typing.deactivate;
  });
  /** Asks for a pass; one request covers every change before its pass starts. */
  const passRequests = yield* Queue.sliding<void>(1);
  /** The conversation's revisions still to project: one per commit, in commit order. */
  const revisions = yield* Queue.unbounded<ConversationView>();
  const projecting = yield* Semaphore.make(1);

  const stored = yield* tryDurablePromise((context) =>
    harness.snapshot(FeedDoc, conversation.id, context),
  );
  let state: FeedState = stored ?? { items: [] };
  let persisted: FeedState | undefined = stored;

  const persist = Effect.gen(function* () {
    state = prune(state);
    const snapshot = state;
    if (snapshot === persisted) return;
    yield* tryDurablePromise((context) =>
      conversation.commit(
        async (tx) => writeState(await tx.doc(FeedDoc, conversation.id), snapshot),
        context,
      ),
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

  /** Posts or edits an item's message, and records which revision the channel now shows. */
  const showItem = Effect.fnUntraced(function* ({ key, view, revision, message, posted }: Item) {
    if (!isCard(view)) {
      for (const [part, post] of renderPosts(view).entries()) {
        // With its text: another version may split the answer differently.
        yield* sendMessage(channel, { ...post, ...(yield* nonce(key, part, post.content)) });
      }
      state = markShown(state, key, revision);
      return;
    }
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
    const sent = yield* sendMessage(channel, { ...card.post, ...(yield* nonce(key)) });
    // Posting again may return the first post: if that is an older revision, the item stays pending and is edited next.
    state = markShown(state, key, posted ?? revision, sent);
  });

  /**
   * Brings Discord up to the current state, item by item in channel order, then stores it. `root`: a pass of its own,
   * not one a tool's post waits for, starts its own trace, as the session outlives the one that opened it.
   */
  const pass = (span: { readonly root: boolean }) =>
    Effect.gen(function* () {
      let item = state.items.find(isPending);
      while (item !== undefined) {
        const { key, revision } = item;
        yield* showItem(item).pipe(
          // A failed item is not retried: later items must not wait on it.
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            state = markShown(state, key, revision);
            return Effect.logError("Failed to show channel feed item", cause).pipe(
              Effect.annotateLogs({ feedItem: key }),
            );
          }),
        );
        item = state.items.find(isPending);
      }
    }).pipe(
      // Interrupted too: what it showed is not posted again.
      Effect.ensuring(store),
      Effect.withSpan("ChannelFeed.pass", span),
    );
  const passInLane = lane.withPermit(pass({ root: true }));
  const requestPass = Queue.offer(passRequests, undefined);

  // Untraced: it runs on every change to the conversation, and only updates state.
  const apply = Effect.fnUntraced(
    function* (views: readonly ConversationView[]) {
      const latest = views.at(-1);
      if (latest === undefined) return;
      const options = { showThinking: yield* showThinking };
      for (const view of views) {
        const missed = yield* missedEntries(conversation, state.cursor, view);
        state = reduce(
          state,
          missed.length === 0 ? view : { ...view, entries: [...missed, ...view.entries] },
          options,
        );
      }
      for (const taskId of unsettledCompactions(state, latest)) {
        const outcome = yield* readOutcome(harness, taskId);
        state = settleCompaction(state, taskId, outcome);
      }
      current = latest;
      yield* updateTyping;
      if (state !== persisted) yield* requestPass;
    },
    Effect.catchCause((cause) =>
      Effect.logError("Failed to project conversation to the channel", cause),
    ),
  );
  /** Brings the state up to the last commit. Not cut off once it took revisions, as a tool's post may be. */
  const project = projecting.withPermit(
    Effect.uninterruptible(Effect.flatMap(Queue.clear(revisions), apply)),
  );

  // Forked before the final pass's finalizer, so it is interrupted after that pass.
  yield* Queue.take(passRequests).pipe(
    Effect.andThen(passInLane),
    Effect.forever,
    Effect.forkScoped,
  );

  // Runs after the observation's release: the final pass shows everything committed until then.
  yield* Effect.addFinalizer(() =>
    passInLane.pipe(
      Effect.timeout("3 seconds"),
      Effect.ignore({ log: "Warn", message: "Timed out showing the channel feed" }),
    ),
  );
  // An observer, not a watch: a watch folds the commits made while its listener runs, so a run that failed, or a
  // compaction that ended, could be gone before the feed saw it.
  const observation = yield* Effect.acquireRelease(
    tryDurablePromise((context) =>
      harness.observeConversation(
        conversation.id,
        {
          advance: (call) => {
            if (call.kind === "value") Queue.offerUnsafe(revisions, call.value);
          },
          end: () => {},
        },
        context,
        // Inclusive: the cursor's entry comes again, and is skipped as projected.
        stored?.cursor === undefined ? undefined : { from: stored.cursor },
      ),
    ),
    (observation) =>
      Effect.andThen(
        Effect.sync(() => observation.detach()),
        project,
      ),
  );
  if (stored === undefined) state = attach(observation.value);

  yield* apply([observation.value]);
  // What the last run stored without showing, such as when its final pass timed out.
  if (state.items.some(isPending)) yield* requestPass;
  yield* Queue.peek(revisions).pipe(Effect.andThen(project), Effect.forever, Effect.forkScoped);

  /** Sends a tool's message. Typing stays on meanwhile, as an upload can take long. */
  const land = <A, E>(send: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      yield* typing.settle;
      yield* send;
      landedCall = current && postingCall(current);
      yield* updateTyping;
    });
  const posting = Posting.Service.of({
    send: (options) => land(sendMessage(channel, options)),
    sendChunked: (options) => land(sendChunkedMessage(channel, options)),
  });
  const executeOrdered: Posting.ExecuteOrdered = Effect.fn("ChannelFeed.executeOrdered")(function* <
    A,
    E,
  >(operation: Effect.Effect<A, E, Posting.Service>) {
    return yield* lane.withPermit(
      // A tool's call is committed before the tool runs, so this shows everything before it.
      project.pipe(
        // Interrupted with its tool, it leaves what it did not show pending: the commit that ends the tool shows it.
        Effect.andThen(pass({ root: false })),
        Effect.andThen(Effect.provideService(operation, Posting.Service, posting)),
      ),
    );
  });

  return { executeOrdered };
});

export * as ChannelFeed from "./channel-feed.ts";
