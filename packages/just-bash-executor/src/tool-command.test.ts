import { Bash } from "just-bash";
import { describe, expect, it } from "vitest";
import { createExecutor } from "./create-executor.js";
import { parseToolArgs } from "./parse-tool-args.js";
import {
  buildNamespaceCommands,
  camelToKebab,
  parseToolCliArgs,
} from "./tool-command.js";
import type { ExecutorConfig } from "./types.js";

function javascriptWithInvokeTool(
  invokeTool: (
    path: string,
    argsJson: string,
    abortSignal: AbortSignal,
  ) => Promise<string>,
): NonNullable<
  NonNullable<ConstructorParameters<typeof Bash>[0]>["javascript"]
> {
  return { invokeTool } as unknown as NonNullable<
    NonNullable<ConstructorParameters<typeof Bash>[0]>["javascript"]
  >;
}

// ── camelToKebab ────────────────────────────────────────────────

describe("camelToKebab", () => {
  it("converts camelCase to kebab-case", () => {
    expect(camelToKebab("listPets")).toBe("list-pets");
    expect(camelToKebab("getPetById")).toBe("get-pet-by-id");
    expect(camelToKebab("createUser")).toBe("create-user");
  });

  it("leaves single words unchanged", () => {
    expect(camelToKebab("add")).toBe("add");
    expect(camelToKebab("list")).toBe("list");
  });

  it("handles consecutive uppercase (acronyms)", () => {
    expect(camelToKebab("parseXMLDocument")).toBe("parse-xml-document");
    expect(camelToKebab("getHTTPResponse")).toBe("get-http-response");
  });

  it("handles already-lowercase", () => {
    expect(camelToKebab("already-kebab")).toBe("already-kebab");
  });
});

// ── parseToolCliArgs ────────────────────────────────────────────

describe("parseToolCliArgs", () => {
  it("parses key=value pairs", () => {
    const result = parseToolCliArgs(["a=1", "b=2"], "");
    expect(result).toEqual({ a: 1, b: 2 });
  });

  it("parses --key value flags", () => {
    const result = parseToolCliArgs(["--a", "1", "--b", "2"], "");
    expect(result).toEqual({ a: 1, b: 2 });
  });

  it("parses --key=value flags", () => {
    const result = parseToolCliArgs(["--a=1", "--b=2"], "");
    expect(result).toEqual({ a: 1, b: 2 });
  });

  it("parses --json flag", () => {
    const result = parseToolCliArgs(["--json", '{"a":1,"b":2}'], "");
    expect(result).toEqual({ a: 1, b: 2 });
  });

  it("parses --json=value flag", () => {
    const result = parseToolCliArgs(['--json={"a":1}'], "");
    expect(result).toEqual({ a: 1 });
  });

  it("errors on malformed --json", () => {
    expect(() => parseToolCliArgs(["--json", '{"a":'], "")).toThrow(
      "Invalid --json value",
    );
  });

  it("errors when --json is not an object", () => {
    expect(() => parseToolCliArgs(["--json", "[1,2,3]"], "")).toThrow(
      "--json must be a JSON object",
    );
  });

  it("returns empty object for no args", () => {
    const result = parseToolCliArgs([], "");
    expect(result).toEqual({});
  });

  it("coerces values: numbers", () => {
    const result = parseToolCliArgs(["a=42", "b=3.14", "c=-5"], "");
    expect(result).toEqual({ a: 42, b: 3.14, c: -5 });
  });

  it("coerces values: booleans", () => {
    const result = parseToolCliArgs(["a=true", "b=false"], "");
    expect(result).toEqual({ a: true, b: false });
  });

  it("coerces values: null", () => {
    const result = parseToolCliArgs(["a=null"], "");
    expect(result).toEqual({ a: null });
  });

  it("coerces values: arrays", () => {
    const result = parseToolCliArgs(["a=[1,2,3]"], "");
    expect(result).toEqual({ a: [1, 2, 3] });
  });

  it("keeps strings as strings", () => {
    const result = parseToolCliArgs(["name=hello", "path=/tmp/file"], "");
    expect(result).toEqual({ name: "hello", path: "/tmp/file" });
  });

  it("handles empty value", () => {
    const result = parseToolCliArgs(["a="], "");
    expect(result).toEqual({ a: "" });
  });

  it("parses single JSON positional arg", () => {
    const result = parseToolCliArgs(['{"a":1,"b":2}'], "");
    expect(result).toEqual({ a: 1, b: 2 });
  });

  it("errors on malformed positional JSON", () => {
    expect(() => parseToolCliArgs(['{"a":'], "")).toThrow(
      "Invalid positional JSON",
    );
  });

  it("parses piped stdin JSON as base", () => {
    const result = parseToolCliArgs([], '{"a":1,"b":2}');
    expect(result).toEqual({ a: 1, b: 2 });
  });

  it("explicit args override stdin", () => {
    const result = parseToolCliArgs(["a=99"], '{"a":1,"b":2}');
    expect(result).toEqual({ a: 99, b: 2 });
  });

  it("--json overrides stdin", () => {
    const result = parseToolCliArgs(["--json", '{"a":99}'], '{"a":1,"b":2}');
    expect(result).toEqual({ a: 99, b: 2 });
  });

  it("flags override --json", () => {
    const result = parseToolCliArgs(["--json", '{"a":1,"b":2}', "a=99"], "");
    expect(result).toEqual({ a: 99, b: 2 });
  });

  it("boolean flags (no value)", () => {
    const result = parseToolCliArgs(["--verbose", "--debug"], "");
    expect(result).toEqual({ verbose: true, debug: true });
  });

  it("returns help sentinel for --help", () => {
    const result = parseToolCliArgs(["--help"], "");
    expect(typeof result).toBe("symbol");
  });

  it("ignores non-JSON stdin", () => {
    const result = parseToolCliArgs(["a=1"], "not json at all");
    expect(result).toEqual({ a: 1 });
  });

  it("errors on dangling --json without a value", () => {
    expect(() => parseToolCliArgs(["--json"], "")).toThrow(
      "Invalid --json value",
    );
  });

  it("returns null-prototype objects and resists __proto__ keys", () => {
    const res = parseToolCliArgs(
      [
        "--json",
        '{"__proto__":{"polluted":"yes"},"constructor":"bad","ok":1}',
        "--prototype=2",
      ],
      '{"__proto__":{"polluted":"stdin"}}',
    );
    expect(typeof res).toBe("object");
    expect(Object.getPrototypeOf(res)).toBeNull();
    expect("polluted" in Object.prototype).toBe(false);
  });

  it("buildNamespaceCommands skips tools with empty namespace or empty subcommand name", () => {
    const cmds = buildNamespaceCommands(
      [{ path: ".leading" }, { path: "trailing." }, { path: "valid.cmd" }],
      async () => "{}",
    );
    expect(cmds.map((c) => c.name)).toEqual(["valid"]);
  });

  it("parses negative numeric values after --key flags and resists seeded hostile args", () => {
    expect(parseToolCliArgs(["--a", "-5", "--b", "-3.14"], "")).toEqual({
      a: -5,
      b: -3.14,
    });

    let state = 0x2b11 >>> 0;
    const next = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const tokens = [
      "--a",
      "--json",
      "--help",
      "--__proto__",
      "--constructor",
      "-5",
      "true",
      "null",
      '{"a":1}',
      '{"__proto__":{"polluted":1}}',
      "a=1",
      "__proto__=1",
      "=x",
      "--=x",
      "--",
    ];
    for (let i = 0; i < 500; i++) {
      const n = Math.floor(next() * 6);
      const args: string[] = [];
      for (let j = 0; j < n; j++) {
        args.push(tokens[Math.floor(next() * tokens.length)]);
      }
      try {
        const parsed = parseToolCliArgs(args, '{"__proto__":{"polluted":2}}');
        if (typeof parsed === "object") {
          expect(Object.getPrototypeOf(parsed)).toBeNull();
        }
      } catch {
        // Expected on invalid JSON / missing --json argument
      }
    }
    expect("polluted" in Object.prototype).toBe(false);
  });

  it("createExecutor isolates prototype-key tool paths and turns serialization errors into exitCode 1", async () => {
    const tools = JSON.parse(
      '{"ns.__proto__":{}, "ns.toString":{}, "ns.constructor":{}}',
    ) as Record<string, { execute: (a: unknown) => unknown }>;
    for (const key of Object.keys(tools)) {
      tools[key] = { execute: (a: unknown) => ({ got: a }) };
    }
    tools["edge.bigint"] = { execute: () => ({ n: 1n }) };
    tools["edge.undef"] = { execute: () => undefined };

    const executor = await createExecutor({ tools });
    const sig = new AbortController().signal;
    for (const badPath of ["toString", "constructor", "valueOf", "__proto__"]) {
      await expect(executor.invokeTool(badPath, "{}", sig)).rejects.toThrow(
        /Unknown tool/,
      );
    }
    expect(await executor.invokeTool("edge.undef", "", sig)).toBe("");

    const bash = new Bash({
      customCommands: executor.commands,
      javascript: javascriptWithInvokeTool(executor.invokeTool),
    });
    const bigRes = await bash.exec("edge bigint");
    expect(bigRes.exitCode).toBe(1);
    expect(bigRes.stderr).toContain("BigInt");
    const undefRes = await bash.exec("edge undef");
    expect(undefRes.exitCode).toBe(0);
    expect(undefRes.stdout).toBe("");
  });

  it("invokeTool returns empty string for non-JSON-serializable values, parses args as null-prototype, and honors pre-aborted signals", async () => {
    let executedOnAbort = false;
    const executor = await createExecutor({
      tools: {
        "ret.fn": { execute: () => () => 1 },
        "ret.sym": { execute: () => Symbol("x") },
        "ret.abort": {
          execute: () => {
            executedOnAbort = true;
            return { ok: true };
          },
        },
      },
    });
    const sig = new AbortController().signal;
    expect(await executor.invokeTool("ret.fn", "", sig)).toBe("");
    expect(await executor.invokeTool("ret.sym", "", sig)).toBe("");

    const parsed = parseToolArgs(
      '{"__proto__":{"polluted":"yes"},"nested":{"a":1}}',
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.getPrototypeOf(parsed.nested)).toBeNull();
    expect("polluted" in Object.prototype).toBe(false);

    const ac = new AbortController();
    ac.abort();
    await expect(
      executor.invokeTool("ret.abort", "{}", ac.signal),
    ).rejects.toThrow();
    expect(executedOnAbort).toBe(false);

    // Unknown prototype-chain subcommands on a namespace must fail closed (never resolve Object.prototype)
    const cleanExec = await createExecutor({
      tools: { "clean.ok": { execute: () => ({ ok: 1 }) } },
    });
    const cleanBash = new Bash({ customCommands: cleanExec.commands });
    for (const pk of [
      "constructor",
      "prototype",
      "__proto__",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ]) {
      const r = await cleanBash.exec(`clean ${pk}`);
      expect(r.exitCode, `clean ${pk} must reject`).toBe(1);
      expect(r.stderr).toContain(`unknown command "${pk}"`);
    }
  });
});

// ── Integration: Bash with tool commands ────────────────────────

async function makeBashWith(
  tools: ExecutorConfig["tools"],
  opts: { exposeToolsAsCommands?: boolean } = {},
): Promise<Bash> {
  const executor = await createExecutor({
    tools,
    exposeToolsAsCommands: opts.exposeToolsAsCommands,
  });
  return new Bash({
    customCommands: executor.commands,
    javascript: javascriptWithInvokeTool(executor.invokeTool),
  });
}

async function createBashWithInlineTools(): Promise<Bash> {
  return makeBashWith({
    "math.add": {
      description: "Add two numbers",
      execute: (args: { a: number; b: number }) => ({
        sum: args.a + args.b,
      }),
    },
    "math.multiply": {
      description: "Multiply two numbers",
      execute: (args: { a: number; b: number }) => ({
        product: args.a * args.b,
      }),
    },
    "util.echo": {
      description: "Echo arguments back",
      execute: (args: unknown) => args,
    },
  });
}

describe("tool namespace commands", () => {
  it("invokes tool via key=value args", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math add a=1 b=2");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('{"sum":3}\n');
  });

  it("invokes tool via --key value flags", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math add --a 1 --b 2");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('{"sum":3}\n');
  });

  it("invokes tool via --key=value flags", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math add --a=1 --b=2");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('{"sum":3}\n');
  });

  it("invokes tool via --json flag", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec(`math add --json '{"a":10,"b":20}'`);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('{"sum":30}\n');
  });

  it("fails closed on malformed explicit JSON", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec(`math add --json '{"a":'`);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("Invalid --json value");
  });

  it("invokes tool via piped stdin JSON", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec(`echo '{"a":5,"b":3}' | math add`);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('{"sum":8}\n');
  });

  it("pipes tool output to jq", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math add a=1 b=2 | jq -r .sum");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("3\n");
  });

  it("shows namespace help with --help", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math --help");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Executor tools: math");
    expect(r.stdout).toContain("COMMANDS");
    expect(r.stdout).toContain("add");
    expect(r.stdout).toContain("multiply");
    expect(r.stdout).toContain("Add two numbers");
  });

  it("shows namespace help with no args", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("COMMANDS");
  });

  it("shows subcommand help", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math add --help");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("Add two numbers");
    expect(r.stdout).toContain("USAGE");
    expect(r.stdout).toContain("EXAMPLES");
    expect(r.stdout).toContain("--json");
    expect(r.stdout).toContain("math add");
  });

  it("errors on unknown subcommand", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math nonexistent");
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('unknown command "nonexistent"');
    expect(r.stderr).toContain("--help");
  });

  it("errors on tool execution failure", async () => {
    const bash = await makeBashWith({
      "fail.now": {
        execute: () => {
          throw new Error("something broke");
        },
      },
    });
    const r = await bash.exec("fail now");
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("something broke");
  });

  it("registers multiple namespaces", async () => {
    const bash = await createBashWithInlineTools();
    // math namespace
    const r1 = await bash.exec("math add a=1 b=2");
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout).toBe('{"sum":3}\n');

    // util namespace
    const r2 = await bash.exec(`util echo --json '{"hello":"world"}'`);
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout).toBe('{"hello":"world"}\n');

    // second subcommand in same namespace
    const r3 = await bash.exec("math multiply a=3 b=4");
    expect(r3.exitCode).toBe(0);
    expect(r3.stdout).toBe('{"product":12}\n');
  });

  it("does not register commands when exposeToolsAsCommands is false", async () => {
    const bash = await makeBashWith(
      {
        "calc.add": {
          execute: (args: { a: number; b: number }) => ({
            sum: args.a + args.b,
          }),
        },
      },
      { exposeToolsAsCommands: false },
    );
    const r = await bash.exec("calc add a=1 b=2");
    expect(r.exitCode).toBe(127);
    expect(r.stderr).toContain("not found");
  });

  it("handles camelCase subcommand aliases", async () => {
    const bash = await makeBashWith({
      "api.listUsers": {
        description: "List all users",
        execute: () => [{ name: "Alice" }],
      },
    });
    // kebab-case works
    const r1 = await bash.exec("api list-users");
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout).toContain("Alice");

    // original camelCase also works
    const r2 = await bash.exec("api listUsers");
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout).toContain("Alice");
  });

  it("chains tool output through jq in a pipeline", async () => {
    const bash = await createBashWithInlineTools();
    const r = await bash.exec("math add a=10 b=20 | jq -r .sum");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("30\n");
  });

  it("forwards js-exec cancellation to inline tools", async () => {
    let observedAbort = false;
    const executor = await createExecutor({
      tools: {
        "wait.forever": {
          execute: async (_args, { abortSignal }) => {
            await new Promise<void>((resolve) => {
              abortSignal.addEventListener(
                "abort",
                () => {
                  observedAbort = true;
                  resolve();
                },
                { once: true },
              );
            });
          },
        },
      },
    });
    const controller = new AbortController();
    const invocation = executor.invokeTool(
      "wait.forever",
      "",
      controller.signal,
    );
    controller.abort();

    await expect(invocation).rejects.toMatchObject({ name: "AbortError" });
    expect(observedAbort).toBe(true);
  });

  it("converts nested JSON values in parseToolCliArgs to null-prototype objects", () => {
    const fromFlag = parseToolCliArgs(
      ['--nested={"__proto__":{"polluted":true},"inner":{"a":1}}'],
      "",
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(fromFlag)).toBeNull();
    expect(Object.getPrototypeOf(fromFlag.nested)).toBeNull();
    expect(
      Object.getPrototypeOf((fromFlag.nested as Record<string, unknown>).inner),
    ).toBeNull();

    const fromJsonFlag = parseToolCliArgs(
      ["--json", '{"nested":{"b":2}}'],
      "",
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(fromJsonFlag.nested)).toBeNull();

    const fromStdin = parseToolCliArgs([], '{"nested":{"c":3}}') as Record<
      string,
      unknown
    >;
    expect(Object.getPrototypeOf(fromStdin.nested)).toBeNull();

    const fromPositional = parseToolCliArgs(
      ['{"nested":{"d":4}}'],
      "",
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(fromPositional.nested)).toBeNull();
    expect((Object.prototype as Record<string, unknown>).polluted).toBe(
      undefined,
    );
  });
});
