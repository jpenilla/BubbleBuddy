import { arr, bool, obj, str } from "@earendil-works/pi-schema";
import { parseEmoji } from "discord.js";
import { Effect } from "effect";

import { AgentToolError, defineEffectTool } from "../../pi/effect-tool.ts";
import { listUsableCustomEmojis } from "../assets.ts";
import { requestFromFeed, requestOutcome } from "../feed/requests.ts";
import { DiscordToolContext } from "../tool-context.ts";

export const reactTool = defineEffectTool({
  name: "discord_react",
  description: "React to a message in the current channel.",
  parameters: obj({
    emojis: arr(
      str({
        description: "Unicode emoji or custom emoji in exact <:name:id> or <a:name:id> syntax",
      }),
      {
        minItems: 1,
        uniqueItems: true,
      },
    ),
    messageId: str({ description: "Message ID" }),
    terminate: bool({
      description: "End the turn after these reactions succeed.",
    }),
  }),
  replay: "safe",
  // Reactions show in the order they are added, also across calls.
  executionMode: "sequential",
  execute: (params, api) =>
    Effect.gen(function* () {
      const context = yield* DiscordToolContext;
      const customEmojiById = new Map(
        listUsableCustomEmojis(context).map((emoji) => [emoji.id, emoji]),
      );
      const emojis: string[] = [];
      const failures: string[] = [];

      for (const input of params.emojis) {
        const parsed = parseEmoji(input.trim());
        const emoji = parsed?.id
          ? customEmojiById.get(parsed.id)?.identifier
          : parsed?.name || undefined;
        if (emoji === undefined) failures.push(`${input}: invalid or not available`);
        else emojis.push(emoji);
      }

      if (emojis.length > 0) {
        const outcome = yield* requestOutcome(api);
        if (outcome === undefined) {
          const { messageId } = params;
          return yield* requestFromFeed(api, { type: "reactions", messageId, emojis });
        }
        if (outcome.error !== undefined) failures.push(outcome.error);
      }
      if (failures.length > 0) {
        return yield* new AgentToolError({
          message: `Failed to add reactions:\n${failures.join("\n")}`,
        });
      }
      return {
        output: [{ type: "text", text: "Reactions added." }],
        control: { terminate: params.terminate ? true : undefined },
      };
    }),
});
