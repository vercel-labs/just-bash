import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";

// A command substitution inside $(( )) must run in the current shell like any
// other command substitution: it sees exported variables, shell variables and
// the cwd, and nothing it does leaks back out.
describe("command substitution inside arithmetic expansion", () => {
  it("sees variables exported in the same script", async () => {
    const env = new Bash({ env: { TZ: "Europe/Berlin" } });
    const result = await env.exec(
      "export TZ=UTC; echo $(( $(date -d 2026-03-20 +%s) + 0 ))",
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("1773964800\n");
    expect(result.exitCode).toBe(0);
  });

  it("matches the same command substitution outside $(( ))", async () => {
    const env = new Bash({ env: { TZ: "Europe/Berlin" } });
    const result = await env.exec(
      "export TZ=UTC; a=$(date -d 2026-03-20 +%s); b=$(( $(date -d 2026-03-20 +%s) + 0 )); echo $a $b",
    );
    expect(result.stdout).toBe("1773964800 1773964800\n");
  });

  it("passes an exported variable to the command", async () => {
    const env = new Bash();
    const result = await env.exec("export N=41; echo $(( $(printenv N) + 1 ))");
    expect(result.stdout).toBe("42\n");
  });

  it("expands shell variables inside the substitution", async () => {
    const env = new Bash();
    const result = await env.exec("x=5; echo $(( $(echo $x) + 1 ))");
    expect(result.stdout).toBe("6\n");
  });

  it("uses the current working directory", async () => {
    const env = new Bash();
    const result = await env.exec(
      "mkdir -p /tmp/a/b; cd /tmp/a/b; echo $(( $(pwd | tr -cd / | wc -c) ))",
    );
    expect(result.stdout).toBe("3\n");
  });

  it("does not leak assignments out of the substitution", async () => {
    const env = new Bash();
    const result = await env.exec(
      'echo $(( $(y=9; echo 1) + 1 )); echo "[$y]"',
    );
    expect(result.stdout).toBe("2\n[]\n");
  });

  it("works for backtick substitution too", async () => {
    const env = new Bash({ env: { TZ: "Europe/Berlin" } });
    const result = await env.exec(
      "export TZ=UTC; echo $(( `date -d 2026-03-20 +%s` + 0 ))",
    );
    expect(result.stdout).toBe("1773964800\n");
  });

  it("sets $? from the substitution", async () => {
    const env = new Bash();
    // Real bash: the assignment's status is the substitution's status.
    const result = await env.exec("x=$(( $(exit 3) + 1 )); echo $x $?");
    expect(result.stdout).toBe("1 3\n");
  });

  it("forwards stderr of the substitution", async () => {
    const env = new Bash();
    const result = await env.exec("echo $(( $(echo oops >&2; echo 4) + 1 ))");
    expect(result.stdout).toBe("5\n");
    expect(result.stderr).toBe("oops\n");
  });
});

describe("failures inside $(( $(...) ))", () => {
  it("keeps stderr when the inner command calls exit", async () => {
    const env = new Bash();
    const result = await env.exec(
      'echo "$(( $(echo oops >&2; echo 4; exit 3) + 1 ))"; echo "$?"',
    );
    expect(result.stderr).toBe("oops\n");
    expect(result.stdout).toBe("5\n0\n");
  });

  it("reports a syntax error instead of silently using 0", async () => {
    const env = new Bash();
    const result = await env.exec('x=$(( $(echo ")) )); echo done');
    expect(result.stderr).toContain("syntax error");
  });
});
