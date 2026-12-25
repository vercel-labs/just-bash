import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

async function run(file: string, command: string) {
  const env = new Bash({ files: { "/s.sh": file } });
  return env.exec(command);
}

describe("set -- inside a file sourced with arguments", () => {
  it("should keep the parameters set at top level", async () => {
    const result = await run(
      "set -- 1 2 3 4 5 6 7 8 9 10 11\n",
      `set -- a; source /s.sh x; echo "$# [$1] [\${11}]"`,
    );
    expect(result.stdout).toBe("11 [1] [11]\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should keep them after return and later subshells", async () => {
    const result = await run(
      "set -- 1 2\ny=$(echo hi)\necho hi | cat >/dev/null\nreturn 0\n",
      `set -- a; source /s.sh x; echo "$# $*"`,
    );
    expect(result.stdout).toBe("2 1 2\n");
  });

  it("should restore the caller's parameters when only shift ran", async () => {
    const result = await run(
      "shift\n",
      `set -- a; source /s.sh x y; echo "$# $*"`,
    );
    expect(result.stdout).toBe("1 a\n");
  });

  it("should restore them when sourced from a function", async () => {
    const result = await run(
      "set -- 1 2\n",
      `f () { source /s.sh x; echo "f $# $*"; }; set -- a; f b c; echo "$# $*"`,
    );
    expect(result.stdout).toBe("f 2 b c\n1 a\n");
  });

  it("should restore them when a function or nested source runs after set", async () => {
    const env = new Bash({
      files: {
        "/f.sh": "set -- 1 2\ng () { :; }; g\n",
        "/n.sh": "set -- 1 2\nsource /e.sh\n",
        "/e.sh": "\n",
      },
    });
    const result = await env.exec(
      `set -- a; source /f.sh x; echo "$# $*"; source /n.sh x; echo "$# $*"`,
    );
    expect(result.stdout).toBe("1 a\n1 a\n");
  });

  it("should ignore set -- run in a subshell, pipeline or substitution", async () => {
    const result = await run(
      "(set -- 1)\nset -- 2 | cat\ny=$(set -- 3)\ncat <(set -- 4)\n",
      `set -- a; source /s.sh x; echo "$# $*"`,
    );
    expect(result.stdout).toBe("1 a\n");
  });
});
