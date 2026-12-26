import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("read builtin", () => {
  describe("basic read", () => {
    it("should read from stdin into variable", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "hello" | { read VAR; echo "got: $VAR"; }
      `);
      expect(result.stdout).toBe("got: hello\n");
    });

    it("should read into REPLY when no variable given", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "test" | { read; echo "REPLY=$REPLY"; }
      `);
      expect(result.stdout).toBe("REPLY=test\n");
    });

    it("should read multiple words into multiple variables", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "one two three" | { read A B C; echo "A=$A B=$B C=$C"; }
      `);
      expect(result.stdout).toBe("A=one B=two C=three\n");
    });

    it("should put remaining words in last variable", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "one two three four" | { read A B; echo "A=$A B=$B"; }
      `);
      expect(result.stdout).toBe("A=one B=two three four\n");
    });
  });

  describe("read options", () => {
    it("does not let mixed -a -N overwrite a readonly scalar", async () => {
      const env = new Bash();
      const result = await env.exec(
        'readonly target=old; printf x | read -a scratch -N 1 target; status=$?; printf \'%s:%s\' "$status" "$target"',
      );
      expect(result.stderr).toContain("target: readonly variable");
      expect(result.stdout).toBe("1:old");
    });

    it("should support -r to disable backslash escape", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo 'hello\\nworld' | { read -r VAR; echo "$VAR"; }
      `);
      expect(result.stdout).toBe("hello\\nworld\n");
    });

    it("should support -p for prompt (non-interactive)", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "test" | { read -p "Enter: " VAR; echo "$VAR"; }
      `);
      expect(result.stdout).toBe("test\n");
    });

    it("should support -a to read into array", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "a b c" | { read -a ARR; echo "\${ARR[0]} \${ARR[1]} \${ARR[2]}"; }
      `);
      expect(result.stdout).toBe("a b c\n");
    });
  });

  describe("read with delimiters", () => {
    it("should support -d to set delimiter", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo -n "hello:world" | { read -d ":" VAR; echo "$VAR"; }
      `);
      expect(result.stdout).toBe("hello\n");
    });
  });

  describe("read exit codes", () => {
    it("should return 0 on successful read", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "data" | { read VAR; echo $?; }
      `);
      expect(result.stdout).toBe("0\n");
    });

    it("should return 1 on EOF", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo -n "" | { read VAR; echo $?; }
      `);
      expect(result.stdout).toBe("1\n");
    });
  });

  describe("read in loops", () => {
    it("should read multiple lines in while loop", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo -e "line1\\nline2\\nline3" | while read LINE; do
          echo "got: $LINE"
        done
      `);
      expect(result.stdout).toBe("got: line1\ngot: line2\ngot: line3\n");
    });
  });

  describe("read -a with empty IFS", () => {
    it("should produce empty array for empty input with empty IFS", async () => {
      const env = new Bash();
      const result = await env.exec(`
        IFS=
        echo '' | (read -a a; echo "\${#a[@]}")
      `);
      // When IFS is empty and input is empty, read -a should produce an empty array (0 elements)
      expect(result.stdout).toBe("0\n");
    });

    it("should read entire non-empty input as single word with empty IFS", async () => {
      const env = new Bash();
      const result = await env.exec(`
        IFS=
        echo 'hello world' | (read -a a; echo "\${#a[@]}"; echo "\${a[0]}")
      `);
      // With empty IFS, no word splitting occurs, so the entire input is one word
      expect(result.stdout).toBe("1\nhello world\n");
    });
  });

  describe("read with UTF-8 input", () => {
    it("should read multibyte characters as single characters", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "한글 café 漢字" | { read A B C; echo "\${#A} \${#B} \${#C} $A $B $C"; }
      `);
      expect(result.stdout).toBe("2 4 2 한글 café 漢字\n");
      expect(result.stderr).toBe("");
    });

    it("should read each UTF-8 line correctly in a while loop", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo -e "한글\\ncafé\\n漢字" | while read LINE; do
          echo "\${#LINE} $LINE"
        done
      `);
      expect(result.stdout).toBe("2 한글\n4 café\n2 漢字\n");
      expect(result.stderr).toBe("");
    });

    it("should keep text read from a descriptor unchanged", async () => {
      const env = new Bash();
      const result = await env.exec(`
        read -u 3 A 3<<<"Ã©"
        read B 3<<<"Ã©" <&3
        echo "\${#A} \${#B}"
      `);
      expect(result.stdout).toBe("2 2\n");
      expect(result.stderr).toBe("");
    });

    it("should count whole characters with -N", async () => {
      const env = new Bash();
      const result = await env.exec(`
        printf "éx" | { read -N 1 A; read -N 1 B; echo "\${#A} $A \${#B} $B"; }
      `);
      expect(result.stdout).toBe("1 é 1 x\n");
      expect(result.stderr).toBe("");
    });

    it("should count whole characters with -n", async () => {
      const env = new Bash();
      const result = await env.exec(`
        echo "한글x" | { read -n 2 A; echo "\${#A} $A"; }
      `);
      expect(result.stdout).toBe("2 한글\n");
      expect(result.stderr).toBe("");
    });

    it("should count an invalid byte as one character with -n and -N", async () => {
      const env = new Bash({
        files: {
          // 0xff never starts a character; 0xe2 does, but x is no continuation
          "/ff.bin": new Uint8Array([0xff, 0x78, 0x79, 0x7a]),
          "/e2.bin": new Uint8Array([0xe2, 0x78, 0x79, 0x7a]),
        },
      });
      const result = await env.exec(`
        { read -n 1 A; read -n 1 B; echo "$B"; } < /ff.bin
        { read -N 1 A; read -N 1 B; echo "$B"; } < /ff.bin
        cat /ff.bin | { read -n 1 A; read -n 1 B; echo "$B"; }
        { read -n 1 A; read -n 1 B; echo "$B"; } < /e2.bin
      `);
      expect(result.stdout).toBe("x\nx\nx\nx\n");
      expect(result.stderr).toBe("");
    });

    it("should count overlong, surrogate and out-of-range sequences as one byte", async () => {
      const env = new Bash({
        files: {
          "/overlong3.bin": new Uint8Array([0xe0, 0x80, 0x80, 0x78]),
          "/overlong4.bin": new Uint8Array([0xf0, 0x80, 0x80, 0x80, 0x78]),
          "/surrogate.bin": new Uint8Array([0xed, 0xa0, 0x80, 0x78]),
          "/toolarge.bin": new Uint8Array([0xf4, 0x90, 0x80, 0x80, 0x78]),
        },
      });
      // -n 1 takes only the lead byte, so the rest of the line is left over
      const result = await env.exec(`
        for f in overlong3 overlong4 surrogate toolarge; do
          { read -rn 1 A; read -r REST; echo "\${#REST}"; } < /$f.bin
          { read -rN 1 A; read -r REST; echo "\${#REST}"; } < /$f.bin
        done
      `);
      expect(result.stdout).toBe("3\n3\n4\n4\n3\n3\n4\n4\n");
      expect(result.stderr).toBe("");
    });

    it("should still read a 4-byte character as one with -n 1", async () => {
      const env = new Bash();
      const result = await env.exec(`
        printf '😀x\\n' | { read -rn 1 A; read -r B; echo "\${#A} $A $B"; }
      `);
      expect(result.stdout).toBe("1 😀 x\n");
      expect(result.stderr).toBe("");
    });

    // Expected bytes recorded from GNU bash 5.3 with LC_ALL=C.UTF-8.
    it.each([
      ["-rd é", "aébéc", "61", "a9 62 c3 a9 63"],
      ["-rd é", "aèb", "61", "a8 62"],
      ["-rn 5 -d é", "abécd", "61 62", "a9 63 64"],
      ["-d é", "a\\\\ébéc", "61 c3 a9 62", "a9 63"],
      ["-n 2 -d é", "a\\\\ébc", "61 c3 a9", "62 63"],
      ["-n 3 -d é", "a\\\\ébc", "61 c3 a9 62", "63"],
    ])("should delimit piped input at the first byte of a multibyte -d: read %s < %s", async (flags, input, value, rest) => {
      const env = new Bash();
      const result = await env.exec(`
        printf '${input}' | { IFS= read ${flags} A; printf %s "$A" | od -An -t x1; od -An -t x1; }
      `);
      const lines = result.stdout.trimEnd().split("\n");
      expect(lines.map((l) => l.trim())).toEqual([value, rest]);
      expect(result.stderr).toBe("");
    });

    it("should use the first byte of a multibyte -d in the C locale", async () => {
      const env = new Bash();
      const result = await env.exec(`
        export LC_ALL=C
        printf 'aéb' | { IFS= read -rd é A; printf %s "$A" | od -An -t x1; od -An -t x1; }
      `);
      const lines = result.stdout.trimEnd().split("\n");
      expect(lines.map((l) => l.trim())).toEqual(["61", "a9 62"]);
      expect(result.stderr).toBe("");
    });

    it("should use only the first character of the -d argument", async () => {
      const env = new Bash();
      const result = await env.exec(`
        printf 'xaybz' | { read -rd ab A; read -rd ab B; echo "$A|$B"; }
      `);
      expect(result.stdout).toBe("x|ybz\n");
    });

    it("should keep U+FEFF at the start of a line or -N chunk", async () => {
      const env = new Bash({
        files: {
          // x U+FEFF y \n U+FEFF z \n
          "/bom.bin": new Uint8Array([
            0x78, 0xef, 0xbb, 0xbf, 0x79, 0x0a, 0xef, 0xbb, 0xbf, 0x7a, 0x0a,
          ]),
        },
      });
      const result = await env.exec(`
        { read -rN 1 a; read -rN 1 b; read -rN 1 c; echo "\${#a}\${#b}\${#c} $c"; } < /bom.bin
        { read -r L1; read -r L2; echo "\${#L1} \${#L2}"; } < /bom.bin
      `);
      expect(result.stdout).toBe("111 y\n3 2\n");
      expect(result.stderr).toBe("");
    });

    it("should count bytes under the C locale", async () => {
      const env = new Bash();
      const result = await env.exec(`
        export LC_ALL=C
        printf 'éX' | { read -rN 1 a; read -rN 1 b; read -rN 1 c; printf '<%s>\\n' "$c"; }
        printf 'éX' | { read -rn 1 a; read -rn 1 b; read -rn 1 c; printf '<%s>\\n' "$c"; }
        printf 'é\\n' | { read -r A; echo "\${#A}"; }
        LC_ALL=C.UTF-8
        printf 'é\\n' | { read -r A; echo "\${#A}"; }
        LC_ALL= LC_CTYPE=POSIX
        printf 'é\\n' | { read -r A; echo "\${#A}"; }
        LC_CTYPE= LANG=C
        printf 'é\\n' | { read -r A; echo "\${#A}"; }
      `);
      expect(result.stdout).toBe("<X>\n<X>\n2\n1\n2\n2\n");
      expect(result.stderr).toBe("");
    });

    it("should decode UTF-8 after stdin is redirected with exec", async () => {
      const env = new Bash({ files: { "/in.txt": "한글\ncafé\n" } });
      const result = await env.exec(`
        exec < /in.txt
        read A
        read B
        echo "\${#A} \${#B}"
      `);
      expect(result.stdout).toBe("2 4\n");
      expect(result.stderr).toBe("");
    });
  });
});
