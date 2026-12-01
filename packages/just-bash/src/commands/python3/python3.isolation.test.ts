import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("python3 isolation flags", () => {
  it("should accept -I before -c", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 -I -c 'print(1)'`);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("1\n");
    expect(result.exitCode).toBe(0);
  });

  it("should accept bundled -Ic", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 -Ic 'print(1)'`);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("1\n");
    expect(result.exitCode).toBe(0);
  });

  it("should accept bundled -IE before -c", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 -IE -c 'print(1)'`);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("1\n");
    expect(result.exitCode).toBe(0);
  });

  it("should accept -E, -s and -P before -c", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    for (const flag of ["-E", "-s", "-P"]) {
      const result = await bash.exec(`python3 ${flag} -c 'print(1)'`);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("1\n");
      expect(result.exitCode).toBe(0);
    }
  });

  it("should accept -I before a script file", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    await bash.writeFile("/tmp/iso.py", "print('from script')\n");
    const result = await bash.exec("python3 -I /tmp/iso.py");
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("from script\n");
    expect(result.exitCode).toBe(0);
  });

  it(
    "accepts standalone and attached -m with module arguments",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      for (const option of ["-I -m json.tool", "-mjson.tool", "-Imjson.tool"]) {
        const result = await bash.exec(
          `echo '{"z": 1, "a": 2}' | python3 ${option} --sort-keys`,
        );
        expect(result.stderr, option).toBe("");
        expect(result.stdout, option).toBe('{\n    "a": 2,\n    "z": 1\n}\n');
        expect(result.exitCode, option).toBe(0);
      }
    },
  );

  it.each([
    "-IV",
    "-I -V",
    "-VV",
    "-IVc 'print(1)'",
    "-IVc'print(1)'",
    "-IVmjson.tool",
    "-V -m json.tool",
    "-V -- -Z",
  ])("shows version for %s", async (args) => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 ${args}`);
    expect(result.stdout).toBe("Python 3.13.2 (Emscripten)\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("should accept -c with attached code", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 -c'print(1)'`);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("1\n");
    expect(result.exitCode).toBe(0);
  });

  it(
    "preserves script arguments after standalone and bundled -c",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      for (const option of [
        "-c 'import sys; print(sys.argv)'",
        "-Ic 'import sys; print(sys.argv)'",
        "-Ic'import sys; print(sys.argv)'",
      ]) {
        const result = await bash.exec(`python3 ${option} -Z --`);
        expect(result.stdout, option).toBe("['-c', '-Z', '--']\n");
        expect(result.stderr, option).toBe("");
        expect(result.exitCode, option).toBe(0);
      }
    },
  );

  it("accepts an empty -c operand", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    for (const option of ["-c", "-Ic"]) {
      const result = await bash.exec(`python3 ${option} ''`);
      expect(result.stdout, option).toBe("");
      expect(result.stderr, option).toBe("");
      expect(result.exitCode, option).toBe(0);
    }
  });

  it(
    "reads stdin after -I - and preserves trailing arguments",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      for (const option of ["-I -", "-I -- -"]) {
        const result = await bash.exec(
          `echo 'import sys; print(sys.argv)' | python3 ${option} foo -Z`,
        );
        expect(result.stdout, option).toBe("['-', 'foo', '-Z']\n");
        expect(result.stderr, option).toBe("");
        expect(result.exitCode, option).toBe(0);
      }
    },
  );

  it("stops option parsing at --", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    await bash.writeFile("/tmp/-iso.py", "import sys; print(sys.argv)\n");
    const result = await bash.exec("cd /tmp; python3 -I -- -iso.py -Z");
    expect(result.stdout).toBe("['-iso.py', '-Z']\n");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it(
    "reads stdin when -- has no script operand",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      const result = await bash.exec(`echo 'print(42)' | python3 -I --`);
      expect(result.stdout).toBe("42\n");
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    },
  );

  it.each([
    ["-Z", "-Z"],
    ["-IZ", "-IZ"],
    ["-IVZ", "-IVZ"],
    ["-V -Z", "-Z"],
    ["--version -Z", "-Z"],
  ])("rejects unknown options in %s", async (args, unknownOption) => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 ${args}`);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `python3: unrecognized option '${unknownOption}'\n`,
    );
    expect(result.exitCode).toBe(2);
  });

  it.each([
    ["-c", "c"],
    ["-m", "m"],
    ["-Ic", "c"],
    ["-Im", "m"],
    ["-IVc", "c"],
    ["-IVm", "m"],
    ["-V -c", "c"],
    ["--version -m", "m"],
  ])("requires an operand for %s", async (args, option) => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 ${args}`);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `python3: option requires an argument -- '${option}'\n`,
    );
    expect(result.exitCode).toBe(2);
  });

  it(
    "should error like bare python3 when only -I is given",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      const result = await bash.exec("python3 -I");
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        "python3: no input provided (use -c CODE, -m MODULE, or provide a script file)\n",
      );
      expect(result.exitCode).toBe(2);
    },
  );

  it(
    "should keep PYTHONPATH out of sys.path under -I",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      const result = await bash.exec(`
export PYTHONPATH=/tmp/evil
python3 -I -c 'import os, sys; print(os.environ["PYTHONPATH"]); print("/tmp/evil" in sys.path)'
`);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("/tmp/evil\nFalse\n");
      expect(result.exitCode).toBe(0);
    },
  );

  it(
    "should still load stdlib from the zip under -I",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      const result = await bash.exec(
        `python3 -I -c 'import json; print(json.__file__)'`,
      );
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("/lib/python313.zip/json/__init__.pyc\n");
      expect(result.exitCode).toBe(0);
    },
  );

  it("does not change sys.flags", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const program = `-c 'import sys; print(sys.flags)'`;
    const baseline = await bash.exec(`python3 ${program}`);
    const flagged = await bash.exec(`python3 -IEsP ${program}`);
    expect(baseline.stdout).toMatch(/^sys\.flags\(.+\)\n$/);
    expect(baseline.stderr).toBe("");
    expect(baseline.exitCode).toBe(0);
    expect(flagged.stdout).toBe(baseline.stdout);
    expect(flagged.stderr).toBe("");
    expect(flagged.exitCode).toBe(0);
  });

  it("documents the compatibility-only options", async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec("python3 --help");
    expect(result.stdout).toBe(
      [
        "python3 - Execute Python code via CPython Emscripten",
        "",
        "Usage: python3 [OPTIONS] [-c CODE | -m MODULE | FILE] [ARGS...]",
        "",
        "Description:",
        "  Execute Python code using CPython compiled to WebAssembly via Emscripten.",
        "",
        "  This command runs Python in an isolated environment with access to",
        "  the virtual filesystem. Standard library modules are available.",
        "",
        "Options:",
        "  -c CODE     Execute CODE as Python script",
        "  -m MODULE   Run library module as a script",
        "  -I          Accepted for compatibility (does not enable isolated mode)",
        "  -E          Accepted for compatibility (does not alter environment handling)",
        "  -s          Accepted for compatibility (user site not added to sys.path)",
        "  -P          Accepted for compatibility (script directory not added to sys.path)",
        "  --version   Show Python version",
        "  --help      Show this help",
        "",
        "Examples:",
        '  python3 -c "print(1 + 2)"',
        '  python3 -c "import sys; print(sys.version)"',
        "  python3 script.py",
        "  python3 script.py arg1 arg2",
        `  echo 'print("hello")' | python3`,
        "",
        "Notes:",
        "  CPython runs in WebAssembly, so execution may be slower than native Python.",
        "  Standard library modules are available (no pip install).",
        "  Maximum execution time is 30 seconds by default.",
        "  sys.path is fixed: it excludes the working and script directories,",
        "  user site-packages, and any user-supplied PYTHONPATH.",
        "  These compatibility flags do not change sys.flags or environment handling.",
        "",
      ].join("\n"),
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
