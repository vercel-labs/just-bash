import { describe, expect, it } from "vitest";
import type { FunctionDefNode } from "../../ast/types.js";
import { Bash } from "../../Bash.js";
import { resolveLimits } from "../../limits.js";
import { ExecutionLimitError } from "../errors.js";
import { callFunction } from "../functions.js";
import type { InterpreterContext } from "../types.js";

const LIMIT_ERROR = "positional parameter limit exceeded (10)";

function seeded(count: string): Bash {
  return new Bash({
    env: { "#": count, "1": "a", "2": "b" },
    executionLimits: { maxArrayElements: 10 },
  });
}

describe("positional parameter limit", () => {
  it.each([
    ["shift", "shift"],
    ["shift 0", "shift 0"],
    ["$*", "echo $*"],
    ['"$*"', 'echo "$*"'],
    ['"$@"', 'echo "$@"'],
    ["$@", "echo $@"],
    ["$# in echo", "echo $#"],
    ["${#@}", 'echo "${#@}"'],
    ["${@:2}", 'echo "${@:2}"'],
    ["${!#}", 'echo "${!#}"'],
    ["v=$@", "v=$@"],
    ["for x", "for x; do :; done"],
    ["function call", "f() { :; }; f"],
    ["getopts", "getopts a opt"],
  ])("throws ExecutionLimitError for %s when $# is above the limit", async (_, script) => {
    const result = await seeded("11").exec(`${script}; echo after`);
    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain(LIMIT_ERROR);
    expect(result.stdout).not.toContain("after");
  });

  it.each([
    ["${a[$#]}", 'a=(x y); echo "${a[$#]}"'],
    ["a[$#]=z", "a=(x y); a[$#]=z"],
    ["a compound assignment", "a=(['a[$#]']=x)"],
    ["an integer assignment", "declare -i n; n='a[$#]'"],
    ["declare -i", "declare -i n='a[$#]'"],
    ["declare", "declare 'b[$#]=z'"],
    ["declare -a", "declare -a b='([$#]=z)'"],
    ["readonly", "readonly 'b[$#]=z'"],
    ["a nameref write", "a=(x y); declare -n r='a[$#]'; r=z"],
    ["unset", "a=(x y); unset 'a[$#]'"],
    ["test -v", "a=(x y); test -v 'a[$#]'"],
    ["[[ -eq ]]", "[[ 'a[$#]' -eq 0 ]]"],
    ["[[ $# ]]", "[[ $# -gt 0 ]]"],
    ["let", "let 'x = a[$#]'"],
    ["(( ))", "a=(x y); (( a[$#] ))"],
  ])("throws ExecutionLimitError for $# inside %s when $# is above the limit", async (_, script) => {
    const result = await seeded("11").exec(`${script}; echo after`);
    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain(LIMIT_ERROR);
    expect(result.stdout).not.toContain("after");
  });

  it.each([
    ["${foo:-bar}", 'echo "${foo:-bar}"', "bar\n"],
    ["${HOME:+set}", 'echo "${HOME:+set}"', "set\n"],
    ["a plain redirect", "echo ok > /tmp/out; cat /tmp/out", "ok\n"],
  ])("leaves %s alone when $# is above the limit", async (_, script, stdout) => {
    const result = await seeded("11").exec(script);
    expect(result.stdout).toBe(stdout);
    expect(result.exitCode).toBe(0);
  });

  it("bounds a bare for loop over a token heavy $@", async () => {
    const env = new Bash({
      env: { "#": "2", "1": "a", "2": "b", "@": "w ".repeat(100_000) },
      executionLimits: { maxArrayElements: 10 },
    });
    const result = await env.exec("for x; do :; done; echo after");
    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain(
      "for-loop expansion element limit exceeded (10)",
    );
    expect(result.stdout).not.toContain("after");
  });

  it("keeps working when $# is exactly the limit", async () => {
    const result = await seeded("10").exec(
      'shift; echo "$# [$1] [$*]"; f() { echo "$#"; }; f x y',
    );
    expect(result.stdout).toBe("9 [b] [b        ]\n2\n");
    expect(result.exitCode).toBe(0);
  });

  it("fails fast on a huge seeded $# with default limits", async () => {
    const env = new Bash({ env: { "#": "1000000000", "1": "a" } });
    const result = await env.exec('shift; echo "$*"');
    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain("positional parameter limit exceeded");
  });

  it("keeps a non numeric $# behaving as before", async () => {
    const env = new Bash({ env: { "#": "abc" } });
    const result = await env.exec('echo "[$#] [$*]"; shift; echo "$#"');
    expect(result.stdout).toBe("[abc] []\n0\n");
  });

  it("keeps a quoted $@ redirect ambiguous when $# is non numeric", async () => {
    const result = await seeded("x").exec('echo hi > "$@"');
    expect(result.stderr).toBe("bash: $@: ambiguous redirect\n");
    expect(result.exitCode).toBe(1);
  });

  it.each([
    ["set --", "set -- 1 2 3 4 5 6 7 8 9 10 11"],
    ["function arguments", "f() { :; }; f 1 2 3 4 5 6 7 8 9 10 11"],
  ])("rejects %s past the limit", async (_, script) => {
    const env = new Bash({ executionLimits: { maxArrayElements: 10 } });
    const result = await env.exec(`${script}; echo after`);
    expect(result.exitCode).toBe(126);
    expect(result.stdout).not.toContain("after");
  });

  it("leaves the call stack untouched when a function call hits the limit", async () => {
    const state = {
      env: new Map([["#", "11"]]),
      callDepth: 2,
      funcNameStack: ["outer", "main"],
      callLineStack: [3, 1],
      sourceStack: ["main", "main"],
      localScopes: [new Map(), new Map()],
      localArrayScopes: [new Map(), new Map()],
      localExportedVars: [new Set(), new Set()],
    };
    const before = structuredClone(state);
    const ctx = {
      state,
      limits: resolveLimits({ maxArrayElements: 10 }),
    } as unknown as InterpreterContext;
    const func = { type: "FunctionDef", name: "f" } as FunctionDefNode;
    await expect(callFunction(ctx, func, [])).rejects.toThrow(
      ExecutionLimitError,
    );
    expect(state).toEqual(before);
  });

  it("keeps later exec calls working after a function call hits the limit", async () => {
    const env = seeded("11");
    const failed = await env.exec("f() { :; }; f");
    expect(failed.exitCode).toBe(126);
    const result = await env.exec(
      'set --; f() { echo "${FUNCNAME[*]} $#"; }; f x; echo "[${FUNCNAME[*]}]"',
    );
    expect(result.stdout).toBe("f 1\n[]\n");
    expect(result.exitCode).toBe(0);
  });
});
