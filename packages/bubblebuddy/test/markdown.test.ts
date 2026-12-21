import { describe, expect, test } from "vitest";

import { inlineCode } from "../src/shared/markdown.ts";

describe("inline code", () => {
  test("cuts its text short to fit its backticks within a limit", () => {
    expect(inlineCode("echo hi", 20)).toBe("`echo hi`");
    expect(inlineCode(`echo hi ${"`".repeat(100)}`, 20)).toBe("````echo hi ```…````");
  });
});
