import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";
import { InMemoryFs } from "../../fs/in-memory-fs/in-memory-fs.js";

// Note: These tests use CPython Emscripten which loads ~9MB WASM on first run.
// The first test will be slow, subsequent tests reuse the worker.

describe("python3 script files", () => {
  describe("script file execution", () => {
    it("should execute a Python script file", { timeout: 60000 }, async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/script.py << 'EOF'
print("Hello from script")
EOF`);
      const result = await env.exec("python3 /tmp/script.py");
      expect(result.stdout).toBe("Hello from script\n");
      expect(result.exitCode).toBe(0);
    });

    it("should pass arguments to script", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/args.py << 'EOF'
import sys
print(f"Args: {sys.argv[1:]}")
EOF`);
      const result = await env.exec("python3 /tmp/args.py foo bar baz");
      expect(result.stdout).toBe("Args: ['foo', 'bar', 'baz']\n");
      expect(result.exitCode).toBe(0);
    });

    it("should have correct sys.argv[0] for script file", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/argv0.py << 'EOF'
import sys
print(sys.argv[0])
EOF`);
      const result = await env.exec("python3 /tmp/argv0.py");
      expect(result.stdout).toBe("/tmp/argv0.py\n");
      expect(result.exitCode).toBe(0);
    });

    it("should error on missing script file", async () => {
      const env = new Bash({ python: true });
      const result = await env.exec("python3 /tmp/nonexistent.py");
      expect(result.stderr).toContain("can't open file");
      expect(result.exitCode).toBe(2);
    });

    it("should handle script with multiline code", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/multiline.py << 'EOF'
def greet(name):
    return f"Hello, {name}!"

result = greet("World")
print(result)
EOF`);
      const result = await env.exec("python3 /tmp/multiline.py");
      expect(result.stdout).toBe("Hello, World!\n");
      expect(result.exitCode).toBe(0);
    });

    it("should handle script with imports", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/imports.py << 'EOF'
import json
import math

data = {"pi": math.pi}
print(json.dumps(data))
EOF`);
      const result = await env.exec("python3 /tmp/imports.py");
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed.pi).toBeCloseTo(Math.PI, 5);
      expect(result.exitCode).toBe(0);
    });

    it("should handle script with syntax error", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/syntax_error.py << 'EOF'
print("hello"
EOF`);
      const result = await env.exec("python3 /tmp/syntax_error.py");
      expect(result.stderr).toContain("SyntaxError");
      expect(result.exitCode).toBe(1);
    });

    it("should handle script with runtime error", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/runtime_error.py << 'EOF'
x = 1 / 0
EOF`);
      const result = await env.exec("python3 /tmp/runtime_error.py");
      expect(result.stderr).toContain("ZeroDivisionError");
      expect(result.exitCode).toBe(1);
    });
  });
});

describe("python3 file I/O", () => {
  describe("file read/write", () => {
    it("should read files created by bash", async () => {
      const env = new Bash({ python: true });
      await env.exec('echo "content from bash" > /tmp/bashfile.txt');
      const result = await env.exec(
        `python3 -c "with open('/tmp/bashfile.txt') as f: print(f.read().strip())"`,
      );
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("content from bash\n");
      expect(result.exitCode).toBe(0);
    });

    it("should write files readable by bash", async () => {
      const env = new Bash({ python: true });
      const pyResult = await env.exec(
        `python3 -c "with open('/tmp/pyfile.txt', 'w') as f: f.write('content from python')"`,
      );
      expect(pyResult.stderr).toBe("");
      expect(pyResult.exitCode).toBe(0);
      const result = await env.exec("cat /tmp/pyfile.txt");
      expect(result.stdout).toBe("content from python");
      expect(result.exitCode).toBe(0);
    });

    it("should append to files", async () => {
      const env = new Bash({ python: true });
      await env.exec('echo "line1" > /tmp/append.txt');
      const pyResult = await env.exec(
        `python3 -c "with open('/tmp/append.txt', 'a') as f: f.write('line2\\n')"`,
      );
      expect(pyResult.stderr).toBe("");
      expect(pyResult.exitCode).toBe(0);
      const result = await env.exec("cat /tmp/append.txt");
      expect(result.stdout).toBe("line1\nline2\n");
      expect(result.exitCode).toBe(0);
    });

    it("should execute a file with runpy.run_path", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/runpy_target.py << 'EOF'
print(f"executed: {__file__}")
value = 42
EOF`);
      const result = await env.exec(
        `python3 -c "import runpy; result = runpy.run_path('/tmp/runpy_target.py'); print(result['value'])"`,
      );
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("executed: /tmp/runpy_target.py\n42\n");
      expect(result.exitCode).toBe(0);
    });

    it("should accept a Path in runpy.run_path", async () => {
      const env = new Bash({ python: true });
      await env.exec("echo 'value = 42' > /tmp/runpy_path.py");
      const result = await env.exec(
        `python3 -c "import runpy; from pathlib import Path; print(runpy.run_path(Path('/tmp/runpy_path.py'))['value'])"`,
      );
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("42\n");
      expect(result.exitCode).toBe(0);
    });
  });

  describe("directory operations", () => {
    it("should list directory contents", async () => {
      const env = new Bash({ python: true });
      await env.exec("mkdir -p /tmp/testdir");
      await env.exec("touch /tmp/testdir/a.txt /tmp/testdir/b.txt");
      const result = await env.exec(`python3 -c "
import os
files = sorted(os.listdir('/tmp/testdir'))
print(files)
"`);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("['a.txt', 'b.txt']\n");
      expect(result.exitCode).toBe(0);
    });

    it("should create directories", async () => {
      const env = new Bash({ python: true });
      const pyResult = await env.exec(
        "python3 -c \"import os; os.makedirs('/tmp/newdir/subdir', exist_ok=True)\"",
      );
      expect(pyResult.stderr).toBe("");
      expect(pyResult.exitCode).toBe(0);
      const result = await env.exec("ls -d /tmp/newdir/subdir");
      expect(result.stdout).toBe("/tmp/newdir/subdir\n");
      expect(result.exitCode).toBe(0);
    });
  });

  describe("module imports from files", () => {
    // Note: sys.path requires /host prefix because Python's import machinery
    // uses internal C-level operations that bypass our Python-level path patches.
    // Regular file operations (open, os.listdir, etc.) work with normal paths.
    it("should import local module with sys.path", async () => {
      const env = new Bash({ python: true });
      await env.exec(`cat > /tmp/mymodule.py << 'EOF'
def greet(name):
    return f"Hello, {name}!"
EOF`);
      await env.exec(`cat > /tmp/main.py << 'EOF'
import sys
sys.path.insert(0, '/host/tmp')
import mymodule
print(mymodule.greet("World"))
EOF`);
      const result = await env.exec("python3 /tmp/main.py");
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("Hello, World!\n");
      expect(result.exitCode).toBe(0);
    });
  });

  describe("oversized host file reads", () => {
    // The worker bridge caps a single result at 8 MiB (Size.DATA_BUFFER).
    const BRIDGE_LIMIT = 8 * 1024 * 1024;

    it(
      "reads a file exactly at the 8 MiB bridge limit",
      { timeout: 60000 },
      async () => {
        const fs = new InMemoryFs();
        fs.writeFileSync("/a.bin", new Uint8Array(BRIDGE_LIMIT));
        const env = new Bash({ python: true, fs });
        const result = await env.exec(
          `python3 -c "from pathlib import Path; print(len(Path('/a.bin').read_bytes()))"`,
        );
        expect(result.stdout).toBe(`${BRIDGE_LIMIT}\n`);
        expect(result.exitCode).toBe(0);
      },
    );

    it(
      "reports file-too-large instead of file-not-found one byte over the limit",
      { timeout: 60000 },
      async () => {
        const fs = new InMemoryFs();
        fs.writeFileSync("/b.bin", new Uint8Array(BRIDGE_LIMIT + 1));
        const env = new Bash({ python: true, fs });
        const result = await env.exec(
          `python3 -c "from pathlib import Path; print(len(Path('/b.bin').read_bytes()))"`,
        );
        expect(result.stderr).toContain("[Errno 22]");
        expect(result.stderr).toContain("File too large");
        expect(result.exitCode).toBe(1);
      },
    );

    it(
      "still reports file-not-found for a missing file",
      { timeout: 60000 },
      async () => {
        const env = new Bash({ python: true });
        const result = await env.exec(
          `python3 -c "from pathlib import Path; print(len(Path('/nope.bin').read_bytes()))"`,
        );
        expect(result.stderr).toContain("FileNotFoundError");
        expect(result.exitCode).toBe(1);
      },
    );
  });
});
