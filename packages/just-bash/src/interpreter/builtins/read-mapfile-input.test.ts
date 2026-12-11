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

describe("read/mapfile delimiters with UTF-8 input", () => {
  it("read -d uses the first byte of the delimiter", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      [
        "read -d é x <<< 'aéb'; echo \"rc=$? x=$x\"",
        "read -r -d é x <<< 'a\\éb'; echo \"rc=$? x=$x\"",
        "read -d é x <<< 'a\\éb'; echo \"rc=$? x=$x\"",
        'read -d ab x <<< "xaybz"; echo "rc=$? x=$x"',
        '{ read -d é x; read -r y; case "$y" in bc) r=whole;; *bc) r=rest;; esac; echo "x=$x $r"; } <<< \'aébc\'',
        '{ read -d é x; read -r y; case "$y" in bc) r=whole;; *bc) r=rest;; esac; echo "x=$x $r"; } <<< \'aÃ©bc\'',
      ].join("\n"),
    );
    expect(result.stdout).toBe(
      "rc=0 x=a\nrc=0 x=a\\\nrc=1 x=aéb\nrc=0 x=x\nx=a rest\nx=a rest\n",
    );
  });

  it("mapfile -d uses the first byte of the delimiter", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      [
        'printf "xaybz" | { mapfile -d ab -t m; echo "${#m[@]} ${m[0]} ${m[1]}"; }',
        'printf "aébéc" | { mapfile -d é -t m; echo "${#m[@]} ${m[0]}"; }',
      ].join("\n"),
    );
    expect(result.stdout).toBe("2 x ybz\n3 a\n");
  });
});

describe("read/mapfile from user file descriptors", () => {
  it("keeps descriptor text as it is", async () => {
    const env = new Bash({ files, cwd: "/" });
    const result = await env.exec(
      [
        "read -u3 a 3<<<'Ã©'",
        "read b 3<<<'Ã©' <&3",
        "mapfile -t c 3<<<'Ã©' <&3",
        "while read l; do e=$l; done 3<<<'Ã©' <&3",
        'echo "${#a} ${#b} ${#c[0]} ${#e}"',
        'printf "%s" "$a$b${c[0]}$e" | wc -c',
      ].join("\n"),
    );
    expect(result.stdout.replace(/ +/g, " ")).toBe("2 2 2 2\n16\n");
  });
});

describe("read/mapfile from persistent file descriptors", () => {
  it("decodes a file opened with exec once", async () => {
    const env = new Bash({
      files: { "/u.txt": "héllo\nwörld\nÃ©\n" },
      cwd: "/",
    });
    const result = await env.exec(
      [
        "exec 3<u.txt",
        "read -u 3 a",
        "read b <&3",
        "mapfile -t c <&3",
        "exec 3<&-",
        'echo "${#a} ${#b} ${#c[0]}"',
        'printf "%s" "$a$b${c[0]}" | wc -c',
        "exec 4<u.txt",
        'while read -u 4 l; do printf "%s," "${#l}"; done; echo',
      ].join("\n"),
    );
    expect(result.stdout.replace(/ +/g, " ")).toBe("5 5 2\n16\n5,5,2,\n");
  });
});

describe("read -u with a saved stdin", () => {
  const savedFiles = { "/in.txt": "L1\nL2\n" };

  it("reads the saved stdin, not the command's own redirect", async () => {
    const env = new Bash({ files: savedFiles, cwd: "/" });
    const result = await env.exec(
      [
        '{ exec 3<&0; read -u 3 x </dev/null; echo "rc=$? x=$x"; } < in.txt',
        '{ exec 3<&0; read -u 3 x <<< other; echo "rc=$? x=$x"; } < in.txt',
        'while read l; do exec 3<&0; read -u 3 x </dev/null; echo "l=$l x=$x"; done < in.txt',
      ].join("\n"),
    );
    expect(result.stdout).toBe("rc=0 x=L1\nrc=0 x=L1\nl=L1 x=L2\n");
  });

  it("read -u 0 reads the command's own redirect", async () => {
    const env = new Bash({ files: savedFiles, cwd: "/" });
    const result = await env.exec(
      '{ read -u 0 x </dev/null; echo "rc=$? x=$x"; } < in.txt',
    );
    expect(result.stdout).toBe("rc=1 x=\n");
  });
});
