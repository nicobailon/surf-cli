import { describe, expect, it } from "vitest";

const { parseDocument, readHtml } = require("../../native/html-read.cjs");

describe("html-read", () => {
  it("reads the text of a page nested deeper than the call stack", () => {
    const depth = 20_000;
    const doc = parseDocument(
      `${"<div>".repeat(depth)}<p class="price">12</p>${"</div>".repeat(depth)}`,
    );
    expect(readHtml(doc)).toBe("12");
    expect(readHtml(doc, { records: ".price" })).toEqual(["12"]);
  });
});
