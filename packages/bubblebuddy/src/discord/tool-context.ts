import { type GuildTextBasedChannel } from "discord.js";
import { Context } from "effect";

export class DiscordToolContext extends Context.Service<
  DiscordToolContext,
  {
    readonly channel: GuildTextBasedChannel;
  }
>()("bubblebuddy/discord/DiscordToolContext") {}
