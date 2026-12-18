import { Routes, type GuildTextBasedChannel } from "discord.js";
import { Cause, Effect, FiberHandle, Schedule, type Scope, Semaphore } from "effect";

import { tryDiscordJsPromise } from "./utils.ts";

export interface TypingIndicator {
  readonly activate: Effect.Effect<void>;
  /** Stops the indicator, without waiting for a request underway. */
  readonly deactivate: Effect.Effect<void>;
  /**
   * Posts a message, which clears the indicator in Discord. No request is made meanwhile, and one underway is
   * waited for first: a request that reaches Discord after the message would leave the indicator showing.
   */
  readonly endWith: <A, E, R>(post: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

interface CreateTypingIndicatorInput {
  readonly channel: GuildTextBasedChannel;
}

const SEND_TYPING_TIMEOUT_MS = 3000;
const TYPING_INDICATOR_PULSE_INTERVAL_MS = 7000;

export const createTypingIndicator = (
  input: CreateTypingIndicatorInput,
): Effect.Effect<TypingIndicator, never, Scope.Scope> =>
  Effect.gen(function* () {
    const handle = yield* FiberHandle.make<void>();
    /** Held during a request. */
    const requesting = yield* Semaphore.make(1);

    const sendTyping = tryDiscordJsPromise((signal) =>
      input.channel.client.rest.post(Routes.channelTyping(input.channel.id), { signal }),
    ).pipe(
      Effect.timeout(SEND_TYPING_TIMEOUT_MS),
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Typing indicator send failed", cause),
      ),
      Effect.annotateLogs({ channelId: input.channel.id }),
      Effect.withSpan("TypingIndicator.sendTyping", {
        root: true,
        attributes: { channelId: input.channel.id },
      }),
      Effect.ignore(),
    );

    // A request is not cut off: Discord may already have it.
    const run = requesting
      .withPermit(Effect.uninterruptible(sendTyping))
      .pipe(Effect.repeat(Schedule.fixed(TYPING_INDICATOR_PULSE_INTERVAL_MS)), Effect.asVoid);

    let isActive = false;
    const activate = Effect.suspend(() => {
      if (isActive) return Effect.void;
      isActive = true;
      return FiberHandle.run(handle, run).pipe(Effect.asVoid);
    });

    // Replaces the running fiber, as clearing the handle would wait for it.
    const deactivate = Effect.suspend(() => {
      isActive = false;
      return FiberHandle.run(handle, Effect.void).pipe(Effect.asVoid);
    });

    const endWith: TypingIndicator["endWith"] = (post) =>
      requesting.withPermit(Effect.tap(post, () => deactivate));

    return {
      activate,
      deactivate,
      endWith,
    };
  });
