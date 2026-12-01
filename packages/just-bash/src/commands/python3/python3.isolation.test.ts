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

  it("should accept -I before -m", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec(`echo '{"a": 1}' | python3 -I -m json.tool`);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain('"a": 1');
    expect(result.exitCode).toBe(0);
  });

  it("should accept -I before -V", { timeout: 60000 }, async () => {
    const bash = new Bash({ python: true });
    const result = await bash.exec("python3 -I -V");
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Python 3.13");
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
    "should still reject unknown bundled flags",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      const result = await bash.exec(`python3 -Ix -c 'print(1)'`);
      expect(result.stderr).toContain("unrecognized option");
      expect(result.exitCode).toBe(2);
    },
  );

  it(
    "should require an argument for bundled -c",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      const result = await bash.exec("python3 -Ic");
      expect(result.stderr).toContain("requires an argument");
      expect(result.exitCode).toBe(2);
    },
  );

  it(
    "should error like bare python3 when only -I is given",
    { timeout: 60000 },
    async () => {
      const bash = new Bash({ python: true });
      const result = await bash.exec("python3 -I");
      expect(result.stderr).toContain("no input provided");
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
python3 -I -c 'import sys; print(sys.path)'
`);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain("/tmp/evil");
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
      expect(result.stdout).toContain("/lib/python313.zip/json/__init__.pyc");
      expect(result.exitCode).toBe(0);
    },
  );
});
