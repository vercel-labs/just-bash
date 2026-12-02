import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

/**
 * Exhaustive tests for prototype pollution defense-in-depth.
 *
 * JavaScript prototype pollution occurs when attackers can inject properties like
 * "__proto__", "constructor", or "prototype" into objects, potentially modifying
 * the Object.prototype and affecting all objects in the application.
 *
 * These tests verify that jq operations safely handle these dangerous keys.
 */
describe("jq prototype pollution defense", () => {
  describe("direct field access with dangerous keys", () => {
    it("should safely access __proto__ as a regular key", async () => {
      const env = new Bash();
      // Accessing __proto__ should not return Object.prototype
      const result = await env.exec(
        `echo '{"__proto__": "safe"}' | jq '.__proto__'`,
      );
      // Should return null (key ignored) or the literal value, but NOT Object methods
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("function");
    });

    it("should safely access constructor as a regular key", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"constructor": "safe"}' | jq '.constructor'`,
      );
      expect(result.exitCode).toBe(0);
      // Should not return the Object constructor function
      expect(result.stdout).not.toContain("function");
    });

    it("should safely access prototype as a regular key", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"prototype": "safe"}' | jq '.prototype'`,
      );
      expect(result.exitCode).toBe(0);
    });
  });

  describe("object construction with dangerous keys", () => {
    it("should not pollute prototype when constructing object with __proto__", async () => {
      const env = new Bash();
      // Attempting to construct an object with __proto__ key should not pollute Object.prototype
      const result = await env.exec(
        `echo 'null' | jq '{("__proto__"): "polluted"}'`,
      );
      expect(result.exitCode).toBe(0);
      // The result should be an empty object (dangerous key filtered out)
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should not pollute prototype when constructing object with constructor", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo 'null' | jq '{("constructor"): "polluted"}'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should not pollute prototype when constructing object with prototype", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo 'null' | jq '{("prototype"): "polluted"}'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should construct normal keys correctly while filtering dangerous ones", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo 'null' | jq '{a: 1, ("__proto__"): 2, b: 3}'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: 1, b: 3 });
      expect(parsed.__proto__).not.toBe(2);
    });
  });

  describe("from_entries with dangerous keys", () => {
    it("should filter __proto__ in from_entries", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '[{"key":"__proto__","value":"polluted"},{"key":"safe","value":"ok"}]' | jq 'from_entries'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ safe: "ok" });
      // Note: "in" operator returns true for inherited properties, use hasOwnProperty
      expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    });

    it("should filter constructor in from_entries", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '[{"key":"constructor","value":"polluted"}]' | jq 'from_entries'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should filter prototype in from_entries", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '[{"key":"prototype","value":"polluted"}]' | jq 'from_entries'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should handle from_entries with name/Name/k variants for dangerous keys", async () => {
      const env = new Bash();
      // Test with 'name' variant
      const result1 = await env.exec(
        `echo '[{"name":"__proto__","value":"polluted"}]' | jq 'from_entries'`,
      );
      expect(result1.stdout.trim()).toBe("{}");

      // Test with 'Name' variant
      const result2 = await env.exec(
        `echo '[{"Name":"constructor","value":"polluted"}]' | jq 'from_entries'`,
      );
      expect(result2.stdout.trim()).toBe("{}");

      // Test with 'k' variant
      const result3 = await env.exec(
        `echo '[{"k":"prototype","v":"polluted"}]' | jq 'from_entries'`,
      );
      expect(result3.stdout.trim()).toBe("{}");
    });
  });

  describe("with_entries with dangerous keys", () => {
    it("should filter __proto__ when renaming keys via with_entries", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":1}' | jq 'with_entries(.key = "__proto__")'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should filter constructor when transforming via with_entries", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":1}' | jq 'with_entries(.key = "constructor")'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });
  });

  describe("setpath with dangerous keys", () => {
    it("should ignore setpath with __proto__", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq 'setpath(["__proto__"]; "polluted")'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should ignore setpath with constructor", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq 'setpath(["constructor"]; "polluted")'`,
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("{}");
    });

    it("should ignore setpath with nested dangerous key", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{"a":{}}' | jq 'setpath(["a","__proto__"]; "polluted")'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ a: {} });
    });

    it("should set safe keys while ignoring dangerous ones in same path", async () => {
      const env = new Bash();
      const result = await env.exec(
        `echo '{}' | jq 'setpath(["safe"]; "ok") | setpath(["__proto__"]; "bad")'`,
      );
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim());
      expect(parsed).toEqual({ safe: "ok" });
    });
  });
});
