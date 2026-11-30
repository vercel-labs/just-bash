import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("quoted case modification of argument lists", () => {
  it.each([
    ['a=(ab "cd ef" "" gh); set -- "${a[@]^}"', "4\n<Ab>\n<Cd ef>\n<>\n<Gh>\n"],
    ['set -- ab "cd ef" "" gh; set -- "${@^}"', "4\n<Ab>\n<Cd ef>\n<>\n<Gh>\n"],
    ['IFS=:; a=(AB CDE); set -- "${a[*],}"', "1\n<aB:cDE>\n"],
    ['IFS=:; set -- AB CDE; set -- "${*,}"', "1\n<aB:cDE>\n"],
    ['a=(abc bcd cde); set -- "${a[@]^^[ab]}"', "3\n<ABc>\n<Bcd>\n<cde>\n"],
    ['a=(); set -- "${a[@]^}"', "0\n"],
    ['set --; set -- "${@^}"', "0\n"],
    ['a=(); set -- "${a[*]^}"', "1\n<>\n"],
    ['set --; set -- "${*^}"', "1\n<>\n"],
    ['a=ab; set -- "${a[@]^}" "${a[0]^}" "${a^}"', "3\n<Ab>\n<Ab>\n<Ab>\n"],
    ['a=(ab cd); declare -n ref=a; set -- "${ref[@]^}"', "2\n<Ab>\n<Cd>\n"],
    ['a=(ab cd); declare -n ref=a[1]; set -- "${ref[@]^}"', "0\n"],
    ['a=(ab cd); set -- "pre${a[@]^}post"', "2\n<preAb>\n<Cdpost>\n"],
    ['set -- ab cd; set -- "pre${@^}post"', "2\n<preAb>\n<Cdpost>\n"],
    ['a=(); set -- "pre${a[@]^}post"', "1\n<prepost>\n"],
    ['IFS=:; a=(ab cd); set -- "pre${a[*]^}post"', "1\n<preAb:Cdpost>\n"],
    ['a=(ab ba); set -- "${a[@]^[b]}"', "2\n<ab>\n<Ba>\n"],
    ['a=AB BA=BA; set -- "${a,[B]}" "${BA,[B]}"', "2\n<AB>\n<bA>\n"],
  ])("matches Bash for %s", async (script, stdout) => {
    const result = await new Bash().exec(
      `${script}; echo "$#"; while [ "$#" -gt 0 ]; do printf '<%s>\\n' "$1"; shift; done`,
    );
    expect(result).toMatchObject({ stdout, stderr: "", exitCode: 0 });
  });

  it("keeps the aggregate string limit when splitting case-modified words", async () => {
    const bash = new Bash({ executionLimits: { maxStringLength: 10 } });
    const result = await bash.exec(
      'a=(abcdef ghijkl); set -- "${a[@]^}"; echo reached',
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(
      "case modification: string length limit exceeded",
    );
    expect(result.stdout).toBe("");
  });
});
