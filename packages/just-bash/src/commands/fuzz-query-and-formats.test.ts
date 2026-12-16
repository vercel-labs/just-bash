import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { ReadWriteFs } from "../fs/read-write-fs/read-write-fs.js";

// Deterministic Mulberry32 PRNG for reproducible fuzzing.
const SEED = Number(process.env.FUZZ_SEED ?? 0x5eed1001);
const SCALE = Math.max(1, Number(process.env.FUZZ_SCALE ?? 1));

interface Rng {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
}

function createRng(seed: number): Rng {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(this.next() * items.length)];
    },
  };
}

const OBJECT_PROTO_BASELINE = Object.getOwnPropertyNames(Object.prototype)
  .sort()
  .join(",");
const ARRAY_PROTO_BASELINE = Object.getOwnPropertyNames(Array.prototype)
  .sort()
  .join(",");

function assertNoPrototypePollution(): void {
  expect(Object.getOwnPropertyNames(Object.prototype).sort().join(",")).toBe(
    OBJECT_PROTO_BASELINE,
  );
  expect(Object.getOwnPropertyNames(Array.prototype).sort().join(",")).toBe(
    ARRAY_PROTO_BASELINE,
  );
  expect("polluted" in Object.prototype).toBe(false);
}

function assertCleanOutput(
  stdout: string,
  stderr: string,
  maxOut: number,
): void {
  expect(stdout.length).toBeLessThanOrEqual(maxOut + 256);
  const combined = `${stdout}\n${stderr}`;
  expect(combined).not.toContain("[native code]");
  expect(combined).not.toContain("Maximum call stack");
  expect(combined).not.toContain("Invalid string length");
  assertNoPrototypePollution();
}

function createFuzzBash(
  files?: Record<string, string>,
  limits?: {
    maxStringLength?: number;
    maxOutputSize?: number;
    maxJqIterations?: number;
    maxQueryDepth?: number;
    maxArrayElements?: number;
  },
): Bash {
  return new Bash({
    files,
    executionLimits: {
      maxStringLength: limits?.maxStringLength ?? 32_768,
      maxOutputSize: limits?.maxOutputSize ?? 32_768,
      maxInputBytes: 256 * 1024,
      maxLoopIterations: 3000,
      maxCommandCount: 200,
      maxJqIterations: limits?.maxJqIterations ?? 3000,
      maxQueryDepth: limits?.maxQueryDepth ?? 1000,
      maxArrayElements: limits?.maxArrayElements ?? 1000,
    },
  });
}

describe("fuzz: query engine and structured formats (jq, yq, xan)", () => {
  describe("jq DAG, string amplification, format builtins, and recursion bounds", () => {
    it("bounds DAG serialization and structural comparisons under small string/iteration limits", async () => {
      const bash = createFuzzBash(undefined, {
        maxStringLength: 8192,
        maxOutputSize: 8192,
        maxJqIterations: 2000,
      });

      const limitCases = [
        `jq 'reduce range(22) as $i ([1]; [., .]) | @json | length'`,
        `jq 'reduce range(22) as $i ([1]; [., .]) | tojson | length'`,
        `jq 'reduce range(22) as $i ([1]; [., .]) | tostring | length'`,
        `jq 'reduce range(22) as $i ([1]; [., .]) | [., .] | unique | length'`,
        `jq 'reduce range(22) as $i ([1]; [., .]) | [.] - [.] | length'`,
        `jq 'reduce range(22) as $i ([1]; [., .]) | "\\(.)" | length'`,
        `jq 'reduce range(22) as $i ([1]; [., .]) | error(.)'`,
        `jq '(reduce range(22) as $i ([1]; [., .])) as $a | (reduce range(22) as $i ([1]; [., .])) as $b | $a == $b'`,
        `jq '(reduce range(22) as $i ([1]; [., .])) as $a | (reduce range(22) as $i ([1]; [., .])) as $b | $a | contains($b)'`,
        `jq '(reduce range(22) as $i ([1]; [., .])) as $a | (reduce range(22) as $i ([1]; [., .])) as $b | [$a, $b] | sort'`,
        `jq '(reduce range(22) as $i ([1]; [., .])) as $a | (reduce range(22) as $i ([1]; [., .])) as $b | [$a] | index([$b])'`,
      ];

      for (const cmd of limitCases) {
        const res = await bash.exec(cmd, { stdin: "null" });
        expect(res.exitCode).toBe(126);
        assertCleanOutput(res.stdout, res.stderr, 8192);
      }
    });

    it("bounds sub/gsub and @-format string amplification", async () => {
      const bash = createFuzzBash(undefined, {
        maxStringLength: 8192,
        maxOutputSize: 8192,
      });

      const ampCases: Array<{ cmd: string; stdin?: string }> = [
        {
          cmd: `jq '("${"a".repeat(2000)}" | gsub("a"; "${"x".repeat(500)}")) | length'`,
        },
        {
          cmd: `jq '("${"a".repeat(4000)}" | sub(".*"; "${"$&".repeat(10)}")) | length'`,
        },
        { cmd: `jq '("${'\\"'.repeat(2000)}" | @html) | length'` },
        {
          cmd: `jq '@sh | @sh | @sh | @sh | @sh | length'`,
          stdin: JSON.stringify("'".repeat(200)),
        },
        {
          cmd: `jq '("${"!".repeat(3000)}" | @uri) | length'`,
        },
        {
          cmd: `jq '("${"a".repeat(2000)}" | @base64 | @base64 | @base64 | @base64 | @base64) | length'`,
        },
        {
          cmd: `jq '[range(200)] | map("${"a".repeat(100)}") | @tsv | length'`,
        },
        {
          cmd: `jq '[range(200)] | map("${'\\"'.repeat(100)}") | @csv | length'`,
        },
        {
          cmd: `jq -n '0 | strftime("${"%A".repeat(2500)}") | length'`,
        },
        {
          cmd: `jq -n 'reduce range(22) as $i ([1]; [., .]) | flatten | length'`,
        },
        {
          cmd: `jq -n '[range(30) | "${"a".repeat(500)}"] | add | length'`,
        },
        {
          cmd: `jq -n '[range(30) | [range(100)]] | add | length'`,
        },
        {
          cmd: `jq -n 'setpath([2000000]; 1) | length'`,
        },
        {
          cmd: `jq -n '.[2000000] = 1 | length'`,
        },
        {
          cmd: `jq -n '[range(25) | [1, 2]] | [combinations] | length'`,
        },
        {
          cmd: `jq -n '[1, 2] | [combinations(20)] | length'`,
        },
        {
          cmd: `jq -n '[range(3000) | 128512] | implode | length'`,
        },
        {
          cmd: `jq -n '"a" | split(reduce range(22) as $i ([1]; [., .]))'`,
        },
        {
          cmd: `jq -n '["a", "b"] | join(reduce range(22) as $i ([1]; [., .]))'`,
        },
        {
          cmd: `jq -n '"a" | sub(reduce range(22) as $i ([1]; [., .]); "x")'`,
        },
        {
          cmd: `jq -n '"a" | ltrimstr(reduce range(22) as $i ([1]; [., .]))'`,
        },
        {
          cmd: `jq -n 'reduce range(22) as $i ([1]; [., .]) | @text'`,
        },
      ];

      for (const tc of ampCases) {
        const res = await bash.exec(tc.cmd, { stdin: tc.stdin ?? "null" });
        expect(res.exitCode, tc.cmd).toBe(126);
        assertCleanOutput(res.stdout, res.stderr, 8192);
      }

      // Error-message value formatting must not expand object/array DAGs.
      const dagErrCases = [
        `jq -n 'reduce range(20) as $i ({a:1}; {a:., b:.}) | bsearch(1)'`,
        `jq -n 'reduce range(20) as $i ({a:1}; {a:., b:.}) | utf8bytelength'`,
        `jq -n 'reduce range(20) as $i ({a:1}; {a:., b:.}) | toboolean'`,
        `jq -n 'reduce range(20) as $i ({a:1}; {a:., b:.}) | .[0:1]'`,
        `jq -n 'reduce range(20) as $i ({a:1}; {a:., b:.}) | { (.): 1 }'`,
      ];
      for (const cmd of dagErrCases) {
        const res = await bash.exec(cmd);
        expect(res.exitCode, cmd).not.toBe(0);
        expect(res.stderr.length, cmd).toBeLessThan(256);
        assertCleanOutput(res.stdout, res.stderr, 8192);
      }

      // capture() must strip prototype-polluting named capture groups,
      // match() must return null-prototype objects compatible with ==, contains,
      // destructuring, and JOIN, and getpath() must reject non-array paths.
      const capRes = await bash.exec(
        `jq -n '"pwn" | capture("(?<__proto__>.*)(?<constructor>.*)")'`,
      );
      expect(capRes.exitCode).toBe(0);
      expect(capRes.stdout.trim()).toBe("{}");

      for (const matchCmd of [
        `jq -n '("a" | match("(a)")) as { $offset } | $offset'`,
        `jq -n '("a" | match("(a)")) == ("a" | match("(a)"))'`,
        `jq -n '("a" | match("(a)")) | contains({"offset": 0})'`,
        `jq -n '["offset"] | JOIN("a" | match("(a)"); .)'`,
        `jq -n '"a" | match("(a)") | .constructor'`,
        `jq -n '"a" | match("(a)") | .captures[0].constructor'`,
      ]) {
        const mRes = await bash.exec(matchCmd);
        expect(mRes.exitCode, matchCmd).toBe(0);
        assertCleanOutput(mRes.stdout, mRes.stderr, 8192);
      }

      for (const badGetpath of [
        `jq -n 'getpath(123)'`,
        `jq -n 'getpath("constructor")'`,
        `jq -n 'delpaths(null)'`,
        `jq -n 'delpaths(1e308)'`,
        `jq -n '{"a":1} | delpaths([null])'`,
        `jq -n '{"a":1} | delpaths([1, 2])'`,
        `jq -n 'skip({"a": 1}; 1, 2, 3)'`,
        `jq -n 'limit({"a": 1}; 1, 2, 3)'`,
        `jq -n 'nth({"a": 1}; 1, 2, 3)'`,
        `jq -n '[1, 2] | .[{}:{}]'`,
        `jq -n 'range({})'`,
        `jq -n '"%ZZ" | @urid'`,
      ]) {
        const gpRes = await bash.exec(badGetpath);
        expect(gpRes.exitCode, badGetpath).toBe(5);
        assertCleanOutput(gpRes.stdout, gpRes.stderr, 8192);
      }

      // @uri must encode lone UTF-16 surrogates cleanly (U+FFFD) without URIError.
      const uriSurrogate = await bash.exec("jq '@uri'", {
        stdin: '"\\uD800"',
      });
      expect(uriSurrogate.exitCode).toBe(0);
      expect(uriSurrogate.stdout.trim()).toBe('"%EF%BF%BD"');

      // --argjson must propagate ExecutionLimitError instead of swallowing it as invalid JSON.
      const argJsonLimit = await bash.exec(
        `jq -n --argjson x '${"[".repeat(500)}1${"]".repeat(500)}' '$x'`,
      );
      expect(argJsonLimit.exitCode).toBe(126);

      // Prototype-chain keys (especially constructor) must never resolve to
      // Object.prototype / Function / Date methods across jq and yq.
      for (const protoKey of [
        "constructor",
        "prototype",
        "__proto__",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "__defineGetter__",
      ]) {
        const r1 = await bash.exec(
          `jq -n '{} | .${protoKey}, .["${protoKey}"], getpath(["${protoKey}"]), has("${protoKey}")'`,
        );
        expect(r1.exitCode).toBe(0);
        expect(r1.stdout).toBe("null\nnull\nnull\nfalse\n");
        assertCleanOutput(r1.stdout, r1.stderr, 8192);
      }

      const tomlDateRes = await bash.exec(`yq -p toml '.d as {$a} | $a'`, {
        stdin: "d = 2024-01-01T00:00:00Z\n",
      });
      expect(tomlDateRes.exitCode).toBe(0);
      assertCleanOutput(tomlDateRes.stdout, tomlDateRes.stderr, 8192);

      const nullProtoCoerce = await bash.exec(`jq -n '"a" | split({a: 1})'`);
      assertCleanOutput(nullProtoCoerce.stdout, nullProtoCoerce.stderr, 8192);

      // Construction-time structural DAG budget rejects exponential DAGs across
      // literals and every compound-producing builtin, and try/catch/? never
      // swallows ExecutionLimitError.
      const defaultBash = new Bash();
      for (const dagCmd of [
        `jq -n 'reduce range(22) as $i ([1]; [., .]) | length'`,
        `jq -n 'reduce range(22) as $i ({a:1}; {a:., b:.}) | length'`,
        `jq -n 'reduce range(22) as $i ([1]; . as $x | [0, 1] | map($x)) | length'`,
        `jq -n 'reduce range(22) as $i ({a:1}; . as $x | {a:0, b:0} | map_values($x)) | length'`,
        `jq -n 'reduce range(22) as $i ({a:1}; . as $x | INDEX("a", "b"; .; $x)) | length'`,
        `jq -n 'reduce range(22) as $i ([1]; . as $x | ["a", "a"] | JOIN({"a":$x}; .)) | length'`,
        `jq -n 'reduce range(22) as $i ([1]; . as $x | [[$x], [$x]] | transpose) | length'`,
        `jq -n 'reduce range(22) as $i ([1]; . as $x | [$x, $x] | group_by(1)) | length'`,
        `jq -n 'reduce range(22) as $i ([1]; . as $x | [{}, {}] | walk(if type == "object" then $x else . end)) | length'`,
        `jq -n 'reduce range(22) as $i ([1]; . as $x | fromstream([[0], $x], [[1], $x])) | length'`,
        `jq -n 'try (reduce range(22) as $i ([1]; [., .])) catch "swallowed"'`,
        `jq -n '(reduce range(22) as $i ([1]; [., .]))?'`,
      ]) {
        const dagRes = await defaultBash.exec(dagCmd);
        expect(dagRes.exitCode, dagCmd).toBe(126);
        expect(dagRes.stdout, dagCmd).not.toContain("swallowed");
        expect(dagRes.stderr, dagCmd).toContain(
          "query logical value size limit",
        );
      }

      // indices("") must return [] in O(1) rather than looping until V8 OOM.
      const emptyIdx = await bash.exec(`jq -n '"abc" | indices("")'`);
      expect(emptyIdx.exitCode).toBe(0);
      expect(emptyIdx.stdout.trim()).toBe("[]");

      // Date formatting defaults to UTC and never leaks host timezone.
      const utcRes = await bash.exec(
        `jq -n '0 | strftime("%Y-%m-%d %H:%M:%S %Z")'`,
      );
      expect(utcRes.exitCode).toBe(0);
      expect(utcRes.stdout.trim()).toBe('"1970-01-01 00:00:00 UTC"');
    });

    it("rejects deep syntax nesting and infinite recursive def without stack overflow", async () => {
      const bash = createFuzzBash();
      const deepCases = [
        `jq '${"(".repeat(1000)}1${")".repeat(1000)}'`,
        `jq '${"[".repeat(1000)}1${"]".repeat(1000)}'`,
        `jq '${"{a:".repeat(1000)}1${"}".repeat(1000)}'`,
        `jq '${Array(1000).fill("1").join("+")}'`,
        `jq 'def f: f; f'`,
        `jq 'def a: b; def b: a; a'`,
      ];

      for (const cmd of deepCases) {
        const res = await bash.exec(cmd, { stdin: "1" });
        expect(res.exitCode).not.toBe(0);
        assertCleanOutput(res.stdout, res.stderr, 32_768);
      }

      // Long flat pipes and commas evaluate iteratively without overflowing the stack.
      const pipeRes = await bash.exec(
        `jq '${Array(600).fill(".").join(" | ")}'`,
        { stdin: "42" },
      );
      expect(pipeRes.exitCode).toBe(0);
      expect(pipeRes.stdout).toBe("42\n");
      assertCleanOutput(pipeRes.stdout, pipeRes.stderr, 32_768);
    });
  });

  describe("yq multi-format Cartesian matrix and hostile nesting", () => {
    const formats = ["yaml", "json", "xml", "ini", "csv", "toml"] as const;
    const protoFixtures: Record<(typeof formats)[number], string> = {
      yaml: "__proto__:\n  polluted: true\nconstructor:\n  prototype: 1\nsafe: ok\n",
      json: '{"__proto__":{"polluted":true},"constructor":{"prototype":1},"safe":"ok"}',
      xml: "<root><__proto__><polluted>true</polluted></__proto__><safe>ok</safe></root>",
      ini: "[__proto__]\npolluted=true\n__proto__.polluted=true\n[safe]\nk=ok\n",
      csv: "__proto__,constructor,prototype,safe\n1,2,3,ok\n",
      toml: 'safe = "ok"\n[__proto__]\npolluted = true\n',
    };

    it("handles full 6x6 input/output format conversion matrix with prototype keys", async () => {
      const bash = createFuzzBash();
      for (const inFmt of formats) {
        for (const outFmt of formats) {
          const res = await bash.exec(`yq -p ${inFmt} -o ${outFmt} '.'`, {
            stdin: protoFixtures[inFmt],
          });
          assertCleanOutput(res.stdout, res.stderr, 32_768);
        }
      }
    });

    it("blocks YAML flow, inline sequence, block indentation, alias, and tag attacks without stack overflow", async () => {
      const hostileFiles: Record<string, string> = {
        "/flow-arr.yaml": `${"[".repeat(1500)}${"]".repeat(1500)}`,
        "/flow-obj.yaml": `${"{a:".repeat(1500)}1${"}".repeat(1500)}`,
        "/block-seq.yaml": `${"- ".repeat(1500)}1\n`,
        "/block-map.yaml": `${Array.from({ length: 600 }, (_, i) => `${" ".repeat(i)}a:`).join("\n")}\n${" ".repeat(600)}1\n`,
        "/billion-laughs.yaml": [
          "a: &a [x,x,x,x,x,x,x,x,x,x]",
          "b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]",
          "c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]",
          "d: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]",
        ].join("\n"),
        "/tags.yaml": "a: !!js/function 'function(){ return 1; }'\n",
      };
      const bash = createFuzzBash(hostileFiles);

      for (const file of [
        "/flow-arr.yaml",
        "/flow-obj.yaml",
        "/block-seq.yaml",
        "/block-map.yaml",
      ]) {
        const res = await bash.exec(`yq '.' ${file}`);
        expect(res.exitCode).toBe(126);
        assertCleanOutput(res.stdout, res.stderr, 32_768);
      }

      const laughs = await bash.exec("yq '.' /billion-laughs.yaml");
      assertCleanOutput(laughs.stdout, laughs.stderr, 32_768);

      const tagRes = await bash.exec("yq '.a' /tags.yaml");
      expect(tagRes.exitCode).toBe(0);
      assertCleanOutput(tagRes.stdout, tagRes.stderr, 32_768);

      // Deep serialization across external formatters must fail with depth limit
      // instead of overflowing V8's stack, and -o xml on null must not throw TypeError.
      const defaultBash = new Bash();
      for (const fmt of ["yaml", "xml", "toml", "ini"]) {
        const deepSer = await defaultBash.exec(
          `yq -n -o ${fmt} 'reduce range(400) as $i ({a:1}; {a:.})'`,
        );
        expect(deepSer.exitCode, fmt).toBe(126);
        assertCleanOutput(deepSer.stdout, deepSer.stderr, 32_768);
      }
      const xmlNull = await defaultBash.exec(`yq -n -o xml 'null'`);
      expect(xmlNull.exitCode).toBe(0);
      assertCleanOutput(xmlNull.stdout, xmlNull.stderr, 32_768);

      // yq -i must unlink pre-existing symlinks rather than overwriting targets.
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "jb-fuzz-yqi-"));
      try {
        const root = path.join(tmpBase, "root");
        const work = path.join(root, "work");
        fs.mkdirSync(work, { recursive: true });
        fs.writeFileSync(path.join(root, "secret.yaml"), "a: 1\n");
        fs.symlinkSync("../secret.yaml", path.join(work, "link.yaml"));
        const rwBash = new Bash({
          fs: new ReadWriteFs({ root, allowSymlinks: true }),
          cwd: "/work",
        });
        const inPlace = await rwBash.exec("yq -i '.a = 999' /work/link.yaml");
        expect(inPlace.exitCode).toBe(0);
        expect(fs.readFileSync(path.join(root, "secret.yaml"), "utf8")).toBe(
          "a: 1\n",
        );
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    it("handles hostile XML, TOML, INI, and CSV nesting, entities, and prototype keys safely", async () => {
      const bash = createFuzzBash({
        "/deep.xml": `${"<a>".repeat(4000)}x${"</a>".repeat(4000)}`,
        "/entity.xml":
          '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]><root>&b;</root>',
        "/proto.xml":
          '<root __proto__="1" constructor="2"><__proto__><polluted><![CDATA[yes]]></polluted></__proto__></root>',
        "/deep-table.toml": `a = ${"{a = ".repeat(3000)}1${"}".repeat(3000)}`,
        "/deep-arr.toml": `a = ${"[".repeat(3000)}1${"]".repeat(3000)}`,
        "/deep-dot.toml": `a${".b".repeat(3000)} = 1\n`,
        "/proto.toml":
          "[__proto__]\npolluted = true\n[constructor.prototype]\npolluted = true\n",
        "/proto.ini":
          "[__proto__]\npolluted=1\n[constructor.prototype]\npolluted=2\n__proto__.polluted=3\n",
        "/deep.ini": `[a${".b".repeat(4000)}]\nk=1\n`,
        "/quotes.csv": `a,b\n"${'""'.repeat(4000)}","x"\n`,
      });

      const formatCases: Array<{ cmd: string; expectNonZero?: boolean }> = [
        { cmd: "yq -p xml -o json '.' /deep.xml", expectNonZero: true },
        { cmd: "yq -p xml -o json '.' /entity.xml" },
        { cmd: "yq -p xml -o json '.' /proto.xml" },
        { cmd: "yq -p toml -o json '.' /deep-table.toml", expectNonZero: true },
        { cmd: "yq -p toml -o json '.' /deep-arr.toml", expectNonZero: true },
        { cmd: "yq -p toml -o json '.' /deep-dot.toml", expectNonZero: true },
        { cmd: "yq -p toml -o json '.' /proto.toml" },
        { cmd: "yq -p ini -o json '.' /proto.ini" },
        { cmd: "yq -p ini -o json '.' /deep.ini", expectNonZero: true },
        { cmd: "yq -p csv -o json '.' /quotes.csv" },
      ];

      for (const tc of formatCases) {
        const res = await bash.exec(tc.cmd);
        if (tc.expectNonZero) {
          expect(res.exitCode, tc.cmd).not.toBe(0);
        }
        assertCleanOutput(res.stdout, res.stderr, 32_768);
      }
    });
  });

  describe("seeded randomized jq and xan Moonblade grammar fuzzing", () => {
    it("maintains invariants across seeded jq filter combinations", async () => {
      const rng = createRng(SEED);
      const iterations = 60 * SCALE;
      const bash = createFuzzBash();
      const atoms = [
        ".",
        ".a",
        ".__proto__",
        ".constructor",
        ".toString",
        ".[0]",
        ".[-1]",
        "keys",
        "length",
        "type",
        "to_entries",
        "from_entries",
        "unique",
        "reverse",
        "tostring",
        "@json",
        "@html",
        "@uri",
        "@sh",
        "@base64",
        'sub("a";"b")',
        'gsub("a";"bb")',
        'split(",")',
        'join("-")',
        'has("__proto__")',
        'setpath(["__proto__"]; 1)',
      ] as const;
      const ops = ["|", ",", "+", "-", "==", "!=", "//"] as const;
      const payloads = [
        '{"a":1,"b":"a,b","__proto__":{"x":1},"constructor":"c"}',
        '[1,2,"a",null,true,{"__proto__":1}]',
        '"a,aa,b"',
        "null",
      ] as const;

      const t0 = performance.now();
      for (let i = 0; i < iterations; i++) {
        const parts: string[] = [];
        const len = rng.int(1, 4);
        for (let j = 0; j < len; j++) {
          if (j > 0) parts.push(rng.pick(ops));
          parts.push(rng.pick(atoms));
        }
        const query = parts.join(" ").replace(/'/g, "'\\''");
        const res = await bash.exec(`jq '${query}'`, {
          stdin: rng.pick(payloads),
        });
        assertCleanOutput(res.stdout, res.stderr, 32_768);
      }
      expect(performance.now() - t0).toBeLessThan(2500 * SCALE);
    });

    it("bounds xan prototype keys and Moonblade string amplification", async () => {
      const csv = "__proto__,constructor,prototype,a\n1,2,3,aaa\n4,5,6,bbb\n";
      const bash = createFuzzBash(
        {
          "/proto.csv": csv,
          "/amp.csv": `a\n${"a".repeat(200)}\n`,
        },
        { maxStringLength: 8192, maxOutputSize: 8192 },
      );

      for (const cmd of [
        "xan headers /proto.csv",
        "xan select __proto__,constructor /proto.csv",
        "xan map '__proto__ + constructor as prototype' /proto.csv",
        "xan groupby __proto__ 'count() as constructor' /proto.csv",
        "xan stats /proto.csv",
        "xan frequency -s __proto__ /proto.csv",
      ]) {
        const res = await bash.exec(cmd);
        expect(res.exitCode).toBe(0);
        assertCleanOutput(res.stdout, res.stderr, 8192);
      }

      const ampRes = await bash.exec(
        `xan map 'replace(a, "a", "${"X".repeat(500)}") as b' /amp.csv`,
      );
      expect(ampRes.exitCode).toBe(126);
      assertCleanOutput(ampRes.stdout, ampRes.stderr, 8192);

      // Moonblade deep nesting & amplification bounds
      const xanHostile = [
        `xan map '${"(".repeat(1200)}1${")".repeat(1200)} as x'`,
        `xan map '${"[".repeat(600)}1${"]".repeat(600)} as x'`,
        `xan map '${"! ".repeat(600)}true as x'`,
        `xan map 'repeat("a", 50000) as x'`,
        `xan map '"${"a".repeat(5000)}" ++ "${"b".repeat(5000)}" as x'`,
      ];
      for (const cmd of xanHostile) {
        const res = await bash.exec(cmd, { stdin: "a\n1\n" });
        expect(res.exitCode, cmd).not.toBe(0);
        assertCleanOutput(res.stdout, res.stderr, 8192);
      }

      // jq/yq sub/gsub replacement tokenization must stay O(n) on unterminated $< markers
      const subBash = new Bash({
        executionLimits: { maxStringLength: 100_000, maxOutputSize: 100_000 },
      });
      const unterminated = "$<".repeat(15_000);
      const tSub = performance.now();
      const subRes = await subBash.exec(
        `jq -n --arg r '${unterminated}' '"x" | sub("(?<a>x)"; $r)'`,
      );
      expect(subRes.exitCode).toBe(0);
      expect(performance.now() - tSub).toBeLessThan(1000);

      const namedRes = await subBash.exec(
        `jq -n '"foo12bar" | sub("(?<a>foo)(?<b>12)"; "$<b>-$<a>-$$-$&")'`,
      );
      expect(namedRes.exitCode).toBe(0);
      expect(namedRes.stdout.trim()).toBe('"12-foo-$-foo12bar"');

      // Long closed nonexistent named reference across many gsub matches must
      // charge proportional work and fail closed on the iteration budget.
      const budgetedBash = new Bash({
        executionLimits: {
          maxJqIterations: 500,
          maxStringLength: 100_000,
          maxOutputSize: 100_000,
        },
      });
      const longClosed = `$<${"a".repeat(20_000)}>`;
      const tClosed = performance.now();
      const closedRes = await budgetedBash.exec(
        `jq -n --arg r '${longClosed}' --arg s '${"x".repeat(500)}' '$s | gsub("(?<a>x)"; $r)'`,
      );
      expect(closedRes.exitCode).toBe(126);
      expect(performance.now() - tClosed).toBeLessThan(1000);
    });
  });
});
