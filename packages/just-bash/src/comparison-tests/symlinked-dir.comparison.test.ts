import { afterEach, beforeEach, describe, it } from "vitest";
import {
  cleanupTestDir,
  compareOutputs,
  createTestDir,
  setupFiles,
} from "./fixture-runner.js";

describe("writes through a symlinked directory - Real Bash Comparison", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await createTestDir();
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("should change the real directory", async () => {
    const env = await setupFiles(testDir, {
      "real/f.txt": "old\n",
    });
    await compareOutputs(
      env,
      testDir,
      [
        "ln -s real lnk",
        "echo new > lnk/a.txt",
        "echo more >> lnk/a.txt",
        "mkdir lnk/sub",
        "touch lnk/t.txt",
        "cp lnk/f.txt lnk/copy.txt",
        "mv lnk/copy.txt lnk/moved.txt",
        "rm lnk/f.txt",
        "ls real",
        "cat real/a.txt",
      ].join("; "),
    );
  });

  it("should follow a link through another link and a link to the parent", async () => {
    const env = await setupFiles(testDir, {
      "real/dir/f.txt": "old\n",
      "sub/.keep": "",
    });
    await compareOutputs(
      env,
      testDir,
      [
        "ln -s real alias",
        "ln -s alias/dir chain",
        "ln -s .. sub/up",
        "echo new > chain/a.txt",
        "cat chain/f.txt",
        "ls chain",
        "echo x > sub/up/x.txt",
        "ls real/dir",
        "cat x.txt",
      ].join("; "),
    );
  });

  it("copies a directory into a symlinked directory", async () => {
    const env = await setupFiles(testDir, {
      "src/nested/file": "copy\n",
      "dest/.keep": "",
    });
    await compareOutputs(
      env,
      testDir,
      "ln -s dest alias; cp -r src alias; cat dest/src/nested/file; ls dest/src",
    );
  });

  it("does not merge a moved directory through a symlink", async () => {
    const env = await setupFiles(testDir, {
      "src/file": "source\n",
      "dest/src/file": "keep\n",
    });
    await compareOutputs(
      env,
      testDir,
      "ln -s dest alias; mv src alias 2>/dev/null && echo moved || echo refused; cat src/file dest/src/file",
    );
  });

  it("does not create a dangling symlink's directory target", async () => {
    const env = await setupFiles(testDir, { "src/file": "source\n" });
    await compareOutputs(
      env,
      testDir,
      [
        "ln -s missing alias",
        "mkdir -p alias 2>/dev/null && echo created || echo refused",
        "cp -r src alias 2>/dev/null && echo copied || echo refused",
        "readlink alias",
        "cat src/file",
      ].join("; "),
    );
  });
});
