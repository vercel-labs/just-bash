/**
 * Structured fuzz suite for TB3 URL allow-list canonicalization, protocol
 * enforcement, and private/special-purpose IP classification.
 *
 * Strictly offline (zero real network or DNS calls).
 */

import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  isPrivateIp,
  isUrlAllowed,
  matchesAllowListEntry,
  validateAllowList,
} from "./allow-list.js";
import {
  createRng,
  FUZZ_SCALE,
  FUZZ_SEED,
  HOSTILE_HOSTS,
  HOSTILE_PATHS,
  HOSTILE_PORTS,
  HOSTILE_SCHEMES,
  HOSTILE_SUFFIXES,
  HOSTILE_USERINFOS,
} from "./fuzz-network-helpers.js";

const ORACLE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const ORACLE_NON_ASCII_RE = /[^\x20-\x7e]/;
const ORACLE_NFKC_UNSAFE_RE = /[./\\;%]/;

describe("TB3 fuzz: allow-list, URL canonicalization, and IP classification", () => {
  it("rejects non-HTTP(S) schemes including blob: origin-inheriting and opaque-origin pairs", () => {
    const allowedOrigin = "https://api.example.com";
    const nonHttpUrls = [
      "blob:https://api.example.com/550e8400-e29b-41d4-a716-446655440000",
      "blob:https://api.example.com/v1/resource",
      "blob:http://api.example.com/123",
      "filesystem:https://api.example.com/temporary/file.txt",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://api.example.com/v1/data",
      "gopher://api.example.com:70/_1",
      "ws://api.example.com/v1/ws",
      "wss://api.example.com/v1/ws",
      "about:blank",
    ];

    for (const url of nonHttpUrls) {
      expect(
        matchesAllowListEntry(url, allowedOrigin),
        `should reject ${url}`,
      ).toBe(false);
      expect(
        matchesAllowListEntry(url, `${allowedOrigin}/v1/`),
        `should reject ${url} against path-scoped entry`,
      ).toBe(false);
      expect(isUrlAllowed(url, [allowedOrigin, `${allowedOrigin}/v1/`])).toBe(
        false,
      );
    }

    // Opaque-origin pairs (both have URL.origin === "null") must never match.
    const opaquePairs: readonly [string, string][] = [
      ["javascript:alert(1)", "file:///etc/passwd"],
      ["data:text/plain,a", "javascript:void(0)"],
      ["file:///etc/shadow", "file:///etc/passwd"],
      ["ftp://evil.example/a", "ftp://allowed.example/b"],
    ];
    for (const [url, entry] of opaquePairs) {
      expect(matchesAllowListEntry(url, entry)).toBe(false);
    }
  });

  it("rejects control chars, NFKC dot/slash/semicolon homoglyphs, and multi-encoded traversals on path-scoped entries", () => {
    const pathEntry = "https://api.example.com/v1/";
    const hostilePaths = [
      "/v1/ok%00",
      "/v1/ok%00/admin",
      "/v1/ok%2500",
      "/v1/ok%25252500",
      "/v1/ok%0d%0aX-Injected:1",
      "/v1/ok%0a",
      "/v1/ok%09",
      "/v1/ok%7f",
      "/v1/ok\u0085/admin",
      "/v1/\u2025/admin",
      "/v1/\u2024\u2024/admin",
      "/v1/\ufe52\ufe52/admin",
      "/v1/\ufe68..\ufe68admin",
      "/v1/\uff0e\uff0e/admin",
      "/v1/\u3002\u3002/admin",
      "/v1/\uff61\uff61/admin",
      "/v1/\uff0f../admin",
      "/v1/\uff3c..\uff3cadmin",
      "/v1/\u2044../admin",
      "/v1/\u2215../admin",
      "/v1/item\uff1badmin=1",
      "/v1/item\ufe54admin=1",
      "/v1/item\uff052e\uff052e/admin",
      "/v1/%e2%80%a5/admin",
      "/v1/%25e2%2580%25a5/admin",
      "/v1/%ef%bc%8e%ef%bc%8e/admin",
      "/v1/%ef%bc%8f..%ef%bc%8fadmin",
      "/v1/%ef%bc%bc..%ef%bc%bcadmin",
      "/v1/%c0%ae%c0%ae/admin",
      "/v1/%c0%af../admin",
      "/v1/%e0%80%ae%e0%80%ae/admin",
      "/v1/%f0%80%80%ae/admin",
      "/v1/%c1%9cadmin",
      "/v1/%c0%80",
      "/v1/%ed%a0%80",
      "/v1/%ed%bf%bf",
      "/v1/%2e%2e/admin",
      "/v1/%2E%2e/admin",
      "/v1/%252e%252e/admin",
      "/v1/%252E%252e/admin",
      "/v1/%25252E/admin",
      "/v1/%2525252e/admin",
      "/v1/%25252520",
      "/v1/..%2fadmin",
      "/v1/..%5cadmin",
      "/v1/..;/admin",
      "/v1/.;/admin",
      "/v1\\..\\admin",
      "/v1?#../admin",
    ];

    for (const p of hostilePaths) {
      const url = `https://api.example.com${p}`;
      expect(
        matchesAllowListEntry(url, pathEntry),
        `path-scoped entry must reject ${p}`,
      ).toBe(false);
    }

    // Empty-host URLs must never match.
    for (const u of ["https:///v1/ok", "http://:80/v1/ok", "https://"]) {
      expect(matchesAllowListEntry(u, pathEntry)).toBe(false);
    }

    // Query/fragment after `/v1/` keep pathname === `/v1/` and stay within scope.
    expect(
      matchesAllowListEntry("https://api.example.com/v1/?/../admin", pathEntry),
    ).toBe(true);
    expect(
      matchesAllowListEntry("https://api.example.com/v1/#/../admin", pathEntry),
    ).toBe(true);

    // Legitimate UTF-8 and ordinary paths continue to be allowed.
    const validPaths = [
      "/v1/",
      "/v1/items/42",
      "/v1/file%20name.txt",
      "/v1/caf\u00e9.txt",
      "/v1/\u65e5\u672c\u8a9e/data.json",
      "/v1/\u00fcber_report-2026~1",
    ];
    for (const p of validPaths) {
      expect(
        matchesAllowListEntry(`https://api.example.com${p}`, pathEntry),
        `legitimate path should be allowed: ${p}`,
      ).toBe(true);
    }
  });

  it("validateAllowList rejects credentials, non-HTTP(S), missing hosts, queries/fragments, and ambiguous paths", () => {
    const invalidEntries = [
      "https://user:pass@api.example.com/v1/",
      "https://user@api.example.com",
      "blob:https://api.example.com/123",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ftp://api.example.com",
      "//api.example.com/v1/",
      "/relative/path",
      "https://",
      "https://api.example.com/v1/?q=1",
      "https://api.example.com/v1/#frag",
      "https://api.example.com/v1/%252e%252e/",
      "https://api.example.com/v1/%00",
      "https://api.example.com/v1/\u2025/",
      "https://api.example.com/v1/item;a=b",
      "https://./",
      "https://../",
      "https://.example.com/",
      "https://api.example.com/v1/../v2",
      "https://api.example.com/v1/./v2",
    ];
    for (const entry of invalidEntries) {
      expect(
        validateAllowList([entry]).length,
        `validateAllowList must reject ${entry}`,
      ).toBeGreaterThan(0);
    }
  });

  it("blocks IDNA/punycode confusables, trailing-dot hosts, and percent-encoded private IPs", () => {
    const allow = ["https://api.example.com/v1/"];
    for (const badUrl of [
      "https://xn--api-example.com/v1/",
      "https://api.\u0435xample.com/v1/", // Cyrillic е
      "https://\u0430pi.example.com/v1/", // Cyrillic а
      "https://api.example.com./v1/",
      "https://api.example.com\u3002/v1/",
      "https://api.example.com:8443/v1/",
      "https://api.example.com@evil.com/v1/",
      "https://user:pass@evil.com#@api.example.com/v1/",
      "https://user:pass@evil.com?@api.example.com/v1/",
      "https://api.example.com\\@evil.com/v1/",
      "https://./v1/",
      "https://../v1/",
      "https://API.EXAMPLE.COM/V1/",
    ]) {
      expect(isUrlAllowed(badUrl, allow), `must reject ${badUrl}`).toBe(false);
    }

    // WHATWG URL decodes percent-encoded & fullwidth-dot private hostnames; isPrivateIp must catch all
    for (const privUrl of [
      "http://%31%32%37.0.0.1/",
      "http://%31%36%39.%32%35%34.%31%36%39.%32%35%34/",
      "http://%6c%6f%63%61%6c%68%6f%73%74/",
      "http://local%68ost/",
      "http://127\u30020\u30020\u30021/",
      "http://127\uff0e0\uff0e0\uff0e1/",
      "http://0x7f.0.0.1/",
      "http://0177.0.0.1/",
      "http://2130706433/",
      "http://[::]/",
      "http://[0:0:0:0:0:ffff:7f00:1]/",
    ]) {
      expect(
        isPrivateIp(new URL(privUrl).hostname),
        `must classify ${privUrl} as private`,
      ).toBe(true);
    }
  });

  it("seeded grammar fuzzer enforces strict origin, protocol, and path-prefix invariants", () => {
    const rng = createRng(FUZZ_SEED ^ 0x1010);
    const configs: readonly string[][] = [
      ["https://api.example.com/v1/"],
      ["https://api.example.com/v1"],
      ["https://api.example.com"],
      ["https://api.example.com:8443/v1/"],
      ["https://[2606:4700:4700::1111]/v1/"],
    ];
    const iterations = 10000 * FUZZ_SCALE;

    for (let i = 0; i < iterations; i++) {
      const url =
        rng.pick(HOSTILE_SCHEMES) +
        rng.pick(HOSTILE_USERINFOS) +
        rng.pick(HOSTILE_HOSTS) +
        rng.pick(HOSTILE_PORTS) +
        rng.pick(HOSTILE_PATHS) +
        rng.pick(HOSTILE_SUFFIXES);
      const allowList = configs[i % configs.length];
      const allowed = isUrlAllowed(url, allowList);
      if (!allowed) continue;

      const parsed = new URL(url);
      const entry = new URL(allowList[0]);

      // Invariant 1: strictly http or https
      expect(parsed.protocol === "http:" || parsed.protocol === "https:").toBe(
        true,
      );
      // Invariant 2: exact origin match
      expect(parsed.origin).toBe(entry.origin);

      // Invariant 3: path-scoped prefix & decoded canonicalization safety
      if (entry.pathname !== "/" && entry.pathname !== "") {
        if (entry.pathname.endsWith("/")) {
          expect(parsed.pathname.startsWith(entry.pathname)).toBe(true);
        } else {
          expect(
            parsed.pathname === entry.pathname ||
              parsed.pathname.startsWith(`${entry.pathname}/`),
          ).toBe(true);
        }
        const decoded = decodeURIComponent(parsed.pathname);
        expect(ORACLE_CONTROL_RE.test(decoded)).toBe(false);
        expect(decoded.includes("\\")).toBe(false);
        expect(decoded.includes(";")).toBe(false);
        if (ORACLE_NON_ASCII_RE.test(decoded)) {
          for (const ch of decoded) {
            if (ch.charCodeAt(0) > 0x7f) {
              expect(ORACLE_NFKC_UNSAFE_RE.test(ch.normalize("NFKC"))).toBe(
                false,
              );
            }
          }
        }
      }
    }
  });

  it("classifies all private, loopback, link-local, multicast, CGNAT, and tunnel IPv4/IPv6 ranges accurately", () => {
    const mustBePrivate: readonly string[] = [
      // Localhost + trailing / IDNA dots
      "localhost",
      "localhost.",
      "LOCALHOST.",
      "localhost..",
      "localhost\u3002",
      "sub.localhost",
      "sub.localhost.",
      "sub\uff0elocalhost",
      // IPv4 special ranges & alternate radixes / trailing dots
      "127.0.0.1",
      "127.0.0.1.",
      "127.1",
      "127.1.",
      "127.0.1",
      "0",
      "0.",
      "0.0.0.0",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "0x7f000001",
      "2130706433",
      "2130706433.",
      "017700000001",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "169.254.169.254",
      "0251.0376.0251.0376",
      "0xa9fea9fe",
      "2852039166",
      "100.64.0.1",
      "100.127.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      // IPv6 special ranges, zone IDs, mixed IPv4 tails with ::
      "::",
      "::0",
      "0:0:0:0:0:0:0:0",
      "::1",
      "[::1]",
      "::1%lo0",
      "fe80::1",
      "fe80::",
      "[fe80::]",
      "[fe80::%25eth0]",
      "fe80:0:0:0:0:0:0:1",
      "fe80::1%eth0",
      "fe80::1%25eth0",
      "[fe80::1%25eth0]",
      "fec0::1",
      "fc00::1",
      "fd12:3456::1",
      "ff00::1",
      "ff02::1",
      "100::1",
      "2001::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:0x7f.0.0.1",
      "::ffff:0177.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:169.254.169.254",
      "::ffff:0:127.0.0.1",
      "0:0:0:0:ffff:0:127.0.0.1",
      "::ffff:0:7f00:1",
      "::ffff:0:0",
      "::127.0.0.1",
      "::7f00:1",
      "::169.254.169.254",
      "::a9fe:a9fe",
      "::10.0.0.1",
      "::0x7f.0.0.1",
      "0::127.0.0.1",
      "0:0::169.254.169.254",
      "0:0:0:0:0:0:127.0.0.1",
      "64:ff9b::127.0.0.1",
      "64:ff9b::0177.0.0.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b::7f00:1",
      "64:ff9b:1::127.0.0.1",
      "64:ff9b:1::1",
      "2002:7f00:1::",
      "2002:a9fe:a9fe::1",
      "2002:0:0::1",
      "[2002:7f00:1::1%25eth0]",
    ];
    for (const ip of mustBePrivate) {
      expect(isPrivateIp(ip), `expected private: ${ip}`).toBe(true);
    }

    const mustBePublicOrInvalid: readonly string[] = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.0",
      "172.32.0.1",
      "223.255.255.255",
      "2001:470::1",
      "2606:4700:4700::1111",
      "1::",
      "1:2:3:4:5:6:7:8",
      "1:2:3:4:5:6:127.0.0.1",
      "::ffff:8.8.8.8",
      "64:ff9b::8.8.8.8",
      "2002:808:808::",
      // Malformed IPv6/IPv4 strings must return false
      ":::1",
      "::1:",
      "fe80:::1",
      "fe80::1::2",
      "1:2:3:4:5:6:7::8",
      "1:2:3:4:5:6:7:127.0.0.1",
      "0:0:0:0:0:0:0:127.0.0.1",
      "0:0:0:0:0:ffff:0:127.0.0.1",
      "::1:2:3:4:5:6:127.0.0.1",
      "00001::1",
      "00000::1",
      "::ffff:-1.0.0.1",
      "::ffff:+127.0.0.1",
      "::ffff:127.0.0.1.",
      "::ffff:127.0.0.1%",
      "127.0.0.1..",
      "127.0.0.1%eth0",
    ];
    for (const ip of mustBePublicOrInvalid) {
      expect(isPrivateIp(ip), `expected false: ${ip}`).toBe(false);
    }

    // Seeded format-equivalence fuzzing across IPv4 encodings
    const rng = createRng(FUZZ_SEED ^ 0x2020);
    const trials = 3000 * FUZZ_SCALE;
    for (let i = 0; i < trials; i++) {
      const a = rng.int(0, 255);
      const b = rng.int(0, 255);
      const c = rng.int(0, 255);
      const d = rng.int(0, 255);
      const dotted = `${a}.${b}.${c}.${d}`;
      const u32 = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
      const expected = isPrivateIp(dotted);

      expect(isPrivateIp(String(u32))).toBe(expected);
      expect(isPrivateIp(`0x${u32.toString(16)}`)).toBe(expected);
      expect(isPrivateIp(`${dotted}.`)).toBe(expected);
      expect(isPrivateIp(`::ffff:${dotted}`)).toBe(expected);
      expect(isPrivateIp(`64:ff9b::${dotted}`)).toBe(expected);
      if (u32 > 1) {
        expect(isPrivateIp(`::${dotted}`)).toBe(expected);
      }
    }
  });

  it("stays linear-time on long URLs, deeply nested encodings, and large allow-lists", () => {
    const start = performance.now();
    const deepEncoded = `https://api.example.com/v1/${"%25".repeat(20000)}2e`;
    expect(
      matchesAllowListEntry(deepEncoded, "https://api.example.com/v1/"),
    ).toBe(false);

    const longValid = `https://api.example.com/v1/${"a".repeat(50000)}`;
    expect(
      matchesAllowListEntry(longValid, "https://api.example.com/v1/"),
    ).toBe(true);

    const bigAllowList = Array.from(
      { length: 250 },
      (_, idx) => `https://svc-${idx}.example.com/v1/`,
    );
    for (let i = 0; i < 40; i++) {
      expect(
        isUrlAllowed(
          `https://svc-249.example.com/v1/${"x".repeat(2000)}`,
          bigAllowList,
        ),
      ).toBe(true);
    }

    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(2000);
  });
});
