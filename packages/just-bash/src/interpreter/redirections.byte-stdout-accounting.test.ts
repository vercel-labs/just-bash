import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";

// `cat` and `head` return file contents as a latin1 byte string
// (`stdoutKind: "bytes"`). Output accounting must measure that string by its
// byte length, not by the UTF-8 length of its code units, or every non-ASCII
// byte is counted twice when stderr is redirected away.
const TEXT = "héllo wörld ✓\n";
const TEXT_BYTES = new TextEncoder().encode(TEXT).length;
const MISSING = "cat: /missing: No such file or directory\n";

function createBash(maxOutputSize?: number): Bash {
  return new Bash({
    files: { "/u.txt": TEXT },
    ...(maxOutputSize === undefined
      ? {}
      : { executionLimits: { maxOutputSize } }),
  });
}

describe("redirections with byte-shaped stdout and discarded stderr", () => {
  it("prints non-ASCII file content when stderr goes to /dev/null", async () => {
    const result = await createBash().exec("cat /u.txt /missing 2>/dev/null");
    expect(result.stdout).toBe(TEXT);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(1);
  });

  it("handles head with several files and a missing one", async () => {
    const result = await createBash().exec(
      "head -n1 /u.txt /missing 2>/dev/null",
    );
    expect(result.stdout).toBe(`==> /u.txt <==\n${TEXT}`);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(1);
  });

  it("handles command substitution", async () => {
    const result = await createBash().exec(
      'x=$(cat /u.txt /missing 2>/dev/null); echo "$? $x"',
    );
    expect(result.stdout).toBe(`1 ${TEXT}`);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("handles a pipeline", async () => {
    const result = await createBash().exec(
      "cat /u.txt /missing 2>/dev/null | wc -c",
    );
    expect(result.stdout).toBe(`${TEXT_BYTES}\n`);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  describe("large non-ASCII output", () => {
    // 900,000 bytes: 50,000 copies of an 18-byte line with 4 non-ASCII chars.
    const LINE = "äöü-✓-abcdef\n";
    const BIG = LINE.repeat(50_000);
    const BIG_BYTES = new TextEncoder().encode(BIG).length;
    // Discarded stderr is still charged against the output budget.
    const EXACT_LIMIT = BIG_BYTES + MISSING.length;

    function createBigBash(maxOutputSize: number): Bash {
      return new Bash({
        files: { "/big.txt": BIG },
        executionLimits: { maxOutputSize },
      });
    }

    it("succeeds when the limit equals the real byte count", async () => {
      const result = await createBigBash(EXACT_LIMIT).exec(
        "cat /big.txt /missing 2>/dev/null | wc -c",
      );
      expect(result.stdout).toBe(`${BIG_BYTES}\n`);
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    });

    it("still fails one byte below the real byte count", async () => {
      const result = await createBigBash(EXACT_LIMIT - 1).exec(
        "cat /big.txt /missing 2>/dev/null | wc -c",
      );
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/total output size exceeded/);
      expect(result.exitCode).toBe(126);
    });
  });
});
