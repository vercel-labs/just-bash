import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { computeChanges, splitLines } from "./format.js";

describe("diff above the edit budget", () => {
  it("preserves unchanged lines between large insertions", async () => {
    const result = await new Bash().exec(
      "seq 1 1000 > a; seq -512 1512 > b; diff a b",
    );
    const before = Array.from({ length: 513 }, (_, i) => `> ${i - 512}\n`);
    const after = Array.from({ length: 512 }, (_, i) => `> ${i + 1001}\n`);
    expect(result.stdout).toBe(
      `0a1,513\n${before.join("")}1000a1514,2025\n${after.join("")}`,
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(1);
  });

  it("offsets deletions after trimming a common prefix and suffix", () => {
    const oldFile = splitLines(`start\n${"x\n".repeat(1024)}keep\ny\nend\n`);
    const newFile = splitLines("start\nkeep\nend\n");
    expect(computeChanges(oldFile, newFile, false)).toStrictEqual([
      { oldStart: 1, oldCount: 1024, newStart: 1, newCount: 0 },
      { oldStart: 1026, oldCount: 1, newStart: 2, newCount: 0 },
    ]);
  });

  it("discards partial matches when a replacement is necessary", () => {
    const oldFile = splitLines("keep\nold\n");
    const newFile = splitLines(`${"x\n".repeat(1025)}keep\nnew\n`);
    expect(computeChanges(oldFile, newFile, false)).toStrictEqual([
      { oldStart: 0, oldCount: 2, newStart: 0, newCount: 1027 },
    ]);
  });
});
