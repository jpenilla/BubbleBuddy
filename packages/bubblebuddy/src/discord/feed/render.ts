import {
  type AttachmentPayload,
  type ContainerBuilder,
  type EmbedBuilder,
  type MessageCreateOptions,
  type MessageEditOptions,
  type MessageMentionOptions,
  MessageFlags,
} from "discord.js";

import { splitDiscordMessage, splitThinkingStatus } from "../response-formatting.ts";
import { CompactionCard } from "./cards/compaction.ts";
import { RunCard } from "./cards/run.ts";
import { ToolsCard } from "./cards/tools.ts";
import { type MessageRequest } from "./requests.ts";
import { type CardView, type Notice, type PostsView } from "./state.ts";
import { ToolDisplay } from "./tool-display.ts";

/** A card's message: posted once, then edited. */
interface Card {
  readonly post: MessageCreateOptions;
  readonly edit: MessageEditOptions;
}

const embedCard = (embed: EmbedBuilder): Card => ({
  post: { embeds: [embed] },
  edit: { embeds: [embed] },
});

const componentCard = (container: ContainerBuilder): Card => ({
  post: { flags: MessageFlags.IsComponentsV2, components: [container] },
  edit: { components: [container] },
});

const noticeEmbed = (notice: Notice): EmbedBuilder => {
  switch (notice.type) {
    case "aborted":
      return RunCard.aborted();
    case "truncated":
      return RunCard.truncated();
    case "failure":
      return notice.reason === "model_error"
        ? RunCard.modelError(notice.message)
        : RunCard.failed(notice.message);
  }
};

/** A tool's message; the first part has the reply, stickers and files. */
export const renderMessage = (
  { content = "", reply, stickers }: MessageRequest,
  files: AttachmentPayload[],
): MessageCreateOptions[] => {
  const [first, ...rest] = splitDiscordMessage(content);
  const allowedMentions: MessageMentionOptions | undefined =
    reply?.ping === false
      ? { parse: ["users", "roles", "everyone"], repliedUser: false }
      : undefined;
  return [
    {
      content: first,
      stickers,
      files,
      allowedMentions,
      ...(reply === undefined
        ? {}
        : { reply: { messageReference: reply.messageId, failIfNotExists: true } }),
    },
    ...rest.map((part) => ({ content: part, allowedMentions })),
  ];
};

export const renderPosts = (view: PostsView): MessageCreateOptions[] => {
  switch (view.type) {
    case "answer":
      return view.blocks.flatMap((block) =>
        (block.type === "text"
          ? splitDiscordMessage(block.text)
          : splitThinkingStatus(block.text)
        ).map((content) => ({ content })),
      );
    case "notice":
      return [{ embeds: [noticeEmbed(view.notice)] }];
  }
};

export const renderCard = (view: CardView): Card => {
  switch (view.type) {
    case "toolGroup":
      return componentCard(ToolsCard.create(view.rows));
    case "toolCard":
      return componentCard(ToolDisplay.renderCard(view.toolName, view.arguments, view.result));
    case "retry":
      return embedCard(RunCard.retry(view.status));
    case "compaction":
      return embedCard(CompactionCard.create(view.status));
  }
};
