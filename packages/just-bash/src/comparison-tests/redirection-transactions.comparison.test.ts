import { afterEach, beforeEach, describe, it } from "vitest";
import {
  cleanupTestDir,
  compareOutputs,
  createTestDir,
  setupFiles,
} from "./fixture-runner.js";

describe("redirection transactions - Real Bash Comparison", () => {
  let testDirectory: string;

  beforeEach(async () => {
    testDirectory = await createTestDir();
  });

  afterEach(async () => {
    await cleanupTestDir(testDirectory);
  });

  it("applies redirects introduced by alias expansion", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      "shopt -s expand_aliases; alias routed=': >alias.txt'; eval routed; echo after; test -f alias.txt && echo exists; test ! -s alias.txt && echo empty",
    );
  });

  it("selects exec policy from an expanded command name", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      "exec 3>&1; runner=exec; $runner >out.txt; echo after; cat out.txt >&3",
    );
  });

  it("persists stdout and stderr for exec >&file", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      "exec >&all.txt; printf out; printf err >&2",
    );
  });

  it("keeps an output descriptor attached across rename", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      "exec 3>data; mv data moved; printf written >&3; cat moved",
    );
  });

  it("writes through an unlinked descriptor without reopening its path", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      'exec 3>data; rm data; printf new >data; printf old >&3; printf "%s:" "$?"; cat data',
    );
  });

  it("leaves the sed replacement unchanged when an older descriptor writes", async () => {
    const env = await setupFiles(testDirectory, { data: "initial\n" });
    await compareOutputs(
      env,
      testDirectory,
      'exec 3>>data; sed -i s/initial/replacement/ data; printf old >&3; printf "%s:" "$?"; cat data',
    );
  });

  it("binds fd1 and fd2 heredocs independently from stdin", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      'read -u 1 one 1<<EOF\nfirst\nEOF\nread -u 2 two 2<<EOF\nsecond\nEOF\nprintf \'%s:%s\' "$one" "$two"',
    );
  });

  it("routes function return output through definition redirects", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      'fn() { printf before; printf problem >&2; return 4; } >out.txt 2>err.txt; fn; printf \'rc=%s out=%s err=%s\' "$?" "$(cat out.txt)" "$(cat err.txt)"',
    );
  });

  it("rejects output written through an fd1 heredoc", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(env, testDirectory, "echo hi 1<<EOF\nvalue\nEOF");
  });

  it("suppresses diagnostics written through an fd2 heredoc", async () => {
    const env = await setupFiles(testDirectory, {});
    await compareOutputs(
      env,
      testDirectory,
      "nosuchcommand 2<<EOF\nvalue\nEOF",
    );
  });
});
