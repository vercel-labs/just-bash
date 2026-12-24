import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

// Expected output recorded from debian:bookworm
describe("awk END after next", () => {
  const files = { "/in.txt": "one\ntwo\n" };

  it.each([
    [
      "runs all of END when the last record ended with next",
      "awk '{n++; next} END{print n; print \"done\"}' in.txt",
      "2\ndone\n",
    ],
    [
      "runs all of END when the last file ended with nextfile",
      "awk '{n++; nextfile} END{print n; print \"done\"}' in.txt",
      "1\ndone\n",
    ],
    [
      "runs a loop in END after next",
      "awk '{a[NR]=$0; next} END{for (i=1; i<=NR; i++) print i, a[i]}' in.txt",
      "1 one\n2 two\n",
    ],
  ])("%s", async (_name, command, stdout) => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(command);
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
