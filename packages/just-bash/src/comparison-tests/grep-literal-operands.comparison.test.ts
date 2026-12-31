import { afterEach, beforeEach, describe, it } from "vitest";
import {
  cleanupTestDir,
  compareOutputs,
  createTestDir,
  setupFiles,
} from "./fixture-runner.js";

/** Fixtures are recorded with GNU grep 3.12. */
describe("grep literal file operands - Real Bash Comparison", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await createTestDir();
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  const files = {
    "a [x].txt": "needle right\n",
    "a x.txt": "needle wrong\n",
    "only [1].txt": "needle\n",
    "dir [y]/z.txt": "needle right\n",
    "dir y/z.txt": "needle wrong\n",
    "s*r.md": "needle star\n",
    "s-r.md": "needle wrong\n",
    "q?.md": "needle question\n",
    "qq.md": "needle wrong\n",
  };

  for (const command of [
    "grep needle 'a [x].txt'",
    "grep needle 'only [1].txt'",
    "grep -r needle 'dir [y]'",
    "grep -l needle a*.txt",
    "grep needle 's*r.md'",
    "grep needle 'q?.md'",
    "grep needle '*.txt' 2>&1",
    "grep needle no*.txt 2>&1",
    "set -f; grep needle a*.txt 2>&1",
  ]) {
    it(`should match ${command}`, async () => {
      const env = await setupFiles(testDir, files);
      await compareOutputs(env, testDir, command);
    });
  }
});
