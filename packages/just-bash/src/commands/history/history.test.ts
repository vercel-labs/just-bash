import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("history command", () => {
  it("should show empty history initially", async () => {
    const env = new Bash();
    const result = await env.exec("history");
    // History is empty at start
    expect(result.exitCode).toBe(0);
  });

  it("should show help with --help", async () => {
    const env = new Bash();
    const result = await env.exec("history --help");
    expect(result.stdout).toContain("history");
    expect(result.stdout).toContain("command history");
    expect(result.exitCode).toBe(0);
  });

  it("should clear history with -c (within same exec)", async () => {
    const env = new Bash({
      env: { BASH_HISTORY: '["echo hello","ls -la"]' },
    });
    // history -c and verify in same exec (each exec is a new shell)
    const result = await env.exec("history -c; history");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("should display history with line numbers", async () => {
    const env = new Bash({
      env: { BASH_HISTORY: '["echo hello","ls -la"]' },
    });
    const result = await env.exec("history");
    expect(result.stdout).toBe("    1  echo hello\n    2  ls -la\n");
    expect(result.exitCode).toBe(0);
  });

  it("should limit output with numeric argument", async () => {
    const env = new Bash({
      env: { BASH_HISTORY: '["cmd1","cmd2","cmd3","cmd4","cmd5"]' },
    });
    const result = await env.exec("history 2");
    expect(result.stdout).toBe("    4  cmd4\n    5  cmd5\n");
    expect(result.exitCode).toBe(0);
  });

  it("ignores non-array BASH_HISTORY including fake array-like objects", async () => {
    const payloads = [
      '{"length": 100000000}',
      '{"length": 1000000000000}',
      '{"length": 5, "0": "echo pwn"}',
      '"echo hello"',
      "12345",
      "null",
      "true",
      "{invalid json",
    ];
    for (const payload of payloads) {
      const env = new Bash({ env: { BASH_HISTORY: payload } });
      const t0 = performance.now();
      const result = await env.exec("history");
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
    }
  });

  it("clears oversized or malformed BASH_HISTORY with -c without parsing", async () => {
    const env = new Bash({
      env: { BASH_HISTORY: `["${"x".repeat(50_000)}"]` },
      executionLimits: { maxStringLength: 1024 },
    });
    const result = await env.exec("history -c; history");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("skips non-primitive array entries without crashing", async () => {
    const env = new Bash({
      env: {
        BASH_HISTORY: '["ok", {"__proto__":{"x":1}}, ["nested"], null, 42]',
      },
    });
    const result = await env.exec("history");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("    1  ok\n    5  42\n");
  });

  it("enforces maxOutputSize and maxStringLength on large BASH_HISTORY arrays", async () => {
    const entries = Array.from({ length: 1000 }, (_, i) => `echo line-${i}`);
    const env = new Bash({
      env: { BASH_HISTORY: JSON.stringify(entries) },
      executionLimits: { maxOutputSize: 512, maxStringLength: 65_536 },
    });
    const result = await env.exec("history");
    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain("history:");
  });

  it("handles huge numeric count arguments safely", async () => {
    const env = new Bash({
      env: { BASH_HISTORY: '["cmd1","cmd2"]' },
    });
    const result = await env.exec("history 999999999999999999999999");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("    1  cmd1\n    2  cmd2\n");
  });
});
