import { type ContainerBuilder } from "discord.js";
import { Option, Schema } from "effect";

import { collapseWhitespace, truncate } from "../../shared/text.ts";
import { ScheduleCard } from "./cards/schedule.ts";
import { type ToolResult } from "./state.ts";

/** How a tool's calls show in the channel. */
export type Display =
  /** A row in the run's tools card, described by the call's arguments. */
  | { readonly type: "row"; readonly describe?: (args: unknown) => string | undefined }
  /** Its own card: pending until the call has a result. */
  | {
      readonly type: "card";
      readonly render: (args: unknown, result: ToolResult | undefined) => ContainerBuilder;
    }
  /** The message it asks the feed to post. */
  | { readonly type: "message" }
  | { readonly type: "hidden" };

const DESCRIPTION_LIMIT = 180;

const decodeCommand = Schema.decodeUnknownOption(Schema.Struct({ command: Schema.NonEmptyString }));
const decodePath = Schema.decodeUnknownOption(Schema.Struct({ path: Schema.NonEmptyString }));

const commandRow = {
  type: "row",
  describe: (args) =>
    Option.match(decodeCommand(args), {
      onNone: () => undefined,
      onSome: ({ command }) => truncate(collapseWhitespace(command), DESCRIPTION_LIMIT),
    }),
} as const satisfies Display;

const pathRow = {
  type: "row",
  describe: (args) =>
    Option.match(decodePath(args), {
      onNone: () => undefined,
      onSome: ({ path }) => truncate(path, DESCRIPTION_LIMIT),
    }),
} as const satisfies Display;

const hidden = { type: "hidden" } as const satisfies Display;

const displays = {
  bash: commandRow,
  read: pathRow,
  write: pathRow,
  edit: pathRow,
  create_schedule: { type: "card", render: ScheduleCard.create },
  update_schedule: { type: "card", render: ScheduleCard.update },
  cancel_schedule: { type: "card", render: ScheduleCard.cancel },
  list_schedules: hidden,
  discord_send: { type: "message" },
  discord_react: hidden,
  discord_fetch_message: hidden,
  discord_list_custom_emojis: hidden,
  discord_list_stickers: hidden,
  discord_save_assets: hidden,
  discord_save_message_assets: hidden,
  stay_silent: hidden,
} as const satisfies Record<string, Display>;

type Displays = typeof displays;

/** A tool with its own card. */
export type CardTool = {
  [Name in keyof Displays]: Displays[Name] extends { readonly type: "card" } ? Name : never;
}[keyof Displays];

const byName: Readonly<Record<string, Display>> = displays;

/** Other tools, such as MCP servers', show as a plain row. */
export const forTool = (name: string): Display =>
  Object.hasOwn(byName, name) ? byName[name] : { type: "row" };

export const isCardTool = (name: string): name is CardTool => forTool(name).type === "card";

export const renderCard = (tool: CardTool, args: unknown, result: ToolResult | undefined) =>
  displays[tool].render(args, result);

export * as ToolDisplay from "./tool-display.ts";
