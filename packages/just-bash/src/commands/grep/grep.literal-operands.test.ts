import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

/**
 * The shell expands globs before grep runs, so a file operand is a literal
 * name even when it contains `*`, `?` or `[`.
 */
const setup = () =>
  new Bash({
    cwd: "/w",
    files: {
      "/w/a [x].txt": "needle right\n",
      "/w/a x.txt": "needle wrong\n",
      "/w/only [1].txt": "needle\n",
      "/w/dir [y]/z.txt": "needle right\n",
      "/w/dir y/z.txt": "needle wrong\n",
      "/w/s*r.md": "needle star\n",
      "/w/s-r.md": "needle wrong\n",
      "/w/q?.md": "needle question\n",
      "/w/qq.md": "needle wrong\n",
    },
  });

describe("grep literal file operands", () => {
  it("searches the named file when its name contains brackets", async () => {
    const result = await setup().exec("grep needle 'a [x].txt'");
    expect(result.stdout).toBe("needle right\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("does not skip a bracketed name that its own pattern would not match", async () => {
    const result = await setup().exec("grep needle 'only [1].txt'");
    expect(result.stdout).toBe("needle\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("recurses into the named directory when its name contains brackets", async () => {
    const result = await setup().exec("grep -r needle 'dir [y]'");
    expect(result.stdout).toBe("dir [y]/z.txt:needle right\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("does not expand names the shell already expanded", async () => {
    const result = await setup().exec("grep -l needle a*.txt");
    expect(result.stdout).toBe("a [x].txt\na x.txt\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("treats * and ? in a file name literally", async () => {
    const result = await setup().exec(
      "grep needle 's*r.md'; grep needle 'q?.md'",
    );
    expect(result.stdout).toBe("needle star\nneedle question\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("reports a quoted pattern as a missing file", async () => {
    const result = await setup().exec("grep needle '*.txt'");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("grep: *.txt: No such file or directory\n");
    expect(result.exitCode).toBe(2);
  });

  it("leaves globs alone under set -f", async () => {
    const result = await setup().exec("set -f; grep needle a*.txt");
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("grep: a*.txt: No such file or directory\n");
    expect(result.exitCode).toBe(2);
  });

  it("applies to egrep and fgrep", async () => {
    const result = await setup().exec(
      "egrep needle 'a [x].txt'; fgrep needle 'a [x].txt'",
    );
    expect(result.stdout).toBe("needle right\nneedle right\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
