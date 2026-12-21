import { truncate } from "./text.ts";

const longestBacktickRun = (value: string): number =>
  Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));

const wrapInBackticks = (value: string): string => {
  const delimiter = "`".repeat(longestBacktickRun(value) + 1);
  const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${delimiter}${pad}${value}${pad}${delimiter}`;
};

/** `value` as inline code, cut short if needed to fit in `limit` characters. */
export const inlineCode = (value: string, limit = Infinity): string => {
  const whole = wrapInBackticks(value);
  if (whole.length <= limit) return whole;
  // The backticks around the text depend on the runs of backticks inside it, which a cut can shorten.
  for (let length = Math.min(value.length, limit) - 1; length > 1; length--) {
    const cut = wrapInBackticks(truncate(value, length));
    if (cut.length <= limit) return cut;
  }
  return wrapInBackticks("…");
};
