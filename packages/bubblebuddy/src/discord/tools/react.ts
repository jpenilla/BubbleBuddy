import { arr, bool, obj, str } from "@earendil-works/pi-schema";
import { Effect } from "effect";

import { AgentToolError, defineEffectTool } from "../../pi/effect-tool.ts";
import { requestFromFeed, requestOutcome } from "../feed/requests.ts";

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
      const { messageId, emojis, terminate } = params;
      const outcome = yield* requestOutcome(api);
      if (outcome === undefined) {
        return yield* requestFromFeed(api, { type: "reactions", messageId, emojis });
      }
      if (outcome.error !== undefined) {
        return yield* new AgentToolError({
          message: `Failed to add reactions:\n${outcome.error}`,
        });
      }
      return {
        output: [{ type: "text", text: "Reactions added." }],
        control: { terminate: terminate ? true : undefined },
      };
    }),
});
