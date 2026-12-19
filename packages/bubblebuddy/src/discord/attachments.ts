import { NodeStream } from "@effect/platform-node";
import { type AttachmentPayload, GuildPremiumTier, type GuildTextBasedChannel } from "discord.js";
import { Effect, Ref, Stream } from "effect";
import { GuestPath } from "incus-api";

import { AgentToolError } from "../pi/effect-tool.ts";
import { SessionContainer } from "../session/session-container.ts";

const getGuildUploadLimit = (premiumTier: GuildPremiumTier): bigint => {
  if (premiumTier >= GuildPremiumTier.Tier3) return 100_000_000n; // 100 MB
  if (premiumTier >= GuildPremiumTier.Tier2) return 50_000_000n; // 50 MB
  return 10_485_760n; // 10 MiB
};

/** Opens a file in the session's container to upload it to `channel`, for as long as the scope. */
export const openAttachment = Effect.fnUntraced(function* (
  channel: GuildTextBasedChannel,
  inputPath: string,
) {
  const sessionContainer = yield* SessionContainer.Service;
  const guestPath = yield* GuestPath.Service;
  const rawPath = inputPath.trim();
  if (rawPath.length === 0) {
    return yield* new AgentToolError({ message: "File path must not be empty." });
  }
  const filePath = yield* guestPath.resolve(sessionContainer.cwd, rawPath);
  const limit = getGuildUploadLimit(channel.guild.premiumTier);
  const container = yield* sessionContainer.get;
  const file = yield* container.files.readFile(filePath);
  if (file.size !== undefined && file.size > limit) {
    return yield* new AgentToolError({
      message: `File size ${file.size} exceeds this server's upload limit of ${limit} bytes.`,
    });
  }

  const bytesRead = yield* Ref.make(0n);
  const limited = file.bytes.pipe(
    Stream.tap((chunk) =>
      Ref.updateAndGet(bytesRead, (size) => size + BigInt(chunk.byteLength)).pipe(
        Effect.flatMap((size) =>
          size > limit
            ? Effect.fail(
                new AgentToolError({
                  message: `File exceeds this server's upload limit of ${limit} bytes.`,
                }),
              )
            : Effect.void,
        ),
      ),
    ),
  );
  const readable = yield* NodeStream.toReadable(limited);
  yield* Effect.addFinalizer(() => Effect.sync(() => readable.destroy()));

  return {
    attachment: readable,
    name: guestPath.path.basename(filePath),
  } satisfies AttachmentPayload;
});
