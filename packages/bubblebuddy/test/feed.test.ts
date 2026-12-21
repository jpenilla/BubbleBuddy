import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it, vi } from "@effect/vitest";
import {
  type APICollapsibleItem,
  type APIEmbed,
  type APIMessageTopLevelComponent,
  type AttachmentPayload,
  ComponentType,
  type GuildTextBasedChannel,
  Routes,
} from "discord.js";
import { Deferred, Effect, Fiber, FileSystem } from "effect";

import { ChannelFeed } from "../src/discord/feed/channel-feed.ts";
import { FeedDoc, type FeedState, writeState } from "../src/discord/feed/state.ts";
import { reactTool } from "../src/discord/tools/react.ts";
import { makeSendTool } from "../src/discord/tools/send.ts";
import { EMBED_COLOR } from "../src/discord/utils.ts";
import { tryDurablePromise } from "../src/pi/durable.ts";

interface MessageBody {
  readonly nonce?: string;
  readonly enforce_nonce?: boolean;
  readonly content?: string;
  readonly embeds?: APIEmbed[];
  readonly components?: APIMessageTopLevelComponent[];
}

/** A message the channel shows: its ID, and its content after every edit, oldest first. */
interface Shown {
  readonly id: string;
  readonly revisions: MessageBody[];
}

const CUSTOM_EMOJI = {
  id: "12345678901234567",
  name: "wave",
  animated: false,
  available: true,
  guild: { id: "guild" },
  identifier: "wave:12345678901234567",
  roles: { cache: new Map() },
};

/** A channel that records what is posted to it and how each message is edited, enforcing nonces as Discord does. */
const recordingChannel = (
  options: {
    /** Fails the first post this matches after recording it, as when Discord's response is lost. */
    readonly losesResponse?: (body: MessageBody) => boolean;
    /** Refuses every post this matches, as Discord does without permission to post it. */
    readonly refuses?: (body: MessageBody) => boolean;
    /** What a post waits for after it is recorded, before its response. */
    readonly delaysResponse?: (body: MessageBody) => Promise<void> | undefined;
  } = {},
) => {
  let lostResponse = false;
  const shown: Shown[] = [];
  const reactions: { readonly emoji: string; readonly below: number }[] = [];
  const nonces = new Map<string, Shown>();
  const posted = new Set<() => void>();
  const channel = {
    id: "channel",
    guild: { id: "guild", emojis: { cache: new Map([[CUSTOM_EMOJI.id, CUSTOM_EMOJI]]) } },
    permissionsFor: () => null,
    messages: {
      react: async (_message: string, emoji: string) => {
        if (emoji === "🎉") throw new Error("Reaction blocked");
        reactions.push({ emoji, below: shown.length });
      },
    },
    client: {
      emojis: { cache: new Map() },
      options: {},
      rest: {
        post: async (route: string, request: { body: MessageBody }) => {
          if (route !== Routes.channelMessages("channel")) return undefined;
          if (options.refuses?.(request.body) === true) {
            // After a round trip, as Discord's refusal comes.
            await new Promise((resolve) => setTimeout(resolve, 1));
            throw new Error("Missing Permissions");
          }
          const { nonce, enforce_nonce } = request.body;
          const repeated =
            enforce_nonce === true && nonce !== undefined ? nonces.get(nonce) : undefined;
          if (repeated !== undefined) return { id: repeated.id };
          const message = { id: String(shown.length + 1), revisions: [request.body] };
          shown.push(message);
          if (nonce !== undefined) nonces.set(nonce, message);
          for (const notify of posted) notify();
          await options.delaysResponse?.(request.body);
          if (!lostResponse && options.losesResponse?.(request.body) === true) {
            lostResponse = true;
            throw new Error("Connection reset");
          }
          return { id: message.id };
        },
        patch: async (route: string, request: { body: MessageBody }) => {
          const message = shown.find(({ id }) => route === Routes.channelMessage("channel", id));
          if (message === undefined) throw new Error(`Edit of an unknown message: ${route}`);
          message.revisions.push(request.body);
        },
      },
    },
  } as unknown as GuildTextBasedChannel;
  /** Waits until the channel shows a message that `predicate` matches. */
  const awaitShown = (predicate: (message: Shown) => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (!shown.some(predicate)) return;
        posted.delete(check);
        resolve();
      };
      posted.add(check);
      check();
    });
  return { channel, shown, reactions, awaitShown };
};

type Recording = ReturnType<typeof recordingChannel>;

const latest = (message: Shown) => message.revisions.at(-1)!;
const embedOf = (message: Shown) => latest(message).embeds?.[0];

/** A card's text displays, heading first. */
const cardTexts = (body: MessageBody): string[] => {
  const [container] = body.components ?? [];
  if (container === undefined || !("components" in container)) return [];
  return container.components.flatMap((component) =>
    "content" in component ? [component.content] : [],
  );
};

/** A tools card's collapsible items. */
const toolItems = (message: Shown): APICollapsibleItem[] => {
  const [container] = latest(message).components ?? [];
  if (container === undefined || !("components" in container)) return [];
  return container.components.flatMap((component) =>
    component.type === ComponentType.Collapsible ? component.items : [],
  );
};
/** A tools card's rows: the text displays inside its collapsible. */
const toolRows = (message: Shown): string[] =>
  toolItems(message).flatMap((item) =>
    item.components.flatMap((child) => ("content" in child ? [child.content] : [])),
  );
/** A tools card's label: what shows while it is collapsed. */
const toolsLabel = (message: Shown) => toolItems(message)[0]?.label;
/** A card built from components: a tools card, or a tool's own card. */
const isComponentCard = (message: Shown) => latest(message).components !== undefined;

const SERVICE_UNAVAILABLE = fauxAssistantMessage([], {
  stopReason: "error",
  errorMessage: "503 Service Unavailable",
});
const OVERLOADED = fauxAssistantMessage([], {
  stopReason: "error",
  errorMessage: "529 Overloaded",
});

const toolRound = (...names: string[]) =>
  fauxAssistantMessage(
    names.map((name) => fauxToolCall(name, {})),
    { stopReason: "toolUse" },
  );

/** A tool that does nothing beyond `execute`. */
const testTool = (name: string, execute: () => Promise<void> = async () => {}) =>
  defineTool({
    name,
    description: name,
    parameters: obj({}),
    execute: async () => {
      await execute();
      return { output: [] };
    },
  });

const SCHEDULE = "Water the plants";

/** `create_schedule` with the real tool's result details: a schedule created to run once. */
const createScheduleTool = defineTool({
  name: "create_schedule",
  description: "create_schedule",
  parameters: obj({ description: str() }),
  execute: async ({ description }) => {
    const schedule = {
      id: "schedule-1",
      channelId: "channel",
      description,
      note: "",
      nextRunAt: 0,
      recurrence: { kind: "once" },
    };
    return { output: [], details: { _tag: "Created", schedule } };
  },
});

const TOOL_POST = "Posted by the tool";

/** A call that posts `TOOL_POST` with a file, opened by `showChannel`'s `openFile`. */
const sendCall = fauxToolCall("discord_send", {
  content: TOOL_POST,
  filePaths: ["file.bin"],
  terminate: false,
});

/**
 * A conversation on the faux model, with a grouped tool (`bash`), the real `discord_send` and `discord_react`, and one
 * with its own card (`create_schedule`).
 */
const openConversation = Effect.fnUntraced(function* (options: {
  readonly maxRetries: number;
  /** Tokens a compaction keeps unsummarized; compactions only run when asked. */
  readonly keepRecentTokens?: number;
  /** What a `bash` call waits for before it finishes. */
  readonly bash?: () => Promise<void>;
  /** What a `create_schedule` call waits for before it finishes. */
  readonly createSchedule?: () => Promise<void>;
  /** Where the conversation is kept; by default only in memory. */
  readonly storage?: Storage;
}) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const [send, react] = yield* Effect.all([
    makeSendTool({ enableAgenticWorkspace: true }),
    reactTool,
  ]);
  registry.install(
    defineExtension({
      name: "test-tools",
      tools: [
        testTool("bash", options.bash),
        send,
        react,
        {
          ...createScheduleTool,
          execute: async (...args: Parameters<typeof createScheduleTool.execute>) => {
            await options.createSchedule?.();
            return createScheduleTool.execute(...args);
          },
        },
      ],
    }),
  );
  const harness = yield* Effect.acquireRelease(
    tryDurablePromise((context) =>
      Harness.open(
        options.storage ?? new MemoryStorage(),
        {
          models,
          registry,
          settings: {
            retry: { enabled: true, maxRetries: options.maxRetries, baseDelayMs: 1 },
            afterFailedRun: "continue",
            compaction: {
              enabled: false,
              reserveTokens: 1000,
              keepRecentTokens: options.keepRecentTokens ?? 20_000,
              backgroundTokens: 0,
            },
          },
        },
        context,
      ),
    ),
    (harness) => tryDurablePromise((context) => harness.close(context)).pipe(Effect.orDie),
  );
  const root = yield* tryDurablePromise((context) =>
    harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } }),
  );

  /** Sends a message the model answers with `responses` in turn, and waits for the conversation to settle. */
  const converse = (responses: FauxResponseStep[]) =>
    tryDurablePromise(async (context) => {
      faux.setResponses(responses);
      const submission = await root.submit({ type: "input", content: "hi" }, context);
      await submission.wait(context);
      await root.waitForIdle(context);
    });

  return { harness, root, faux, converse };
});

/** Shows `conversation` in a recording channel while `during` runs, as a channel session does. */
const showChannel = <A, E, R>(
  conversation: {
    readonly harness: Harness;
    readonly root: Conversation;
  },
  during: Effect.Effect<A, E, R>,
  {
    recording: { channel, shown } = recordingChannel(),
    showThinking = Effect.succeed(false),
    openFile = () => Effect.succeed({ attachment: Buffer.from("data"), name: "file.bin" }),
  }: {
    readonly recording?: Recording;
    /** Read on every projection of the conversation. */
    readonly showThinking?: Effect.Effect<boolean>;
    readonly openFile?: () => Effect.Effect<AttachmentPayload>;
  } = {},
) =>
  Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* ChannelFeed.make({
          channel,
          harness: conversation.harness,
          conversation: conversation.root,
          showThinking,
          openFile,
          sessionName: "session",
        }).pipe(Effect.provide(NodeCrypto.layerDigest));
        yield* during;
      }),
    );
    return shown;
  });

describe("channel feed", () => {
  it.effect("edits one retry card through the attempts, then posts the answer", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 3 });
      const recording = recordingChannel();
      const shown = yield* showChannel(
        conversation,
        conversation.converse([
          SERVICE_UNAVAILABLE,
          // Fails once the first retry's card is posted.
          () =>
            recording
              .awaitShown((message) => embedOf(message) !== undefined)
              .then(() => OVERLOADED),
          fauxAssistantMessage("All good"),
        ]),
        { recording },
      );

      expect(shown).toHaveLength(2);
      const [card, answer] = shown;
      const colors = card.revisions.map((revision) => revision.embeds?.[0]?.color);
      expect(colors.slice(0, -1).every((color) => color === EMBED_COLOR.pending)).toBe(true);
      expect(colors.at(-1)).toBe(EMBED_COLOR.success);
      expect(colors.length).toBeGreaterThan(1);
      const description = embedOf(card)?.description ?? "";
      expect(description.match(/503 Service Unavailable/g)).toHaveLength(1);
      expect(description.match(/529 Overloaded/g)).toHaveLength(1);
      expect(latest(answer).content).toBe("All good");
    }).pipe(Effect.scoped),
  );

  it.effect("gives each tool round's retries their own card", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 3 });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([
          SERVICE_UNAVAILABLE,
          toolRound("bash"),
          OVERLOADED,
          fauxAssistantMessage("Done"),
        ]),
      );

      const retryCards = shown.filter((message) => embedOf(message) !== undefined);
      expect(retryCards.map((card) => embedOf(card)?.color)).toEqual([
        EMBED_COLOR.success,
        EMBED_COLOR.success,
      ]);
      const [first, second] = retryCards.map((card) => embedOf(card)?.description ?? "");
      expect(first).toContain("503 Service Unavailable");
      expect(first).not.toContain("529 Overloaded");
      expect(second).toContain("529 Overloaded");
      expect(second).not.toContain("503 Service Unavailable");
    }).pipe(Effect.scoped),
  );

  it.effect("reports a run that runs out of retries once, on its retry card", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 1 });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([SERVICE_UNAVAILABLE, SERVICE_UNAVAILABLE]),
      );

      expect(shown).toHaveLength(1);
      expect(embedOf(shown[0])?.color).toBe(EMBED_COLOR.danger);
      expect(embedOf(shown[0])?.description).toContain("Retry failed");
      expect(embedOf(shown[0])?.description).toContain("503 Service Unavailable");
    }).pipe(Effect.scoped),
  );

  it.effect("reports a failed run without retries as a notice with its error", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      const shown = yield* showChannel(conversation, conversation.converse([SERVICE_UNAVAILABLE]));

      expect(shown).toHaveLength(1);
      expect(embedOf(shown[0])?.color).toBe(EMBED_COLOR.danger);
      expect(embedOf(shown[0])?.description).toContain("503 Service Unavailable");
    }).pipe(Effect.scoped),
  );

  it.effect("reports a failed run, then answers what was sent during it", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([
          async () => {
            await conversation.root.submit(
              { type: "input", content: "second", whenBusy: "steer" },
              BACKGROUND_CONTEXT,
            );
            return SERVICE_UNAVAILABLE;
          },
          fauxAssistantMessage("Second answer"),
        ]),
      );

      expect(shown).toHaveLength(2);
      expect(embedOf(shown[0])?.description).toContain("503 Service Unavailable");
      expect(latest(shown[1]).content).toBe("Second answer");
    }).pipe(Effect.scoped),
  );

  it.effect("reports an aborted run once", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 3 });
      const shown = yield* showChannel(
        conversation,
        tryDurablePromise(async (context) => {
          const requested = Promise.withResolvers<void>();
          conversation.faux.setResponses([
            (_context, options) =>
              new Promise((resolve) => {
                requested.resolve();
                options?.signal?.addEventListener("abort", () =>
                  resolve(fauxAssistantMessage([], { stopReason: "aborted" })),
                );
              }),
          ]);
          const submission = await conversation.root.submit(
            { type: "input", content: "hi" },
            context,
          );
          await requested.promise;
          await conversation.root.abort(context);
          await submission.wait(context);
          await conversation.root.waitForIdle(context);
        }),
      );

      expect(shown).toHaveLength(1);
      expect(embedOf(shown[0])?.color).toBe(EMBED_COLOR.danger);
      expect(embedOf(shown[0])?.description).toContain("aborted");
    }).pipe(Effect.scoped),
  );

  it.effect("does not show the tool calls of an attempt that failed", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 3 });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([
          fauxAssistantMessage([fauxToolCall("bash", {})], {
            stopReason: "error",
            errorMessage: "503 Service Unavailable",
          }),
          toolRound("bash"),
          fauxAssistantMessage("Done"),
        ]),
      );

      const toolCards = shown.filter(isComponentCard);
      expect(toolCards).toHaveLength(1);
      expect(toolRows(toolCards[0])).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("shows a tool's own post between the calls before and after it", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 3 });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([
          fauxAssistantMessage([fauxToolCall("bash", {}), sendCall, fauxToolCall("bash", {})], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("Done"),
        ]),
      );

      expect(
        shown.map((message) => (isComponentCard(message) ? "tools" : latest(message).content)),
      ).toEqual(["tools", TOOL_POST, "tools", "Done"]);
    }).pipe(Effect.scoped),
  );

  it.live("shows an answer's text before its tool's own post, however late the feed is", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([
          fauxAssistantMessage([fauxText("Here it is"), sendCall], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("Done"),
        ]),
        // Each projection lags behind the conversation, so the tool posts before the feed sees its answer.
        { showThinking: Effect.as(Effect.sleep("20 millis"), false) },
      );

      expect(shown.map((message) => latest(message).content)).toEqual([
        "Here it is",
        TOOL_POST,
        "Done",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("withdraws an aborted call's message while it uploads, and shows what follows", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      const uploading = yield* Deferred.make<void>();
      const shown = yield* showChannel(
        conversation,
        Effect.gen(function* () {
          const aborted = yield* Effect.forkChild(
            conversation.converse([
              fauxAssistantMessage([sendCall], {
                stopReason: "toolUse",
              }),
            ]),
          );
          yield* Deferred.await(uploading);
          yield* tryDurablePromise((context) => conversation.root.abort(context));
          yield* Fiber.join(aborted);
          yield* conversation.converse([fauxAssistantMessage("Next")]);
        }),
        { openFile: () => Effect.andThen(Deferred.succeed(uploading, undefined), Effect.never) },
      );

      expect(shown.map((message) => latest(message).content)).toEqual([undefined, "Next"]);
      expect(embedOf(shown[0])?.description).toContain("aborted");
    }).pipe(Effect.scoped),
  );

  it.effect("picks up a message cut off by a crash, without repeating what came before it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bb-feed-" });
      const open = Effect.gen(function* () {
        const storage = yield* tryDurablePromise(() => openNodeSqliteStorage(`${dir}/session.db`));
        return yield* openConversation({ maxRetries: 0, storage });
      });

      const crashed = yield* open;
      const uploading = yield* Deferred.make<void>();
      const storageClosed = yield* Deferred.make<void>();
      const before = yield* showChannel(
        crashed,
        Effect.gen(function* () {
          crashed.faux.setResponses([
            fauxAssistantMessage([fauxText("Here it is"), sendCall], {
              stopReason: "toolUse",
            }),
          ]);
          yield* tryDurablePromise((context) =>
            crashed.root.submit({ type: "input", content: "hi" }, context),
          );
          yield* Deferred.await(uploading);
          // As in a crash, the feed cannot store anything more.
          yield* tryDurablePromise((context) => crashed.harness.close(context));
          yield* Deferred.succeed(storageClosed, undefined);
        }),
        {
          openFile: () =>
            Deferred.succeed(uploading, undefined).pipe(
              Effect.andThen(Deferred.await(storageClosed)),
              Effect.andThen(Effect.die(new Error("Crashed"))),
            ),
        },
      );
      expect(before.map((message) => latest(message).content)).toEqual(["Here it is"]);

      const reopened = yield* open;
      reopened.faux.setResponses([fauxAssistantMessage("Done")]);
      // In a new recording, which has forgotten the nonces of earlier posts.
      const after = yield* showChannel(
        reopened,
        tryDurablePromise((context) => reopened.root.waitForIdle(context)),
      );
      expect(after.map((message) => latest(message).content)).toEqual([TOOL_POST, "Done"]);
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("adds reactions in order, and tells the model which failed", () =>
    Effect.gen(function* () {
      const recording = recordingChannel();
      const conversation = yield* openConversation({ maxRetries: 0 });
      const call = (...emojis: string[]) =>
        fauxToolCall("discord_react", { messageId: "1", emojis, terminate: false });
      let results: unknown;
      yield* showChannel(
        conversation,
        conversation.converse([
          fauxAssistantMessage(
            [
              fauxText("Vote"),
              call("1️⃣", "🎉"),
              call("<:wave:12345678901234567>"),
              fauxToolCall("bash", {}),
              call("👍"),
              fauxToolCall("bash", {}),
            ],
            {
              stopReason: "toolUse",
            },
          ),
          ({ messages }) => {
            results = messages.slice(-5);
            return fauxAssistantMessage("Done");
          },
        ]),
        { recording },
      );

      expect(recording.reactions).toEqual([
        { emoji: "1️⃣", below: 1 },
        { emoji: "wave:12345678901234567", below: 1 },
        { emoji: "👍", below: 2 },
      ]);
      // The text, one tools card for both calls, and the answer.
      expect(recording.shown).toHaveLength(3);
      expect(JSON.stringify(results)).toContain("🎉: Reaction blocked");
    }).pipe(Effect.scoped),
  );

  it.effect("shows a schedule's card, then what it scheduled", () =>
    Effect.gen(function* () {
      const recording = recordingChannel();
      const conversation = yield* openConversation({
        maxRetries: 0,
        // Settles once its running card is posted.
        createSchedule: () => recording.awaitShown(isComponentCard),
      });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([
          fauxAssistantMessage([fauxToolCall("create_schedule", { description: SCHEDULE })], {
            stopReason: "toolUse",
          }),
          fauxAssistantMessage("Done"),
        ]),
        { recording },
      );

      const [card] = shown.filter(isComponentCard);
      const titles = card.revisions.map((revision) => cardTexts(revision)[0]);
      expect(titles[0]).toContain("Creating schedule");
      expect(titles.at(-1)).toContain("Schedule created");
      const details = cardTexts(latest(card)).join("\n");
      expect(details).toContain(SCHEDULE);
      // Only the result's details carry the timing.
      expect(details).toContain("Once at");
    }).pipe(Effect.scoped),
  );

  it.effect("edits a card whose failed post reached the channel anyway", () =>
    Effect.gen(function* () {
      const recording = recordingChannel({
        losesResponse: (body) => body.components !== undefined,
      });
      const conversation = yield* openConversation({
        maxRetries: 0,
        // Settles once its running card is posted.
        bash: () => recording.awaitShown(isComponentCard),
      });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([toolRound("bash"), fauxAssistantMessage("Done")]),
        { recording },
      );

      const toolCards = shown.filter(isComponentCard);
      expect(toolCards).toHaveLength(1);
      expect(toolRows(toolCards[0])).toEqual([expect.stringContaining("✅")]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows what follows a post the channel refuses", () =>
    Effect.gen(function* () {
      const recording = recordingChannel({ refuses: (body) => body.content === "Refused" });
      const conversation = yield* openConversation({ maxRetries: 0 });
      const shown = yield* showChannel(
        conversation,
        Effect.gen(function* () {
          yield* conversation.converse([fauxAssistantMessage("Refused")]);
          yield* conversation.converse([fauxAssistantMessage("Shown")]);
        }),
        { recording },
      );

      expect(shown.map((message) => latest(message).content)).toEqual(["Shown"]);
    }).pipe(Effect.scoped),
  );

  it.effect("edits a card posted just before a crash once the channel reattaches", () =>
    Effect.gen(function* () {
      const respond = Promise.withResolvers<void>();
      const recording = recordingChannel({
        delaysResponse: (body) => (body.components === undefined ? undefined : respond.promise),
      });
      const bash = Promise.withResolvers<void>();
      const conversation = yield* openConversation({ maxRetries: 0, bash: () => bash.promise });
      const converse = yield* Effect.forkScoped(
        conversation.converse([toolRound("bash"), fauxAssistantMessage("Done")]),
      );
      let stored: FeedState | undefined;
      yield* showChannel(
        conversation,
        Effect.gen(function* () {
          yield* Effect.promise(() => recording.awaitShown(isComponentCard));
          // What a crash before the post's response leaves stored.
          stored = yield* tryDurablePromise((context) =>
            conversation.harness.snapshot(FeedDoc, conversation.root.id, context),
          );
          respond.resolve();
        }),
        { recording },
      );
      bash.resolve();
      yield* Fiber.join(converse);
      yield* tryDurablePromise((context) =>
        conversation.root.commit(async (tx) => {
          writeState(await tx.doc(FeedDoc, conversation.root.id), stored ?? { items: [] });
        }, context),
      );
      const shown = yield* showChannel(conversation, Effect.void, { recording });

      const toolCards = shown.filter(isComponentCard);
      expect(toolCards).toHaveLength(1);
      expect(toolRows(toolCards[0])).toEqual([expect.stringContaining("✅")]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps tool rounds in one tools card when their thinking is hidden", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      const thinkingRound = () =>
        fauxAssistantMessage([fauxThinking("Planning"), fauxToolCall("bash", {})], {
          stopReason: "toolUse",
        });
      const shown = yield* showChannel(
        conversation,
        conversation.converse([thinkingRound(), thinkingRound(), fauxAssistantMessage("Done")]),
      );

      const toolCards = shown.filter(isComponentCard);
      expect(toolCards).toHaveLength(1);
      expect(toolRows(toolCards[0])).toHaveLength(2);
      expect(toolsLabel(toolCards[0])).toBe("🛠️ Tools (2/2)");
    }).pipe(Effect.scoped),
  );

  it.effect("shows a compaction's card, then settles it with its outcome", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0, keepRecentTokens: 1 });
      yield* conversation.converse([fauxAssistantMessage("First")]);
      const recording = recordingChannel();
      // The summary waits until the channel shows the running compaction's card.
      conversation.faux.setResponses([
        () =>
          recording
            .awaitShown((message) => embedOf(message) !== undefined)
            .then(() => fauxAssistantMessage("Summary")),
      ]);
      const shown = yield* showChannel(
        conversation,
        tryDurablePromise(async (context) => {
          const compaction = await conversation.root.compact(undefined, context);
          await conversation.harness.waitForTask(compaction, context);
        }),
        { recording },
      );

      expect(shown).toHaveLength(1);
      expect(shown[0].revisions.map((revision) => revision.embeds?.[0]?.color)).toEqual([
        EMBED_COLOR.pending,
        EMBED_COLOR.success,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("resumes after what it showed when the channel reattaches", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      yield* showChannel(
        conversation,
        conversation.converse([toolRound("bash"), fauxAssistantMessage("First")]),
      );
      const hasUnshown = ChannelFeed.hasUnshown(conversation.harness, conversation.root);
      expect(yield* hasUnshown).toBe(false);
      yield* conversation.converse([fauxAssistantMessage("Second")]);
      expect(yield* hasUnshown).toBe(true);
      const shown = yield* showChannel(conversation, Effect.void);

      expect(shown.map((message) => latest(message).content)).toEqual(["Second"]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows everything said while it was detached, however much", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      yield* showChannel(conversation, Effect.void);
      // More entries than the conversation's watch starts with.
      const answers = Array.from({ length: 60 }, (_, index) => `Answer ${index + 1}`);
      for (const answer of answers) {
        yield* conversation.converse([fauxAssistantMessage(answer)]);
      }
      const shown = yield* showChannel(conversation, Effect.void);

      expect(shown.map((message) => latest(message).content)).toEqual(answers);
    }).pipe(Effect.scoped),
  );

  it.effect("settles the card of a compaction that failed while it was detached", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0, keepRecentTokens: 1 });
      yield* conversation.converse([fauxAssistantMessage("First")]);
      const summary = Promise.withResolvers<typeof SERVICE_UNAVAILABLE>();
      conversation.faux.setResponses([() => summary.promise]);
      const compaction = yield* tryDurablePromise((context) =>
        conversation.root.compact(undefined, context),
      );
      const recording = recordingChannel();
      yield* showChannel(conversation, Effect.void, { recording });
      summary.resolve(SERVICE_UNAVAILABLE);
      yield* tryDurablePromise((context) => conversation.harness.waitForTask(compaction, context));
      // It adds no entry to the conversation.
      const hasUnshown = ChannelFeed.hasUnshown(conversation.harness, conversation.root);
      expect(yield* hasUnshown).toBe(true);
      const shown = yield* showChannel(conversation, Effect.void, { recording });

      expect(shown.map((message) => embedOf(message)?.color)).toEqual([EMBED_COLOR.danger]);
      expect(yield* hasUnshown).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("stores only what it has yet to finish showing", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 1 });
      yield* showChannel(
        conversation,
        Effect.gen(function* () {
          yield* conversation.converse([toolRound("bash"), fauxAssistantMessage("First")]);
          yield* conversation.converse([SERVICE_UNAVAILABLE, fauxAssistantMessage("Second")]);
        }),
      );
      const stored = yield* tryDurablePromise((context) =>
        conversation.harness.snapshot(FeedDoc, conversation.root.id, context),
      );

      expect(stored?.items).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live("shows what it stored without showing as soon as it reattaches", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      // As left by a final pass that timed out.
      yield* tryDurablePromise((context) =>
        conversation.root.commit(async (tx) => {
          const doc = await tx.doc(FeedDoc, conversation.root.id);
          doc.items = [
            {
              key: "answer:stored",
              revision: 1,
              shown: 0,
              view: { type: "answer", blocks: [{ type: "text", text: "Stored" }] },
            },
          ];
        }, context),
      );
      const recording = recordingChannel();
      yield* showChannel(
        conversation,
        Effect.promise(() =>
          recording.awaitShown((message) => latest(message).content === "Stored"),
        ).pipe(Effect.timeout("2 seconds")),
        { recording },
      );
    }).pipe(Effect.scoped),
  );

  it.live("shows output while the conversation is shown", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      const recording = recordingChannel();
      yield* showChannel(
        conversation,
        conversation
          .converse([fauxAssistantMessage("Hello")])
          .pipe(
            Effect.andThen(
              Effect.promise(() =>
                recording.awaitShown((message) => latest(message).content === "Hello"),
              ),
            ),
            Effect.timeout("2 seconds"),
          ),
        { recording },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("says that a run was cut off when the session cannot be saved", () =>
    Effect.gen(function* () {
      const storage = new MemoryStorage();
      const bash = async () => {
        storage.commit = () => Promise.reject(new Error("Disk full"));
      };
      const conversation = yield* openConversation({ maxRetries: 0, bash, storage });
      const recording = recordingChannel();
      const isNotice = (message: Shown) => embedOf(message) !== undefined;
      const shown = yield* showChannel(
        conversation,
        conversation
          .converse([toolRound("bash")])
          .pipe(
            Effect.ignore,
            Effect.andThen(Effect.promise(() => recording.awaitShown(isNotice))),
          ),
        { recording },
      );

      expect(shown.filter(isNotice)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("does not show the history after it first failed to attach", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      yield* conversation.converse([fauxAssistantMessage("First")]);
      vi.spyOn(conversation.harness, "observeConversation").mockRejectedValueOnce(
        new Error("Closed"),
      );
      const failed = yield* Effect.exit(showChannel(conversation, Effect.void));
      const shown = yield* showChannel(conversation, Effect.void);

      expect(failed._tag).toBe("Failure");
      expect(shown).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not report a failure from before the channel first attached", () =>
    Effect.gen(function* () {
      const conversation = yield* openConversation({ maxRetries: 0 });
      yield* conversation.converse([SERVICE_UNAVAILABLE]);
      const shown = yield* showChannel(conversation, Effect.void);

      expect(shown).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
