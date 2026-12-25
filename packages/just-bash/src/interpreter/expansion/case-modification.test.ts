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
    [
      'a=(ab cd); ref="a[@]"; set -- "pre${!ref^}post"',
      "2\n<preAb>\n<Cdpost>\n",
    ],
    ['set -- ef gh; ref=@; set -- "pre${!ref^}post"', "2\n<preEf>\n<Ghpost>\n"],
    [
      'a=(ab cd); b=(ef gh); declare -n ref="a[@]"; set -- "${ref}${b[@]^}"',
      "3\n<ab>\n<cdEf>\n<Gh>\n",
    ],
    ['v=abc; ref=v; set -- "pre${!ref^}post"', "1\n<preAbcpost>\n"],
    [
      'a=(ab cd); b=(ef gh); set -- "${v:-${a[@]}}${b[@]^}"',
      "3\n<ab>\n<cdEf>\n<Gh>\n",
    ],
    [
      'b=(ef gh); v=1; set -- ab cd; set -- "${v:+pre$@post}${b[@]^}"',
      "3\n<preab>\n<cdpostEf>\n<Gh>\n",
    ],
    ['a=(ab cd); b=ok; set -- "${b[*]:+${a[@]^}}"', "2\n<Ab>\n<Cd>\n"],
    ['a=(ab cd); set --; set -- "${*:+${a[@]^}}"', "1\n<>\n"],
    ['a=(ab cd); b=(); set -- "${b[*]+${a[@]^}}"', "1\n<>\n"],
    ['a=(ab cd); set --; set -- "${@:+${a[@]^}}"', "0\n"],
    [
      'a=(ab cd); set -- ""; set -- "${*:+${a[@]^}}" "${@:+${a[@]^}}"',
      "2\n<>\n<>\n",
    ],
    ['a=(ab cd); set --; set -- "${*:+${a[@]^}}$@"', "0\n"],
    ['a=(ab cd); set -- "${v:-${a[@]^}}"', "2\n<Ab>\n<Cd>\n"],
    [
      'v=ok; set -- ab cd; set -- "${v:+pre${@^}post}"',
      "2\n<preAb>\n<Cdpost>\n",
    ],
    [
      'a=(ab cd); v=ok; i=0; set -- "${v:-$((++i))${a[@]^}}" "$i"',
      "2\n<ok>\n<0>\n",
    ],
    ['a=(ab cd); b=(ef gh); set -- "${b[@]:-${a[@]^}}"', "2\n<ef>\n<gh>\n"],
    ['a=(ab cd); b=(); set -- ${b[1]:-"x y"}"${a[@]^}"', "2\n<x yAb>\n<Cd>\n"],
    [
      'a=(ab cd); b=(ok); set -- ${b[0]:+"x y"}"${a[@]^}"',
      "2\n<x yAb>\n<Cd>\n",
    ],
    ['a=(ab cd); set -- ${v:-"x y"}"${a[@]^}"', "2\n<x yAb>\n<Cd>\n"],
    [
      'a=(ab cd); : > hitAb; v=ok; set -- ${v:+"*"}"${a[@]^}"',
      "2\n<*Ab>\n<Cd>\n",
    ],
    [
      'a=(ab cd); v="x y"; set -- ${v:-"no"}"${a[@]^}"',
      "3\n<x>\n<yAb>\n<Cd>\n",
    ],
    ['a=(ßa ﬃ 𐐨x); set -- "${a[@]^}"', "3\n<ßa>\n<ﬃ>\n<𐐀x>\n"],
    ['set -- Straße; set -- "${@^^?}"', "1\n<STRAßE>\n"],
    ['a=(İ ΣΣ); set -- "${a[@],,}"', "2\n<i>\n<σσ>\n"],
    [
      'a=(ab cd); set -- ${v:-x"a b"c d}"${a[@]^}"',
      "3\n<xa bc>\n<dAb>\n<Cd>\n",
    ],
    // glibc C.UTF-8 maps titlecase letters in both directions.
    ['a=(ᾈ ǅ); set -- "${a[@]^}" "${a[@],}"', "4\n<ᾈ>\n<Ǆ>\n<ᾀ>\n<ǆ>\n"],
    ['a=(ᾀ ᾳ); set -- "${a[@]^}"', "2\n<ᾈ>\n<ᾼ>\n"],
    ['a=(ab cd); set -- pre"${a[@]^}"post', "2\n<preAb>\n<Cdpost>\n"],
    [
      'a=(ab cd); b=(ef gh); set -- "${a[@]^}-${b[@]^}"',
      "3\n<Ab>\n<Cd-Ef>\n<Gh>\n",
    ],
    [
      'a=(ab cd); b=(EF GH); set -- "${a[@]^}""${b[@],}"',
      "3\n<Ab>\n<CdeF>\n<gH>\n",
    ],
    ['a=(ab cd); set -- ef gh; set -- "$@${a[@]^}"', "3\n<ef>\n<ghAb>\n<Cd>\n"],
    [
      'a=("a*" cd); : > preAxpost; set -- pre"${a[@]^}"post',
      "2\n<preA*>\n<Cdpost>\n",
    ],
    ['a=(ab cd); : > Cd-end; set -- pre"${a[@]^}"*', "2\n<preAb>\n<Cd-end>\n"],
    ['shopt -s nullglob; a=(ab cd); set -- pre"${a[@]^}"*', "1\n<preAb>\n"],
    [
      'IFS=" :"; a=(ab cd); x=" : "; set -- pre$x"${a[@]^}"',
      "3\n<pre>\n<Ab>\n<Cd>\n",
    ],
    ['IFS=:; a=(ab cd); x=:; set -- pre$x"${a[@]^}"', "3\n<pre>\n<Ab>\n<Cd>\n"],
    ['IFS=:; a=(ab cd); x=:; set -- $x"${a[@]^}"', "3\n<>\n<Ab>\n<Cd>\n"],
    ['a=(ab cd); x="tail "; set -- $x"${a[@]^}"', "3\n<tail>\n<Ab>\n<Cd>\n"],
    ['a=(ab cd); x=" tail"; set -- "${a[@]^}"$x', "3\n<Ab>\n<Cd>\n<tail>\n"],
    ['a=(ab cd); x=" "; set -- pre$x"${a[@]^}"', "3\n<pre>\n<Ab>\n<Cd>\n"],
    ['a=(ab cd); x=" "; e=; set -- "${a[@]^}"$x"$e"', "3\n<Ab>\n<Cd>\n<>\n"],
    ['a=(ab cd); x=" "; e=; set -- "$e"$x"${a[@]^}"', "3\n<>\n<Ab>\n<Cd>\n"],
    ['a=(ab cd); x=" "; set --; set -- "${a[@]^}"$x"$@"', "2\n<Ab>\n<Cd>\n"],
    ['a=(ab cd); x="tail"; set -- $x"${a[@]^}"', "2\n<tailAb>\n<Cd>\n"],
    [
      'shopt -s extglob; : > AbX; a=(x); set -- @("$(printf Ab)"|Other)"${a[@]^}"',
      "1\n<AbX>\n",
    ],
    [
      'a=(ab cd); b=(ef gh); set -- "${a[@]:0:2}${b[@]^}"',
      "3\n<ab>\n<cdEf>\n<Gh>\n",
    ],
    [
      'a=(x y); ref="a[@]"; b=(ab cd); set -- "${!ref}${b[@]^}"',
      "3\n<x>\n<yAb>\n<Cd>\n",
    ],
    [
      'a=(ab cd); set -- x "y z"; ref=@; set -- "${a[@]^}${!ref}"',
      "3\n<Ab>\n<Cdx>\n<y z>\n",
    ],
    ['a=(x y); b=(z); set -- "${a[@]/x/X}${b[@]^}"', "2\n<X>\n<yZ>\n"],
    [
      'a=(ax bx); b=(c d); set -- "${a[@]/x/z}${b[@]^}"',
      "3\n<az>\n<bzC>\n<D>\n",
    ],
    [
      'a=("x a" xb); b=(c d); set -- "${a[@]#x}${b[@]^}"',
      "3\n< a>\n<bC>\n<D>\n",
    ],
    [
      'a=(ab cd); set -- xa xb; set -- "${a[@]^}${@/x/y}"',
      "3\n<Ab>\n<Cdya>\n<yb>\n",
    ],
    [
      'a=(ab cd); set -- xa xb; set -- "${@#x}${a[@]^}"',
      "3\n<a>\n<bAb>\n<Cd>\n",
    ],
    [
      'a=(ab cd); b=(ef gh); set -- "${!a[@]}${b[@]^}"',
      "3\n<0>\n<1Ef>\n<Gh>\n",
    ],
    ['a=(x y); b=(z); set -- "${a[@]/x/}${b[@]^}"', "2\n<>\n<yZ>\n"],
    [
      'a=(ab cd); b=(ef gh); set -- "${a[@]@Q}${b[@]^}"',
      "3\n<'ab'>\n<'cd'Ef>\n<Gh>\n",
    ],
    ['IFS=:; a=(x y); b=(z); set -- "${a[*]/x/X}""${b[@]^}"', "1\n<X:yZ>\n"],
    ['IFS=:; a=(x y); b=(z); set -- "${a[*]}${b[@]^}"', "1\n<x:yZ>\n"],
    ['a=(ab cd); set -- {x"${a[@]^}",y}', "3\n<xAb>\n<Cd>\n<y>\n"],
    ['a=(ab cd); set -- {x,{y"${a[@]^}",z}}', "4\n<x>\n<yAb>\n<Cd>\n<z>\n"],
    [
      'a=(ab cd); set -- {x"${a[@]^}",y}"tail"',
      "3\n<xAb>\n<Cdtail>\n<ytail>\n",
    ],
    ['a=(ab cd); set -- {x,y}"${a[@]^}"', "4\n<xAb>\n<Cd>\n<yAb>\n<Cd>\n"],
    [
      `: > starX; a=(x); set -- {'star*',other}"\${a[@]^}"`,
      "2\n<star*X>\n<otherX>\n",
    ],
    [
      'a=(x); set -- ~{/,other}"${a[@]^}" {~,other}/"${a[@]^}"',
      "4\n</tmp/a b/X>\n<~otherX>\n</tmp/a b/X>\n<other/X>\n",
      { HOME: "/tmp/a b" },
    ],
    [
      'a=(x); set -- {\\~,other}/"${a[@]^}" pre{~,other}/"${a[@]^}"',
      "4\n<~/X>\n<other/X>\n<pre~/X>\n<preother/X>\n",
      { HOME: "/tmp/a b" },
    ],
    ['a=(x); set -- ~/"${a[@]^}"', "1\n</tmp/a b/X>\n", { HOME: "/tmp/a b" }],
    [
      'IFS=:; a=(ab cd); b=("x:y" z); set -- ${b[@]}"${a[@]^}"',
      "4\n<x>\n<y>\n<zAb>\n<Cd>\n",
    ],
    ['a=(); x=; set -- "$x${a[@]^}"', "0\n"],
  ])("matches Bash for %s", async (...[script, stdout, env]) => {
    const result = await new Bash({ env }).exec(
      `${script}; echo "$#"; while [ "$#" -gt 0 ]; do printf '<%s>\\n' "$1"; shift; done`,
    );
    expect(result).toMatchObject({ stdout, stderr: "", exitCode: 0 });
  });

  it.each([
    'set -- ab cd; : > "${@^}"',
    'a=(ab cd); : > "${v:-${a[@]^}}"',
    'a=(ab cd); : > "${a[@]^}"',
    'a=(ab cd); : >& "${a[@]^}"',
    'a=(); : > "${a[@]^}"',
  ])("rejects ambiguous case-modified targets for %s", async (script) => {
    const bash = new Bash({ cwd: "/tmp", files: { "/tmp/Ab cd": "saved" } });
    const result = await bash.exec(script);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("ambiguous redirect");
    expect(await bash.readFile("/tmp/Ab cd")).toBe("saved");
  });

  it("accepts one quoted target including spaces or a joined array", async () => {
    const result = await new Bash().exec(
      'a=("ab cd"); echo one > "${a[@]^}"; cat "Ab cd"; IFS=:; a=(ab cd); echo two > "${a[*]^}"; cat "Ab:Cd"',
    );
    expect(result).toMatchObject({
      stdout: "one\ntwo\n",
      stderr: "",
      exitCode: 0,
    });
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

  it("checks the total number of arguments across adjacent expansions", async () => {
    const bash = new Bash({ executionLimits: { maxArrayElements: 3 } });
    const result = await bash.exec(
      'a=(ab cd); set -- "${a[@]^}${a[@]^}${a[@]^}"; echo reached',
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("word expansion");
    expect(result.stdout).toBe("");
  });
});
