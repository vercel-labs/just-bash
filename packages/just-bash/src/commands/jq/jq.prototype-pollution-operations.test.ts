import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("jq prototype pollution defense: path operations", () => {
  describe("update operations with dangerous keys", () => {
    it("should ignore assignment to .__proto__", async () => {
      const env = new Bash();
      const result = await env.exec(`echo '{}' | jq '.__proto__ = "polluted"'`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should ignore assignment to .constructor", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq '.constructor = "polluted"'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should ignore |= update with dangerous keys", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq '.__proto__ |= . + "test"'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should ignore += update with dangerous keys", async () => {
      const env = new Bash();
      const result = await env.exec(`echo '{}' | jq '.__proto__ += "test"'`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should handle indexed assignment with dangerous string keys", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq '.["__proto__"] = "polluted"'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });
  });

  describe("delete operations with dangerous keys", () => {
    it("should safely handle del(.__proto__)", async () => {
      const env = new Bash();
      const result = await env.exec(`echo '{"a":1}' | jq 'del(.__proto__)'`);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: 1 });
    });

    it("should safely handle del(.constructor)", async () => {
      const env = new Bash();
      const result = await env.exec(`echo '{"a":1}' | jq 'del(.constructor)'`);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: 1 });
    });

    it("should safely handle delpaths with dangerous keys", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":1}' | jq 'delpaths([["__proto__"]])'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: 1 });
    });
  });

  describe("deep merge with dangerous keys", () => {
    it("should filter dangerous keys during object multiplication (deep merge)", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":1}' | jq '. * {"__proto__": "polluted"}'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: 1 });
    });

    it("should handle nested dangerous keys in deep merge", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":{"b":1}}' | jq '. * {"a": {"__proto__": "polluted"}}'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: { b: 1 } });
    });
  });

  describe("fromstream with dangerous keys", () => {
    it("should filter dangerous keys when reconstructing from stream", async () => {
      const env = new Bash();
      // tostream produces path-value pairs, fromstream reconstructs
      // Manually craft a stream with dangerous key
      const result = await env.exec(
        `echo 'null' | jq 'fromstream(([["__proto__"], "polluted"], [[]]))'`,
      );
      expect(result.exitCode).toBe(0);
      // Should be null or empty object, not an object with __proto__ set
      const output = result.stdout.trim();
      expect(output === "null" || output === "{}").toBe(true);
    });
  });

  describe("iterator update with dangerous keys", () => {
    it("preserves and updates dangerous keys without polluting prototypes", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":1,"__proto__":2}' | jq -c '.[] |= . + 10'`,
      );
      expect(result.stdout).toBe('{"a":11,"__proto__":12}\n');
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    });
  });

  describe("edge cases and combinations", () => {
    it("should handle multiple dangerous keys in single operation", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq '{("__proto__"): 1, ("constructor"): 2, ("prototype"): 3, safe: 4}'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ safe: 4 });
    });

    it("should handle dangerous keys with special characters", async () => {
      const env = new Bash();
      // __proto__ with different casing should be allowed (only exact match is dangerous)
      const result = await env.exec(
        `echo '{}' | jq '{("__Proto__"): 1, ("__PROTO__"): 2}'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ __Proto__: 1, __PROTO__: 2 });
    });

    it("should handle chained operations with dangerous keys", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":1}' | jq '. + {("__proto__"): 2} | . + {b: 3}'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: 1, b: 3 });
    });

    it("should preserve normal functionality with safe keys", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq '{a: 1, b: 2, c: 3} | .d = 4 | del(.b)'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: 1, c: 3, d: 4 });
    });

    it("should handle reduce with potential dangerous key accumulation", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '["__proto__", "safe", "constructor"]' | jq 'reduce .[] as $k ({}; .[$k] = 1)'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ safe: 1 });
    });

    it("should handle complex nested path operations safely", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":{"b":{}}}' | jq '.a.b.__proto__ = "polluted"'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: { b: {} } });
    });
  });

  describe("verify Object.prototype is not polluted", () => {
    it("should not have added properties to Object.prototype after all operations", async () => {
      const env = new Bash();
      // Run multiple pollution attempts
      await env.exec(`echo '{}' | jq '.__proto__.polluted = true'`);
      await env.exec(`echo '{}' | jq '{("__proto__"): {"test": true}}'`);
      await env.exec(
        `echo '[{"key":"__proto__","value":{"x":1}}]' | jq 'from_entries'`,
      );

      // Now check that a fresh empty object doesn't have unexpected properties
      const result = await env.exec(`echo '{}' | jq 'keys'`);
      expect(result.exitCode).toBe(0);
      // Empty object should have no keys
      expect(result.stdout.trim()).toBe("[]");
    });
  });
});
