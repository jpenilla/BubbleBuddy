import { InteractionContextType, SlashCommandBuilder } from "discord.js";

import { ChannelSessions } from "../../session/registry.ts";
import { tryDiscordJsPromise } from "../utils.ts";
import { createCommand, inGuildTextChannel } from "./command.ts";

const slashCommand = (name: string) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription("Discard this channel's current pi session.")
    .addBooleanOption((option) =>
      option.setName("abort").setDescription("Abort the current operation before starting fresh."),
    )
    .setContexts(InteractionContextType.Guild);

const discardSession = {
  execute: inGuildTextChannel(function* (interaction) {
    yield* tryDiscordJsPromise(() => interaction.deferReply());
    const sessions = yield* ChannelSessions.Service;
    const session = yield* sessions.get(interaction.channelId);
    if (interaction.options.getBoolean("abort") ?? false) {
      yield* session.abortAndDiscard;
      yield* tryDiscordJsPromise(() =>
        interaction.editReply("The next bot interaction in this channel will use a new session."),
      );
      return;
    }
    const result = yield* session.discard;
    if (result === "rejected-busy") {
      yield* tryDiscordJsPromise(() =>
        interaction.editReply("An operation is already in progress for this channel."),
      );
      return;
    }

    yield* tryDiscordJsPromise(() =>
      interaction.editReply("The next bot interaction in this channel will use a new session."),
    );
  }),
};

export const discardSessionCommands = ["new", "clear"].map((name) =>
  createCommand({ ...discardSession, data: slashCommand(name) }),
);
