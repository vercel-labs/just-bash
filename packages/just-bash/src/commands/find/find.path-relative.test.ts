import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("find -path with a bare relative starting point", () => {
  const env = () =>
    new Bash({
      cwd: "/work",
      files: {
        "/work/app/ok.txt": "",
        "/work/app/secrets/k.txt": "",
      },
    });

  it("should prune with -path", async () => {
    const result = await env().exec(
      'find app -path "app/secrets" -prune -o -type f -print',
    );
    expect(result.stdout).toBe("app/ok.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should prune with -ipath", async () => {
    const result = await env().exec(
      'find app -ipath "APP/Secrets" -prune -o -type f -print',
    );
    expect(result.stdout).toBe("app/ok.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should match when -path is combined with a stat predicate", async () => {
    const result = await env().exec('find app -path "app/*" -empty -type f');
    expect(result.stdout).toBe("app/ok.txt\napp/secrets/k.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
