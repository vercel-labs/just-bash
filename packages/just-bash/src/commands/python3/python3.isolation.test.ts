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

  it("passes --help after a script file", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    await bash.writeFile("/tmp/iso.py", "import sys; print(sys.argv)\n");
    for (const flags of ["", "-I ", "-I -- "]) {
      const result = await bash.exec(`python3 ${flags}/tmp/iso.py --help`);
      expect(result.stdout, flags).toBe("['/tmp/iso.py', '--help']\n");
      expect(result.stderr, flags).toBe("");
      expect(result.exitCode, flags).toBe(0);
    }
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

  it("passes --help to modules", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    for (const flags of ["-m", "-I -m", "-Im"]) {
      const result = await bash.exec(`python3 ${flags} json.tool --help`);
      expect(result.stdout, flags).toContain("usage:");
      expect(result.stdout, flags).toContain("--sort-keys");
      expect(result.stderr, flags).toBe("");
      expect(result.exitCode, flags).toBe(0);
    }
  });

  it.each([
    "-m --help",
    "-Im --help",
  ])("treats --help as the module operand in %s", async (args) => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 ${args}`);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("python3: No module named '--help'\n");
    expect(result.exitCode).toBe(1);
  });

  it.each([
    "-IV",
    "-I -V",
    "-VV",
    "-IVc --help",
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

  it("handles -c code operands", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 -c'print(1)'`);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("1\n");
    expect(result.exitCode).toBe(0);
    const help = await bash.exec("python3 -Ic --help");
    expect(help.stdout).toBe("");
    expect(help.stderr).toMatch(/(?:TypeError|NameError):/);
    expect(help.exitCode).toBe(1);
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
        const result = await bash.exec(`python3 ${option} -Z --help --`);
        expect(result.stdout, option).toBe("['-c', '-Z', '--help', '--']\n");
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
          `echo 'import sys; print(sys.argv)' | python3 ${option} foo -Z --help`,
        );
        expect(result.stdout, option).toBe("['-', 'foo', '-Z', '--help']\n");
        expect(result.stderr, option).toBe("");
        expect(result.exitCode, option).toBe(0);
      }
    },
  );

  it("stops option parsing at --", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    await bash.writeFile("/tmp/-iso.py", "import sys; print(sys.argv)\n");
    const result = await bash.exec("cd /tmp; python3 -I -- -iso.py -Z --help");
    expect(result.stdout).toBe("['-iso.py', '-Z', '--help']\n");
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
    ["-IVZ --help", "-IVZ"],
    ["-IZh", "-IZh"],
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

  it("keeps isolation flags as no-ops", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const code = `-c 'import sys; print(sys.flags); print(sys.path); breakpoint(); sys.path.append("/tmp/added"); print(sys.path[-1])'`;
    const baseline = await bash.exec(`PYTHONBREAKPOINT=0 python3 ${code}`);
    const flagged = await bash.exec(`PYTHONBREAKPOINT=0 python3 -IEsP ${code}`);
    expect(baseline.stdout).toMatch(/^sys\.flags\(.+\)\n/);
    expect(baseline.stdout).toContain("\n/tmp/added\n");
    expect(baseline.stderr).toBe("");
    expect(baseline.exitCode).toBe(0);
    expect(flagged.stdout).toBe(baseline.stdout);
    expect(flagged.stderr).toBe("");
    expect(flagged.exitCode).toBe(0);
  });

  it.each([
    "--help",
    "-h",
    "-I --help",
    "-Ih",
    "-V --help",
    "-IhZ",
    "--help -Z",
  ])("shows help for %s and documents compatibility no-ops", async (args) => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`python3 ${args}`);
    expect(result.stdout).toContain("Usage: python3 [OPTIONS]");
    expect(result.stdout).toContain("-I          Compatibility no-op");
    expect(result.stdout).toContain("-E          Compatibility no-op");
    expect(result.stdout).toContain("-s          Compatibility no-op");
    expect(result.stdout).toContain("-P          Compatibility no-op");
    expect(result.stdout).toContain(
      "These flags do not change sys.flags, PYTHONBREAKPOINT handling, or sys.path.",
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
