import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

// Stdin reaches `read` and `mapfile` as a byte string (one char per byte),
// while shell variables hold text. These builtins must decode what they
// assign, as command substitution does, or every multibyte character is
// stored byte by byte and re-encoded on output: "é" (c3 a9) comes back as
// "Ã©" (c3 83 c2 a9). See vercel-labs/just-bash#554.

async function run(script: string): Promise<string> {
  const env = new Bash();
  const result = await env.exec(script);
  expect(result.stderr).toBe("");
  return result.stdout;
}

describe("read with UTF-8 input", () => {
  it("keeps a multibyte character from a pipe", async () => {
    expect(
      await run(`echo é | { read -r x; printf '%s\\n' "$x" "\${#x}"; }`),
    ).toBe("é\n1\n");
  });

  it("keeps a multibyte character from a here-string", async () => {
    expect(await run(`read -r x <<< é; printf '%s' "$x" | wc -c`)).toBe("2\n");
  });

  it("writes the same bytes it read", async () => {
    expect(
      await run(`printf 'é\\n' | { read -r v; printf '%s' "$v" | wc -c; }`),
    ).toBe("2\n");
  });

  it("counts characters, not bytes, in the variable", async () => {
    expect(await run(`echo dérailleur | { read -r x; echo "\${#x}"; }`)).toBe(
      "10\n",
    );
  });

  it("decodes every line of a while-read loop", async () => {
    const script = `printf 'Câble\\nMüller\\n' > /tmp/f
while read -r line; do printf '[%s:%s]\\n' "$line" "\${#line}"; done < /tmp/f`;
    expect(await run(script)).toBe("[Câble:5]\n[Müller:6]\n");
  });

  it("decodes each successive read from a piped group", async () => {
    expect(
      await run(
        `printf 'é\\nü\\n' | { read -r a; read -r b; printf '%s' "$a$b" | wc -c; }`,
      ),
    ).toBe("4\n");
  });

  it("splits on IFS and decodes every field", async () => {
    const script = `printf 'Câble de dérailleur#Gear cable#Busch Müller\\n' |
  while IFS='#' read -r nm ne br; do
    printf '%s|%s|%s\\n' "$nm" "$ne" "$br"; printf '%s%s' "$nm" "$br" | wc -c
  done`;
    expect(await run(script)).toBe(
      "Câble de dérailleur|Gear cable|Busch Müller\n34\n",
    );
  });

  it("decodes the fields of read -a", async () => {
    expect(
      await run(
        `echo 'été hiver' | { read -r -a w; printf '%s\\n' "\${w[0]}" "\${#w[0]}" "\${w[1]}"; }`,
      ),
    ).toBe("été\n3\nhiver\n");
  });

  it("decodes REPLY", async () => {
    expect(await run(`echo café | { read -r; echo "\${#REPLY}"; }`)).toBe(
      "4\n",
    );
  });

  it("read -n counts a multibyte character as one", async () => {
    expect(
      await run(`printf 'éab\\n' | { read -r -n 2 x; printf '%s\\n' "$x"; }`),
    ).toBe("éa\n");
  });

  it("read -N reads whole characters and leaves the rest", async () => {
    expect(
      await run(
        `printf 'éab' | { read -r -N 1 x; read -r -N 2 y; printf '%s %s\\n' "$x" "$y"; }`,
      ),
    ).toBe("é ab\n");
  });

  it("leaves bytes that are not UTF-8 as command substitution does", async () => {
    const script = `printf 'a\\xffb\\n' > /tmp/f
read -r x < /tmp/f
y=$(cat /tmp/f)
[ "$x" = "$y" ] && echo same`;
    expect(await run(script)).toBe("same\n");
  });
});

describe("mapfile with UTF-8 input", () => {
  it("keeps multibyte characters with -t", async () => {
    const script = `printf 'é\\nMüller\\n' > /tmp/f
mapfile -t a < /tmp/f
printf '%s' "\${a[0]}" | wc -c
printf '%s\\n' "\${a[1]}"`;
    expect(await run(script)).toBe("2\nMüller\n");
  });

  it("keeps multibyte characters without -t", async () => {
    expect(
      await run(
        `printf 'été\\n' | { mapfile a; printf '%s' "\${a[0]}" | wc -c; }`,
      ),
    ).toBe("6\n");
  });

  it("readarray decodes the same way", async () => {
    expect(
      await run(
        `printf 'Câble\\n' | { readarray -t a; printf '%s\\n' "\${#a[0]}"; }`,
      ),
    ).toBe("5\n");
  });

  it("leaves bytes that are not UTF-8 as command substitution does", async () => {
    const script = `printf 'a\\xfeb\\n' > /tmp/f
mapfile -t a < /tmp/f
y=$(cat /tmp/f)
[ "\${a[0]}" = "$y" ] && echo same`;
    expect(await run(script)).toBe("same\n");
  });
});
