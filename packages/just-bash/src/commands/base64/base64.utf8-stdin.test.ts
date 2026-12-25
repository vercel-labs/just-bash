import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("base64 reads UTF-8 from stdin", () => {
  it("encodes / decodes UTF-8 byte sequences without re-encoding", async () => {
    const env = new Bash({ files: { "/in.txt": "한글" } });
    const enc = await env.exec("cat /in.txt | base64");
    expect(enc.exitCode).toBe(0);
    expect(enc.stdout.trim()).toBe("7ZWc6riA"); // base64 of UTF-8 bytes of 한글
    const dec = await env.exec("cat /in.txt | base64 | base64 -d");
    expect(dec.stdout).toBe("한글");
  });

  it("encodes printf output as UTF-8, not Latin-1 (fixes #802)", async () => {
    // Regression test for #802: printf is a text producer, so its stdout
    // must be UTF-8 encoded at the pipe boundary before base64 reads it.
    // On 2.14.5 this produced "L3dvcmsvculzdW3pLnR4dA==" (é as the single
    // byte 0xe9); the correct UTF-8 encoding is 0xc3 0xa9. (Note: the
    // expected value quoted in #802 itself has a typo, "L3dvcmc…" — the
    // correct base64 of "/work/" is "L3dvcmsv…", as Buffer computes it.)
    const env = new Bash();
    const res = await env.exec(
      "printf '%s' '/work/résumé.txt' | base64 | tr -d '\\r\\n'",
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("L3dvcmsvcsOpc3Vtw6kudHh0");
    // The encoded bytes must decode as strict UTF-8.
    expect(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(Buffer.from(res.stdout, "base64")),
      ),
    ).not.toThrow();
  });

  it("encodes non-ASCII printf output and round-trips through base64 -d", async () => {
    const env = new Bash();
    const enc = await env.exec("printf '%s' '/work/résumé.txt' | base64");
    expect(enc.exitCode).toBe(0);
    expect(enc.stdout).toBe("L3dvcmsvcsOpc3Vtw6kudHh0\n");
    const dec = await env.exec(
      "printf '%s' '/work/résumé.txt' | base64 | base64 -d",
    );
    expect(dec.exitCode).toBe(0);
    expect(dec.stdout).toBe("/work/résumé.txt");
  });

  it("round-trips raw high bytes from stdin unchanged", async () => {
    const bytes = Uint8Array.from({ length: 128 }, (_, i) => i + 0x80);
    const env = new Bash();
    const enc = await env.exec("base64", {
      stdin: Buffer.from(bytes).toString("latin1"),
      stdinKind: "bytes",
    });
    expect(enc.exitCode).toBe(0);
    // base64 wraps at 76 columns, so strip all whitespace before comparing.
    expect(enc.stdout.replace(/\s/g, "")).toBe(
      Buffer.from(bytes).toString("base64"),
    );
    const dec = await env.exec("base64 -d", {
      stdin: enc.stdout,
      stdinKind: "text",
    });
    expect(dec.exitCode).toBe(0);
    expect(dec.stdout.length).toBe(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      expect(dec.stdout.charCodeAt(i)).toBe(bytes[i]);
    }
  });
});
