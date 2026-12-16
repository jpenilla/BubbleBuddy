import { Routes, type GuildTextBasedChannel } from "discord.js";
import { Cause, Effect, FiberHandle, Schedule, type Scope, Semaphore } from "effect";

import { tryDiscordJsPromise } from "./utils.ts";

export interface TypingIndicator {
  readonly activate: Effect.Effect<void>;
  /** Stops the indicator, settled. */
  readonly deactivate: Effect.Effect<void>;
  /** Waits for a request underway: a message that overtakes it would leave the indicator showing. */
  readonly settle: Effect.Effect<void>;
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

    const run = requesting
      .withPermit(sendTyping)
      .pipe(Effect.repeat(Schedule.fixed(TYPING_INDICATOR_PULSE_INTERVAL_MS)), Effect.asVoid);

    const activate = FiberHandle.run(handle, run, { onlyIfMissing: true }).pipe(Effect.asVoid);

    const deactivate = requesting.withPermit(FiberHandle.clear(handle));

    const settle = requesting.withPermit(Effect.void);

    return {
      activate,
      deactivate,
      settle,
    };
  });
