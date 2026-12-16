import { afterEach, beforeEach, describe, it } from "vitest";
import {
  cleanupTestDir,
  compareOutputs,
  createTestDir,
  setupFiles,
} from "./fixture-runner.js";

describe("read/mapfile UTF-8 input - Real Bash Comparison", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await createTestDir();
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("read from a here-string", async () => {
    const env = await setupFiles(testDir, {});
    await compareOutputs(
      env,
      testDir,
      [
        'read x <<< "héllo wörld"',
        'echo "[$x]"',
        'printf "%s" "$x" > out.txt',
        '[ "$(cat out.txt)" = "héllo wörld" ] && echo same',
      ].join("\n"),
    );
  });

  it("read from a file, with IFS splitting", async () => {
    const env = await setupFiles(testDir, { "in.txt": "ünï cödé ☃\n" });
    await compareOutputs(
      env,
      testDir,
      'read a b < in.txt; echo "a=[$a] b=[$b]"',
    );
  });

  it("read from a pipe", async () => {
    const env = await setupFiles(testDir, {});
    await compareOutputs(
      env,
      testDir,
      'printf \'naïve\\ncafé\\n\' | while read l; do echo "[$l]"; [ "$l" = café ] && echo match; done',
    );
  });

  it("read -d from a file", async () => {
    const env = await setupFiles(testDir, { "in.txt": "αβ:γδ" });
    await compareOutputs(env, testDir, 'read -d : x < in.txt; echo "[$x]"');
  });

  it("mapfile from a file", async () => {
    const env = await setupFiles(testDir, { "in.txt": "héllo\nwörld\n" });
    await compareOutputs(
      env,
      testDir,
      'mapfile -t a < in.txt; echo "[${a[0]}] [${a[1]}]"; [ "${a[1]}" = wörld ] && echo match',
    );
  });

  it("mapfile from a pipe", async () => {
    const env = await setupFiles(testDir, {});
    await compareOutputs(
      env,
      testDir,
      "printf '日本\\n語\\n' | { mapfile -t a; echo \"${#a[@]} [${a[0]}] [${a[1]}]\"; }",
    );
  });
});
