import { type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { type GuildTextBasedChannel } from "discord.js";
import { Effect } from "effect";

import { AgentToolError, defineEffectTool } from "../../pi/effect-tool.ts";
import { DISCORD_SAFE_MESSAGE_LIMIT } from "../../shared/constants.ts";
import { listUsableStickers } from "../assets.ts";
import { requestFromFeed, requestOutcome } from "../feed/requests.ts";
import { DiscordToolContext } from "../tool-context.ts";

const MAX_STICKERS = 3;
const MAX_FILES = 10;

const sentResult = (terminate: boolean): ToolExecutionResult => ({
  output: [{ type: "text", text: "Sent message." }],
  control: { terminate: terminate ? true : undefined },
});

type FileSendParams = { readonly filePaths?: string[] };

export const makeSendTool = Effect.fn("makeSendTool")(function* (options: {
  readonly enableAgenticWorkspace: boolean;
}) {
  const enableFiles = options.enableAgenticWorkspace;
  return yield* defineEffectTool({
    name: "discord_send",
    description: enableFiles
      ? "Send a message with a reply reference, stickers, or file attachments. Requires at least one of replyTo, stickerIds, or filePaths."
      : "Send a message with a reply reference or stickers. Requires at least one of replyTo or stickerIds.",
    parameters: obj({
      content: opt(
        str({
          description: enableFiles
            ? "Message text; required unless sending stickers or files"
            : "Message text; required unless sending stickers",
        }),
      ),
      replyTo: opt(str({ description: "ID of the message to reply to" })),
      ping: opt(
        bool({
          description:
            "Notify the author of the replied-to message (default true; only applies with replyTo). Explicit mentions in content are unaffected.",
        }),
      ),
      stickerIds: opt(
        arr(str(), {
          minItems: 1,
          maxItems: MAX_STICKERS,
          description: `Sticker IDs (up to ${MAX_STICKERS})`,
        }),
      ),
      terminate: bool({
        description: "End the turn after this send succeeds.",
      }),
      ...(enableFiles
        ? {
            filePaths: opt(
              arr(str(), {
                minItems: 1,
                maxItems: MAX_FILES,
                description: `Paths of files in the container to upload (up to ${MAX_FILES}); may be absolute or relative to /workspace`,
              }),
            ),
          }
        : {}),
    }),
    replay: "safe",
    executionMode: "sequential",
    execute: (params, api) =>
      Effect.gen(function* () {
        const context = yield* DiscordToolContext;
        const { content, replyTo, ping, stickerIds, terminate } = params;
        const outcome = yield* requestOutcome(api);
        if (outcome?.error !== undefined) {
          return yield* new AgentToolError({ message: outcome.error });
        }
        if (outcome !== undefined) return sentResult(terminate);

        const filePaths = enableFiles ? (params as FileSendParams).filePaths : undefined;
        const hasAttachments =
          (stickerIds !== undefined && stickerIds.length > 0) ||
          (filePaths !== undefined && filePaths.length > 0);

        if (replyTo === undefined && !hasAttachments) {
          return yield* new AgentToolError({
            message: enableFiles
              ? "discord_send requires at least one of replyTo, stickerIds, or filePaths. Use ordinary response text for normal messages."
              : "discord_send requires at least one of replyTo or stickerIds. Use ordinary response text for normal messages.",
          });
        }
        if (ping !== undefined && replyTo === undefined) {
          return yield* new AgentToolError({
            message: "ping only applies when replyTo is set.",
          });
        }
        if (
          hasAttachments &&
          content !== undefined &&
          content.length > DISCORD_SAFE_MESSAGE_LIMIT
        ) {
          return yield* new AgentToolError({
            message: `Message text is ${content.length} characters; keep it within ${DISCORD_SAFE_MESSAGE_LIMIT} characters when sending stickers or files. Send long text in your normal response instead.`,
          });
        }

        if (!hasAttachments) {
          if (content === undefined || content.trim().length === 0) {
            return yield* new AgentToolError({
              message: "content is required unless sending stickers or files.",
            });
          }
        }

        return yield* requestFromFeed(api, {
          type: "message",
          ...(content === undefined ? {} : { content }),
          ...(replyTo === undefined ? {} : { reply: { messageId: replyTo, ping: ping ?? true } }),
          ...(stickerIds === undefined
            ? {}
            : { stickers: yield* resolveStickers(context, stickerIds) }),
          ...(filePaths === undefined ? {} : { files: filePaths }),
        });
      }),
  });
});

const resolveStickers = (
  context: { channel: GuildTextBasedChannel },
  stickerIds: readonly string[],
) =>
  Effect.gen(function* () {
    const stickers = yield* listUsableStickers(context);
    const resolved: string[] = [];
    const missing: string[] = [];
    for (const id of stickerIds) {
      if (stickers.some(({ sticker }) => sticker.id === id)) {
        resolved.push(id);
      } else {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      return yield* new AgentToolError({
        message: `Sticker(s) not available here: ${missing.join(", ")}.`,
      });
    }
    return resolved;
  });
