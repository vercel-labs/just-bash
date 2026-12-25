import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

// Input reaches `read` as UTF-8 bytes. The variables it assigns must hold the
// decoded text, the way bash does under a UTF-8 locale.
describe("read builtin with UTF-8 input", () => {
  describe("assigns decoded text", () => {
    it("from exec stdin", async () => {
      const env = new Bash();
      const result = await env.exec('read name; echo "Привет, $name!"', {
        stdin: "Аня\n",
      });
      expect(result.stdout).toBe("Привет, Аня!\n");
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    });

    it("from a pipe", async () => {
      const env = new Bash();
      const result = await env.exec(
        'echo "Аня" | { read name; echo "Привет, $name!"; }',
      );
      expect(result.stdout).toBe("Привет, Аня!\n");
      expect(result.stderr).toBe("");
    });

    it("from a here-string and a here-document", async () => {
      const env = new Bash();
      const result = await env.exec(
        'read a <<< "Аня"\nread b <<EOF\nБорис\nEOF\necho "$a и $b"',
      );
      expect(result.stdout).toBe("Аня и Борис\n");
      expect(result.stderr).toBe("");
    });

    it("from a file", async () => {
      const env = new Bash();
      const result = await env.exec(
        'echo "Аня" > name.txt; read name < name.txt; echo "Привет, $name!"',
      );
      expect(result.stdout).toBe("Привет, Аня!\n");
      expect(result.stderr).toBe("");
    });

    it("line by line in a while loop", async () => {
      const env = new Bash();
      const result = await env.exec(
        'printf "Аня\\nБорис\\n" | while read n; do echo "Привет, $n (${#n})"; done',
      );
      expect(result.stdout).toBe("Привет, Аня (3)\nПривет, Борис (5)\n");
      expect(result.stderr).toBe("");
    });

    it("that matches patterns and counts characters", async () => {
      const env = new Bash();
      const result = await env.exec(
        'read answer\ncase "$answer" in да) echo "ok ${#answer}";; *) echo no;; esac',
        { stdin: "да\n" },
      );
      expect(result.stdout).toBe("ok 2\n");
      expect(result.stderr).toBe("");
    });

    it("into several variables and an array", async () => {
      const env = new Bash();
      const result = await env.exec(
        'read a b <<< "Аня Борис Вера"\nread -a arr <<< "яблоко груша"\necho "[$a] [$b] [${arr[1]}]"',
      );
      expect(result.stdout).toBe("[Аня] [Борис Вера] [груша]\n");
      expect(result.stderr).toBe("");
    });

    it("split by a non-ASCII IFS character", async () => {
      const env = new Bash();
      const result = await env.exec(
        'IFS=я read a b <<< "Аня Борис"\necho "[$a|$b]"',
      );
      expect(result.stdout).toBe("[Ан| Борис]\n");
      expect(result.stderr).toBe("");
    });

    it("keeping backslash escapes intact", async () => {
      const env = new Bash();
      const result = await env.exec(
        "read a <<< 'Бо\\рис'\nread -r b <<< 'Бо\\рис'\necho \"[$a] [$b]\"",
      );
      expect(result.stdout).toBe("[Борис] [Бо\\рис]\n");
      expect(result.stderr).toBe("");
    });
  });

  describe("counts characters, not bytes", () => {
    it("with -n", async () => {
      const env = new Bash();
      const result = await env.exec(
        'read -n 1 c; read -n 2 d; echo "[$c] [$d]"',
        {
          stdin: "Аня\n",
        },
      );
      expect(result.stdout).toBe("[А] [ня]\n");
      expect(result.stderr).toBe("");
    });

    it("with -n across a backslash escape", async () => {
      const env = new Bash();
      const result = await env.exec("read -n 3 x <<< 'аб\\вг'\necho \"[$x]\"");
      expect(result.stdout).toBe("[абв]\n");
      expect(result.stderr).toBe("");
    });

    it("with -N", async () => {
      const env = new Bash();
      const result = await env.exec('read -N 2 c; echo "[$c]"', {
        stdin: "Аня\n",
      });
      expect(result.stdout).toBe("[Ан]\n");
      expect(result.stderr).toBe("");
    });

    it("with -N at end of input", async () => {
      const env = new Bash();
      const result = await env.exec('read -N 5 c; echo "$? [$c]"', {
        stdin: "Аня",
      });
      expect(result.stdout).toBe("1 [Аня]\n");
      expect(result.stderr).toBe("");
    });

    it("leaving the rest for the next read", async () => {
      const env = new Bash();
      const result = await env.exec(
        'read -n 1 first; read rest; echo "[$first] [$rest]"',
        { stdin: "Ёжик\n" },
      );
      expect(result.stdout).toBe("[Ё] [жик]\n");
      expect(result.stderr).toBe("");
    });
  });

  it("ends the line at the first byte of a multi-character -d", async () => {
    const env = new Bash();
    const result = await env.exec(
      'printf "one,two;three" | { read -d ",;" a; read -d ";" b; echo "[$a] [$b]"; }',
    );
    expect(result.stdout).toBe("[one] [two]\n");
    expect(result.stderr).toBe("");
  });

  it("keeps bytes that are not valid UTF-8", async () => {
    const env = new Bash();
    const result = await env.exec('read x; echo "${#x}"', {
      stdin: "\xff\xfe\n",
      stdinKind: "bytes",
    });
    expect(result.stdout).toBe("2\n");
    expect(result.stderr).toBe("");
  });
});
