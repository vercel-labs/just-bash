import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

const files = {
  "/list.txt": "a\nb\n",
  "/empty.txt": "",
  "/utf8.txt": "héllo\nwörld\n",
};

describe("read/mapfile with a redirected empty stdin", () => {
  it("read < empty file is EOF and keeps the loop stdin", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      'while read l; do read x < empty.txt; echo "l=$l x=$x rc=$?"; done < list.txt',
    );
    expect(result.stdout).toBe("l=a x= rc=1\nl=b x= rc=1\n");
    expect(result.stderr).toBe("");
  });

  it("read -n and read -N < empty file are EOF", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      [
        'while read l; do read -n 1 x < empty.txt; echo "n l=$l rc=$?"; done < list.txt',
        'while read l; do read -N 1 x < empty.txt; echo "N l=$l rc=$?"; done < list.txt',
      ].join("\n"),
    );
    expect(result.stdout).toBe(
      "n l=a rc=1\nn l=b rc=1\nN l=a rc=1\nN l=b rc=1\n",
    );
  });

  it("builtin read and command read forward the redirect", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      [
        'while read l; do builtin read x < empty.txt; echo "b l=$l rc=$?"; done < list.txt',
        'while read l; do command read x < empty.txt; echo "c l=$l rc=$?"; done < list.txt',
      ].join("\n"),
    );
    expect(result.stdout).toBe(
      "b l=a rc=1\nb l=b rc=1\nc l=a rc=1\nc l=b rc=1\n",
    );
  });

  it("mapfile from an empty process substitution gives an empty array", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      'while read l; do mapfile -t a < <(printf ""); echo "l=$l n=${#a[@]}"; done < list.txt',
    );
    expect(result.stdout).toBe("l=a n=0\nl=b n=0\n");
  });

  it("read <&0 still reads the loop stdin", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      'while read l; do read x <&0; echo "l=$l x=$x"; done < list.txt',
    );
    expect(result.stdout).toBe("l=a x=b\n");
  });
});

describe("read/mapfile decode UTF-8 input", () => {
  it("read stores characters, not bytes", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      [
        'read x <<< "héllo"; echo "${#x} $x"',
        'read y < utf8.txt; echo "${#y} $y"',
        'printf "wörld\\n" | { read z; echo "${#z} $z"; }',
      ].join("\n"),
    );
    expect(result.stdout).toBe("5 héllo\n5 héllo\n5 wörld\n");
  });

  it("mapfile stores characters, not bytes", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      'mapfile -t a < utf8.txt; echo "${#a[0]} ${#a[1]} ${a[1]}"',
    );
    expect(result.stdout).toBe("5 5 wörld\n");
  });

  it("writes the value back as the same UTF-8 bytes", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      'read x < utf8.txt; printf "%s" "$x" > out.txt; wc -c < out.txt',
    );
    expect(result.stdout.trim()).toBe("6");
  });

  it("keeps a leading UTF-8 BOM", async () => {
    const env = new Bash({
      files: {
        "/bom.txt": new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62, 0x0a]),
      },
      cwd: "/",
    });
    const result = await env.exec(
      [
        "read x < bom.txt",
        "mapfile -t m < bom.txt",
        "cat bom.txt | { read p; printf '%s' \"$p\" > p.txt; }",
        'printf "%s" "$x" > x.txt; printf "%s" "${m[0]}" > m.txt',
        'echo "${#x} ${#m[0]} $(wc -c < x.txt) $(wc -c < m.txt) $(wc -c < p.txt)"',
      ].join("\n"),
    );
    expect(result.stdout).toBe("3 3 5 5 5\n");
  });

  it("keeps invalid UTF-8 as raw bytes, like command substitution", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      [
        "printf 'a\\xffb\\n' > bad.txt",
        "read w < bad.txt",
        "mapfile -t m < bad.txt",
        'v=$(cat bad.txt); echo "${#w} ${#m[0]}"',
        '[ "$w" = "$v" ] && [ "${m[0]}" = "$v" ] && echo same',
      ].join("\n"),
    );
    expect(result.stdout).toBe("3 3\nsame\n");
    expect(result.exitCode).toBe(0);
  });
});
