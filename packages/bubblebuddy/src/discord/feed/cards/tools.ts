import {
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  TextDisplayBuilder,
} from "discord.js";

import { inlineCode } from "../../../shared/markdown.ts";
import { EMBED_COLOR } from "../../utils.ts";
import { isRowFinal, type ToolRow } from "../state.ts";

const TOOL_STATUS_EMOJI = {
  running: "⏳",
  success: "✅",
  error: "❌",
} as const;

/** The most characters a row takes. */
const ROW_LIMIT = 200;

/** The most rows a card holds: 20 rows of 200 characters fill Discord's 4,000-character limit on a message's text. */
export const MAX_ROWS = 20;

const formatRow = (row: ToolRow): string => {
  const heading = `${TOOL_STATUS_EMOJI[row.phase]} **${row.toolName}**`;
  if (row.description === undefined) return heading;
  return `${heading}\n${inlineCode(row.description, ROW_LIMIT - heading.length - 1)}`;
};

const label = (rows: readonly ToolRow[]): string => {
  const finished = rows.filter(isRowFinal).length;
  const progress = `🛠️ Tools (${finished}/${rows.length})`;
  return finished < rows.length ? `${progress} ${TOOL_STATUS_EMOJI.running}` : progress;
};

export const create = (rows: readonly ToolRow[]): ContainerBuilder =>
  new ContainerBuilder()
    .setAccentColor(EMBED_COLOR.neutral)
    .addCollapsibleComponents(
      new CollapsibleBuilder().addItems(
        new CollapsibleItemBuilder()
          .setLabel(label(rows))
          .addTextDisplayComponents(
            rows.map((row) => new TextDisplayBuilder().setContent(formatRow(row))),
          ),
      ),
    );

export * as ToolsCard from "./tools.ts";
