import { afterEach, beforeEach, describe, it } from "vitest";
import {
  cleanupTestDir,
  compareOutputs,
  createTestDir,
  setupFiles,
} from "./fixture-runner.js";

const FILES = { "list.txt": "a\nb\n", "empty.txt": "" };

describe("read/mapfile with redirected stdin - Real Bash Comparison", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await createTestDir();
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  describe("empty redirect is EOF, not the loop stdin", () => {
    it("read < empty file", async () => {
      const env = await setupFiles(testDir, FILES);
      await compareOutputs(
        env,
        testDir,
        'while read l; do read x < empty.txt; echo "l=$l x=$x rc=$?"; done < list.txt',
      );
    });

    it("read -n < empty file", async () => {
      const env = await setupFiles(testDir, FILES);
      await compareOutputs(
        env,
        testDir,
        'while read l; do read -n 2 x < empty.txt; echo "l=$l x=$x rc=$?"; done < list.txt',
      );
    });

    it("read -N < empty file", async () => {
      const env = await setupFiles(testDir, FILES);
      await compareOutputs(
        env,
        testDir,
        'while read l; do read -N 2 x < empty.txt; echo "l=$l x=$x rc=$?"; done < list.txt',
      );
    });

    it("read from an empty pipe", async () => {
      const env = await setupFiles(testDir, FILES);
      await compareOutputs(
        env,
        testDir,
        "while read l; do printf '' | { read x; echo \"l=$l x=$x rc=$?\"; }; done < list.txt",
      );
    });

    it("mapfile from an empty process substitution", async () => {
      const env = await setupFiles(testDir, FILES);
      await compareOutputs(
        env,
        testDir,
        'while read l; do mapfile -t a < <(find . -name nomatch); echo "l=$l n=${#a[@]}"; done < list.txt',
      );
    });

    it("readarray < empty file", async () => {
      const env = await setupFiles(testDir, FILES);
      await compareOutputs(
        env,
        testDir,
        'while read l; do readarray a < empty.txt; echo "l=$l n=${#a[@]}"; done < list.txt',
      );
    });
  });

  describe("<&0 still reads the enclosing stdin", () => {
    it("read <&0 in a loop fed by a file", async () => {
      const env = await setupFiles(testDir, { "list.txt": "a\nb\nc\n" });
      await compareOutputs(
        env,
        testDir,
        'while read l; do read x <&0; echo "l=$l x=$x"; done < list.txt',
      );
    });

    it("read <&0 in a loop fed by a pipe", async () => {
      const env = await setupFiles(testDir, {});
      await compareOutputs(
        env,
        testDir,
        "printf 'a\\nb\\nc\\n' | while read l; do read x <&0; echo \"l=$l x=$x\"; done",
      );
    });
  });
});
