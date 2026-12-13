/**
 * Structured fuzz suite for TB3 secure fetch (redirects, credential stripping,
 * firewall header isolation, response-size bounds, prototype pollution) and
 * adversarial `curl` inputs (headers, multipart forms, write-out, flags).
 *
 * Strictly offline (mocked `_fetch` transport only; zero real network or DNS calls).
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Bash } from "../Bash.js";
import { curlCommand } from "../commands/curl/curl.js";
import {
  encodeCurlData,
  generateMultipartBody,
  parseFormField,
} from "../commands/curl/form.js";
import { parseOptions } from "../commands/curl/parse.js";
import {
  applyWriteOut,
  extractFilename,
} from "../commands/curl/response-formatting.js";
import { EMPTY_BYTES } from "../encoding.js";
import { ReadWriteFs } from "../fs/read-write-fs/read-write-fs.js";
import {
  ExecutionAbortedError,
  ExecutionLimitError,
} from "../interpreter/errors.js";
import { resolveLimits } from "../limits.js";
import { SecurityViolationError } from "../security/defense-in-depth-box.js";
import type { RuntimeCommandContext } from "../types.js";
import { createSecureFetch, type SecureFetch } from "./fetch.js";
import {
  assertObjectPrototypeClean,
  createOfflineCurlContext,
  createRng,
  extractRequestHeaders,
  FUZZ_SCALE,
  FUZZ_SEED,
  isExecResult,
} from "./fuzz-network-helpers.js";
import {
  type HttpMethod,
  MethodNotAllowedError,
  NetworkAccessDeniedError,
  type NetworkConfig,
  RedirectNotAllowedError,
  ResponseTooLargeError,
  TooManyRedirectsError,
} from "./types.js";

type MockLookupResult = { address: string; family: number };

const dnsLookup = vi.fn<(hostname: string) => Promise<MockLookupResult[]>>();

vi.mock("node:dns/promises", () => {
  const mocked = (hostname: string) => dnsLookup(hostname);
  return { lookup: mocked, default: { lookup: mocked } };
});

describe("TB3 fuzz: secure fetch redirects, response limits, and headers", () => {
  it("blocks non-HTTP(S) schemes on initial request and redirects even with full internet access", async () => {
    const nonHttpUrls = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/plain,hello",
      "ftp://example.com/file",
      "blob:https://api.example.com/123",
    ];

    for (const badUrl of nonHttpUrls) {
      const transport = vi.fn(async () => new Response("unreachable"));
      const secureFetch = createSecureFetch({
        dangerouslyAllowFullInternetAccess: true,
        denyPrivateRanges: false,
        _fetch: transport,
      });

      await expect(secureFetch(badUrl)).rejects.toThrow(
        NetworkAccessDeniedError,
      );
      expect(transport).not.toHaveBeenCalled();

      // Also test redirect to non-HTTP(S) scheme
      let hop = 0;
      const redirectTransport = vi.fn(async () => {
        hop++;
        if (hop === 1) {
          return new Response("", {
            status: 302,
            headers: { location: badUrl },
          });
        }
        return new Response("unreachable");
      });
      const secureFetchRedir = createSecureFetch({
        dangerouslyAllowFullInternetAccess: true,
        denyPrivateRanges: false,
        _fetch: redirectTransport,
      });

      await expect(
        secureFetchRedir("https://api.example.com/start"),
      ).rejects.toThrow(RedirectNotAllowedError);
      expect(redirectTransport).toHaveBeenCalledTimes(1);
    }
  });

  it("blocks private/special-purpose IP literals at preflight before DNS or transport", async () => {
    const privateUrls = [
      "http://127.0.0.1/admin",
      "http://127.1/admin",
      "http://localhost./admin",
      "http://sub.localhost./admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://224.0.0.1/ssdp",
      "http://[::1]/admin",
      "http://[::127.0.0.1]/admin",
      "http://[::ffff:0:127.0.0.1]/admin",
      "http://[64:ff9b::127.0.0.1]/admin",
      "http://[2001::1]/admin",
      "http://[ff02::1]/admin",
      "http://[fec0::1]/admin",
      "http://[100::1]/admin",
    ];

    for (const url of privateUrls) {
      const transport = vi.fn(async () => new Response("unreachable"));
      const secureFetch = createSecureFetch({
        dangerouslyAllowFullInternetAccess: true,
        denyPrivateRanges: true,
        _fetch: transport,
      });
      await expect(secureFetch(url), `should block ${url}`).rejects.toThrow(
        NetworkAccessDeniedError,
      );
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it("blocks hostile relative/absolute/malformed redirects and cancels redirect body streams", async () => {
    const hostileLocations = [
      "../admin",
      "../../etc/passwd",
      "/admin",
      "//evil.example/v1/ok",
      "/\\evil.example/v1/ok",
      "/v1/%2e%2e/admin",
      "/v1/%252e%252e/admin",
      "/v1/%e2%80%a5/admin",
      "/v1/%00/admin",
      "/v1/..;/admin",
      "/v10/ok",
      "https://api.example.com@evil.example/v1/ok",
      "http://api.example.com/v1/ok",
      "https://api.example.com:8443/v1/ok",
      "blob:https://api.example.com/123",
      "javascript:alert(1)",
      "http://[invalid-ipv6",
    ];

    for (const location of hostileLocations) {
      let bodyCancelled = false;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          bodyCancelled = true;
        },
      });
      let hop2Reached = false;
      const secureFetch = createSecureFetch({
        allowedUrlPrefixes: ["https://api.example.com/v1/"],
        denyPrivateRanges: false,
        _fetch: async (url) => {
          if (String(url).endsWith("/start")) {
            return new Response(stream, {
              status: 302,
              headers: { location },
            });
          }
          hop2Reached = true;
          return new Response("escaped");
        },
      });

      await expect(
        secureFetch("https://api.example.com/v1/start"),
        `Location=${location} must be rejected`,
      ).rejects.toThrow(RedirectNotAllowedError);
      expect(hop2Reached).toBe(false);
      expect(bodyCancelled).toBe(true);
    }
  });

  it("enforces allowedMethods and body clearing across all HTTP method x redirect code pairs", async () => {
    const methods: readonly HttpMethod[] = [
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "DELETE",
      "PATCH",
    ];
    const codes = [301, 302, 303, 307, 308] as const;

    for (const method of methods) {
      for (const status of codes) {
        let hop2Method = "";
        let hop2Body: BodyInit | null | undefined;
        const secureFetch = createSecureFetch({
          allowedUrlPrefixes: ["https://api.example.com"],
          allowedMethods: [method],
          denyPrivateRanges: false,
          _fetch: async (url, init) => {
            if (String(url).endsWith("/hop1")) {
              return new Response("", {
                status,
                headers: { location: "https://api.example.com/hop2" },
              });
            }
            hop2Method = init?.method ?? "GET";
            hop2Body = init?.body;
            return new Response("ok", { status: 200 });
          },
        });

        const rewritesToGet =
          ((status === 301 || status === 302) && method === "POST") ||
          (status === 303 && method !== "GET" && method !== "HEAD");

        if (rewritesToGet) {
          await expect(
            secureFetch("https://api.example.com/hop1", {
              method,
              body: "secret-body",
            }),
          ).rejects.toThrow(MethodNotAllowedError);

          // When GET is also allowed, rewrite must succeed and strip the body.
          let rewrittenMethod = "";
          let rewrittenBody: BodyInit | null | undefined;
          const sfWithGet = createSecureFetch({
            allowedUrlPrefixes: ["https://api.example.com"],
            allowedMethods: [method, "GET"],
            denyPrivateRanges: false,
            _fetch: async (url, init) => {
              if (String(url).endsWith("/hop1")) {
                return new Response("", {
                  status,
                  headers: { location: "https://api.example.com/hop2" },
                });
              }
              rewrittenMethod = init?.method ?? "GET";
              rewrittenBody = init?.body;
              return new Response("ok", { status: 200 });
            },
          });
          const res = await sfWithGet("https://api.example.com/hop1", {
            method,
            body: "secret-body",
          });
          expect(res.status).toBe(200);
          expect(rewrittenMethod).toBe("GET");
          expect(rewrittenBody).toBeUndefined();
        } else {
          const result = await secureFetch("https://api.example.com/hop1", {
            method,
            body: method !== "GET" && method !== "HEAD" ? "payload" : undefined,
          });
          expect(result.status).toBe(200);
          expect(hop2Method).toBe(method);
          if (method !== "GET" && method !== "HEAD") {
            expect(hop2Body).toBe("payload");
          }
        }
      }
    }
  });

  it("strips Authorization, Proxy-Authorization, Cookie on cross-origin redirects and scopes firewall headers", async () => {
    const captured: { url: string; headers: Record<string, string> }[] = [];
    const secureFetch = createSecureFetch({
      allowedUrlPrefixes: [
        {
          url: "https://a.example.com/v1/",
          transform: [{ headers: { Authorization: "Bearer fw-a-v1" } }],
        },
        "https://a.example.com/v2/",
        "https://b.example.com/pub/",
      ],
      denyPrivateRanges: false,
      _fetch: async (url, init) => {
        const u = String(url);
        captured.push({ url: u, headers: extractRequestHeaders(init) });
        if (u.includes("/v1/")) {
          return new Response("", {
            status: 302,
            headers: { location: "https://a.example.com/v2/mid" },
          });
        }
        if (u.includes("/v2/")) {
          return new Response("", {
            status: 302,
            headers: { location: "https://b.example.com/pub/end" },
          });
        }
        return new Response("done", { status: 200 });
      },
    });

    await secureFetch("https://a.example.com/v1/start", {
      headers: {
        Authorization: "Bearer user-secret",
        "Proxy-Authorization": "Basic dXNlcjpwYXNz",
        Cookie: "session=secret",
        "X-Trace": "keep-me",
      },
    });

    expect(captured).toHaveLength(3);
    // Hop 1 (/v1/): firewall overrides user Authorization
    expect(captured[0].headers.authorization).toBe("Bearer fw-a-v1");
    // Hop 2 (same origin /v2/): firewall secret dropped, user headers preserved
    expect(captured[1].headers.authorization).toBe("Bearer user-secret");
    expect(captured[1].headers["proxy-authorization"]).toBe(
      "Basic dXNlcjpwYXNz",
    );
    expect(captured[1].headers.cookie).toBe("session=secret");
    // Hop 3 (cross-origin b.example.com): all credential headers stripped
    expect(captured[2].headers.authorization).toBeUndefined();
    expect(captured[2].headers["proxy-authorization"]).toBeUndefined();
    expect(captured[2].headers.cookie).toBeUndefined();
    expect(captured[2].headers["x-trace"]).toBe("keep-me");
  });

  it("enforces maxResponseSize on Content-Length fast-path and chunked streams with cancellation, handles bad timeoutMs, and guards prototype pollution", async () => {
    // 1. Lying Content-Length > maxResponseSize cancels stream
    let clCancelled = false;
    const clStream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(64));
      },
      cancel() {
        clCancelled = true;
      },
    });
    const sfCl = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com"],
      denyPrivateRanges: false,
      maxResponseSize: 32,
      _fetch: async () =>
        new Response(clStream, {
          status: 200,
          headers: { "content-length": "999999" },
        }),
    });
    await expect(sfCl("https://api.example.com/cl")).rejects.toThrow(
      ResponseTooLargeError,
    );
    expect(clCancelled).toBe(true);

    // 2. Chunked overflow with missing or lying small Content-Length cancels stream early
    let chunkCancelled = false;
    let chunksPulled = 0;
    const chunkStream = new ReadableStream({
      pull(c) {
        chunksPulled++;
        c.enqueue(new Uint8Array(40));
      },
      cancel() {
        chunkCancelled = true;
      },
    });
    const sfChunk = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com"],
      denyPrivateRanges: false,
      maxResponseSize: 100,
      _fetch: async () =>
        new Response(chunkStream, {
          status: 200,
          headers: { "content-length": "10" },
        }),
    });
    await expect(sfChunk("https://api.example.com/chunk")).rejects.toThrow(
      ResponseTooLargeError,
    );
    expect(chunkCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(4);

    // 3. Invalid per-request timeoutMs falls back safely + prototype-polluting headers stay null-proto
    const sfSafe = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com"],
      denyPrivateRanges: false,
      timeoutMs: 5000,
      _fetch: async () =>
        new Response("ok", {
          status: 200,
          headers: [
            ["__proto__", "polluted"],
            ["constructor", "bad"],
            ["prototype", "bad"],
            ["toString", "bad"],
          ],
        }),
    });
    for (const badTimeout of [Number.NaN, -10, 0, Number.POSITIVE_INFINITY]) {
      const res = await sfSafe("https://api.example.com/ok", {
        timeoutMs: badTimeout,
      });
      expect(res.status).toBe(200);
      expect(Object.getPrototypeOf(res.headers)).toBeNull();
    }
    assertObjectPrototypeClean();
  });

  it("seeded multi-hop redirect chain fuzzer never reaches disallowed hosts or exceeds maxRedirects", async () => {
    const rng = createRng(FUZZ_SEED ^ 0x3030);
    const trials = 100 * FUZZ_SCALE;
    const allowedTargets = [
      "https://a.example.com/v1/step",
      "https://b.example.com/v1/step",
      "/v1/rel",
    ];
    const blockedTargets = [
      "https://evil.example/v1/step",
      "https://a.example.com/v2/escaped",
      "../admin",
      "/v1/%2e%2e/admin",
      "javascript:alert(1)",
      "blob:https://a.example.com/1",
    ];

    for (let i = 0; i < trials; i++) {
      const maxRedirects = rng.int(0, 4);
      const chainLen = rng.int(1, 6);
      const injectBlockedAt = rng.chance(0.5) ? rng.int(0, chainLen - 1) : -1;
      let hop = 0;
      const reached: string[] = [];

      const secureFetch = createSecureFetch({
        allowedUrlPrefixes: [
          "https://a.example.com/v1/",
          "https://b.example.com/v1/",
        ],
        denyPrivateRanges: false,
        maxRedirects,
        _fetch: async (url) => {
          const u = String(url);
          reached.push(u);
          if (hop < chainLen) {
            const loc =
              hop === injectBlockedAt
                ? rng.pick(blockedTargets)
                : rng.pick(allowedTargets);
            hop++;
            return new Response("", {
              status: 302,
              headers: { location: loc },
            });
          }
          return new Response("ok", { status: 200 });
        },
      });

      try {
        await secureFetch("https://a.example.com/v1/start");
        expect(injectBlockedAt).toBe(-1);
        expect(chainLen).toBeLessThanOrEqual(maxRedirects);
      } catch (err) {
        expect(
          err instanceof RedirectNotAllowedError ||
            err instanceof TooManyRedirectsError,
        ).toBe(true);
      }

      // Every single URL that reached the transport must be in the allow-list.
      for (const u of reached) {
        const parsed = new URL(u);
        expect(
          parsed.origin === "https://a.example.com" ||
            parsed.origin === "https://b.example.com",
        ).toBe(true);
        expect(parsed.pathname.startsWith("/v1/")).toBe(true);
      }
    }
  });
});

describe("TB3 fuzz: adversarial curl parsing, multipart forms, and write-out", () => {
  it("cleanly rejects invalid/injected header flags without throwing uncaught exceptions", async () => {
    const badHeaderVectors: readonly string[][] = [
      ["-H", "Bad Header: val", "https://api.example.com/v1/ok"],
      ["-H", "X-Test: a\r\nX-Injected: b", "https://api.example.com/v1/ok"],
      ["-H", "X-Test: a\x00b", "https://api.example.com/v1/ok"],
      ["-H", "X-Test: unicode-\u0100", "https://api.example.com/v1/ok"],
      ["--header=Bad\tName: val", "https://api.example.com/v1/ok"],
      ["-A", "ua\r\nX-Evil: 1", "https://api.example.com/v1/ok"],
      ["-A", "ua-\u2603", "https://api.example.com/v1/ok"],
      ["-e", "https://ref\r\nX-Evil: 1", "https://api.example.com/v1/ok"],
      ["-b", "sid=1\x00evil=2", "https://api.example.com/v1/ok"],
      ["-b", "sid=\u0100", "https://api.example.com/v1/ok"],
    ];

    for (const args of badHeaderVectors) {
      const parsed = parseOptions(args);
      expect(
        isExecResult(parsed),
        `parseOptions must return ExecResult for ${args.join(" ")}`,
      ).toBe(true);
      if (isExecResult(parsed)) {
        expect(parsed.exitCode).toBe(3);
      }

      const transport = vi.fn(async () => new Response("unreachable"));
      const { ctx } = createOfflineCurlContext({
        allowedUrlPrefixes: ["https://api.example.com/v1/"],
        denyPrivateRanges: false,
        _fetch: transport,
      });
      const res = await curlCommand.execute(args, ctx);
      expect(res.exitCode).toBe(3);
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it("prevents multipart header/CRLF/quote injection, boundary spoofing, and lone-surrogate URIError", () => {
    const hostileField = parseFormField(
      'field"\r\nX-Injected: 1=body;filename=f"\r\nX-File: 2;type=text/plain\r\nX-Type: 3',
    );
    expect(hostileField).not.toBeNull();
    if (hostileField) {
      const { body, boundary } = generateMultipartBody(
        [hostileField],
        new Map(),
      );
      expect(body).not.toContain("\r\nX-Injected:");
      expect(body).not.toContain("\r\nX-File:");
      expect(body).not.toContain("\r\nX-Type:");
      expect(body).toContain('name="field%22%0D%0AX-Injected: 1"');
      expect(body).toContain('filename="f%22%0D%0AX-File: 2"');
      expect(body).toContain("Content-Type: text/plainX-Type: 3\r\n");
      expect(boundary.length).toBeGreaterThanOrEqual(40);
    }

    // Two generated boundaries must be unpredictable (random)
    const b1 = generateMultipartBody([{ name: "a", value: "1" }], new Map());
    const b2 = generateMultipartBody([{ name: "a", value: "1" }], new Map());
    expect(b1.boundary).not.toBe(b2.boundary);

    // Lone UTF-16 surrogates must not throw URIError
    expect(() => encodeCurlData("\ud800\udfff\ud801")).not.toThrow();
    expect(encodeCurlData("\ud800")).toBe("%ef%bf%bd");

    // extractFilename never returns traversal names
    for (const u of [
      "https://api.example.com/v1/..",
      "https://api.example.com/v1/.",
      "https://api.example.com/v1/",
      "not-a-url",
    ]) {
      const fn = extractFilename(u);
      expect(fn).not.toBe(".");
      expect(fn).not.toBe("..");
      expect(fn.includes("/")).toBe(false);
      expect(fn.includes("\\")).toBe(false);
    }
  });

  it("applyWriteOut is single-pass and immune to template injection and $'/$& quadratic amplification", () => {
    const injected = applyWriteOut("%{content_type}", {
      status: 200,
      headers: {
        "content-type": "text/plain; %{url_effective} %{size_download} \\n",
      },
      url: "https://api.example.com/v1/secret?k=1",
      bodyLength: 99,
    });
    expect(injected).toBe("text/plain; %{url_effective} %{size_download} \\n");

    const dollarRes = applyWriteOut("%{content_type}-TAIL", {
      status: 200,
      headers: { "content-type": "$'$'$'$$$&" },
      url: "https://api.example.com/v1/",
      bodyLength: 1,
    });
    expect(dollarRes).toBe("$'$'$'$$$&-TAIL");

    const amp = applyWriteOut("%{content_type}".repeat(100), {
      status: 200,
      headers: { "content-type": "%{url_effective}".repeat(50) },
      url: `https://api.example.com/v1/${"x".repeat(500)}`,
      bodyLength: 1,
    });
    expect(amp).toBe("%{url_effective}".repeat(5000));
  });

  it("handles chained curl -v -u -b -F -c -D -o -w -- with cross-origin redirect without leaking secrets", async () => {
    const captured: {
      url: string;
      headers: Record<string, string>;
      body?: unknown;
    }[] = [];
    const { ctx, fs } = createOfflineCurlContext(
      {
        allowedUrlPrefixes: [
          {
            url: "https://api.example.com/v1/",
            transform: [
              { headers: { Authorization: "Bearer fw-secret-token" } },
            ],
          },
          "https://cdn.example.com/pub/",
        ],
        allowedMethods: ["GET", "POST"],
        denyPrivateRanges: false,
        _fetch: async (url, init) => {
          const u = String(url);
          captured.push({
            url: u,
            headers: extractRequestHeaders(init),
            body: init?.body,
          });
          if (u.startsWith("https://api.example.com")) {
            return new Response("redir", {
              status: 302,
              headers: {
                location: "https://cdn.example.com/pub/out.txt",
                "set-cookie": "hop1=1",
              },
            });
          }
          return new Response("final-payload", {
            status: 200,
            headers: [
              ["content-type", "text/plain; %{url_effective} $'"],
              ["set-cookie", "hop2=2"],
              ["__proto__", "polluted"],
            ],
          });
        },
      },
      { "/work/doc.txt": "upload-content" },
    );

    const res = await curlCommand.execute(
      [
        "-v",
        "-u",
        "alice:userpass",
        "-b",
        "sid=secret",
        "-F",
        'f"\r\nX-Bad:1=@doc.txt;filename=a"\r\nX-B:2;type=text/plain\r\nX-C:3',
        "-c",
        "jar.txt",
        "-D",
        "dump.txt",
        "-o",
        "saved.txt",
        "-w",
        "%{http_code}|%{content_type}|%{url_effective}\\n",
        "--",
        "https://api.example.com/v1/upload",
      ],
      ctx,
    );

    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain("fw-secret-token");
    expect(res.stdout).not.toContain("alice:userpass");
    expect(res.stdout).toContain(
      "200|text/plain; %{url_effective} $'|https://cdn.example.com/pub/out.txt\n",
    );
    expect(captured[0].headers.authorization).toBe("Bearer fw-secret-token");
    expect(captured[1].headers.authorization).toBeUndefined();
    expect(captured[1].headers.cookie).toBeUndefined();
    expect(String(captured[0].body)).not.toContain("\r\nX-Bad:");
    expect(await fs.readFile("/work/saved.txt")).toBe("final-payload");
    expect(await fs.readFile("/work/jar.txt")).toBe("hop2=2");
    assertObjectPrototypeClean();
  });

  it("seeded random curl argument fuzzer produces zero uncaught exceptions and respects allow-list", async () => {
    const rng = createRng(FUZZ_SEED ^ 0x4040);
    const flags = [
      "-X",
      "-H",
      "-d",
      "--data-raw",
      "--data-binary",
      "--data-urlencode",
      "-F",
      "-u",
      "-A",
      "-e",
      "-b",
      "-c",
      "-T",
      "-m",
      "--connect-timeout",
      "-o",
      "-D",
      "-O",
      "-I",
      "-i",
      "-s",
      "-S",
      "-f",
      "-L",
      "-G",
      "-v",
      "--max-redirs",
      "-w",
      "--",
      "-sSfL",
    ];
    const values = [
      "",
      "GET",
      "POST",
      "BAD METHOD",
      "GET\r\nX:1",
      "X-Ok: 1",
      "Bad Name: 1",
      "X-Crlf: a\r\nb",
      "X-Nul: a\x00b",
      "X-Uni: \u0100",
      "\ud800",
      "a=1",
      "@file.txt",
      "@-",
      "name@file.txt",
      'a"=b;filename=c"\r\nd;type=text/plain\r\nX:1',
      "0",
      "-1",
      "Infinity",
      "NaN",
      "%{http_code}%{content_type}%{url_effective}%{size_download}\\n",
      "https://api.example.com/v1/ok",
      "https://evil.example/bad",
      "http://127.0.0.1/admin",
      "blob:https://api.example.com/123",
      "file:///etc/passwd",
      "[1-99999999]",
      "{a,b}{c,d}",
      "__proto__",
      "constructor",
    ];

    const iterations = 400 * FUZZ_SCALE;
    for (let i = 0; i < iterations; i++) {
      const argc = rng.int(1, 8);
      const args: string[] = [];
      for (let j = 0; j < argc; j++) {
        args.push(rng.chance(0.5) ? rng.pick(flags) : rng.pick(values));
      }

      const reachedUrls: string[] = [];
      const { ctx } = createOfflineCurlContext(
        {
          allowedUrlPrefixes: ["https://api.example.com/v1/"],
          allowedMethods: ["GET", "HEAD", "POST", "PUT"],
          denyPrivateRanges: false,
          _fetch: async (url) => {
            reachedUrls.push(String(url));
            return new Response("ok", {
              status: 200,
              headers: { "content-type": "text/plain" },
            });
          },
        },
        { "/work/file.txt": "hello\n" },
      );

      const res = await curlCommand.execute(args, ctx);
      expect(typeof res.exitCode).toBe("number");
      for (const u of reachedUrls) {
        const parsed = new URL(u);
        expect(parsed.origin).toBe("https://api.example.com");
        expect(parsed.pathname.startsWith("/v1/")).toBe(true);
      }
    }
    assertObjectPrototypeClean();
  });

  it("stays linear-time on large curl argument lists, forms, write-out strings, and encodings", () => {
    const start = performance.now();

    const bigArgs: string[] = [];
    for (let i = 0; i < 1000; i++) {
      bigArgs.push("-H", `X-H-${i}: value-${i}`);
    }
    bigArgs.push("https://api.example.com/v1/ok");
    const parsed = parseOptions(bigArgs);
    expect(isExecResult(parsed)).toBe(false);

    parseFormField(`a=${";filename=x".repeat(3000)};type=${"t".repeat(3000)}`);

    applyWriteOut("%{content_type}".repeat(3000), {
      status: 200,
      headers: { "content-type": "$'$'$'%{url_effective}" },
      url: `https://api.example.com/v1/${"a".repeat(500)}`,
      bodyLength: 10,
    });

    encodeCurlData("\ud800a".repeat(5000));

    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("rejects invalid and CRLF HTTP methods even with dangerouslyAllowFullInternetAccess", async () => {
    const badMethods = ["GET\r\nX-Injected: 1", "BAD METHOD", "", "POST\x00"];
    for (const method of badMethods) {
      const transport = vi.fn(async () => new Response("unreachable"));
      const secureFetch = createSecureFetch({
        dangerouslyAllowFullInternetAccess: true,
        denyPrivateRanges: false,
        _fetch: transport,
      });
      await expect(
        secureFetch("https://api.example.com/v1/ok", { method }),
        `secureFetch must reject method ${JSON.stringify(method)}`,
      ).rejects.toThrow(MethodNotAllowedError);
      expect(transport).not.toHaveBeenCalled();

      const { ctx } = createOfflineCurlContext({
        dangerouslyAllowFullInternetAccess: true,
        denyPrivateRanges: false,
        _fetch: transport,
      });
      const res = await curlCommand.execute(
        ["-X", method, "https://api.example.com/v1/ok"],
        ctx,
      );
      expect(res.exitCode).toBe(3);
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it("parses -F ;type= and ;filename= parameters in either order", () => {
    const typeFirst = parseFormField(
      "file=@doc.txt;type=text/plain;filename=custom.txt",
    );
    expect(typeFirst).toEqual({
      name: "file",
      value: "@doc.txt",
      filename: "custom.txt",
      contentType: "text/plain",
    });

    const filenameFirst = parseFormField(
      "file=@doc.txt;filename=custom.txt;type=text/plain",
    );
    expect(filenameFirst).toEqual({
      name: "file",
      value: "@doc.txt",
      filename: "custom.txt",
      contentType: "text/plain",
    });
  });

  it("handles curl file I/O against directories, symlinks, NUL paths, and -O redirect isolation", async () => {
    // 1. InMemoryFs directory, dangling symlink, NUL-byte, and -O isolation checks
    const { ctx, fs } = createOfflineCurlContext(
      {
        allowedUrlPrefixes: [
          "https://api.example.com/v1/",
          "https://cdn.example.com/v1/",
        ],
        allowedMethods: ["GET", "POST", "PUT"],
        denyPrivateRanges: false,
        _fetch: async (url) => {
          if (String(url).endsWith("/safe.txt")) {
            return new Response("", {
              status: 302,
              headers: {
                location: "https://cdn.example.com/v1/redirected-name.sh",
              },
            });
          }
          return new Response("remote-payload", {
            status: 200,
            headers: {
              "content-type": "text/plain",
              "content-disposition": 'attachment; filename="../../pwned.sh"',
              "set-cookie": "c=1",
            },
          });
        },
      },
      { "/work/dir/nested.txt": "nested" },
    );
    await fs.symlink("/etc/passwd", "/work/dangling.txt");

    const errorVectors: readonly string[][] = [
      ["-d", "@dir", "https://api.example.com/v1/ok"],
      ["--data-binary", "@dir", "https://api.example.com/v1/ok"],
      ["--data-urlencode", "k@dir", "https://api.example.com/v1/ok"],
      ["-T", "dir", "https://api.example.com/v1/ok"],
      ["-d", "@dangling.txt", "https://api.example.com/v1/ok"],
    ];
    for (const args of errorVectors) {
      const res = await curlCommand.execute(args, ctx);
      expect(res.exitCode, `expected failure for: ${args.join(" ")}`).not.toBe(
        0,
      );
    }

    // -O writes strictly to the original URL's filename, ignoring redirect target and Content-Disposition.
    const oRes = await curlCommand.execute(
      ["-O", "https://api.example.com/v1/safe.txt"],
      ctx,
    );
    expect(oRes.exitCode).toBe(0);
    expect(await fs.readFile("/work/safe.txt")).toBe("remote-payload");
    expect(await fs.exists("/work/redirected-name.sh")).toBe(false);
    expect(await fs.exists("/pwned.sh")).toBe(false);

    // 2. ReadWriteFs with default allowSymlinks: false blocks curl reading or writing through symlinks
    const rootDir = await mkdtemp(join(tmpdir(), "just-bash-curl-fuzz-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "just-bash-curl-out-"));
    try {
      const outsideSecret = join(outsideDir, "secret.txt");
      await writeFile(outsideSecret, "OUTSIDE-HOST-SECRET");
      await symlink(outsideSecret, join(rootDir, "escape-link.txt"));
      await mkdir(join(rootDir, "subdir"));

      const rwFs = new ReadWriteFs({ root: rootDir });
      const capturedBodies: string[] = [];
      const sf = createSecureFetch({
        allowedUrlPrefixes: ["https://api.example.com/v1/"],
        allowedMethods: ["GET", "POST", "PUT"],
        denyPrivateRanges: false,
        _fetch: async (_u, init) => {
          if (typeof init?.body === "string") capturedBodies.push(init.body);
          return new Response("ok", {
            status: 200,
            headers: { "set-cookie": "s=1" },
          });
        },
      });
      const rwCtx: RuntimeCommandContext = {
        fs: rwFs,
        cwd: "/",
        env: new Map<string, string>(),
        stdin: EMPTY_BYTES,
        fetch: sf,
        limits: resolveLimits(),
      };

      for (const args of [
        ["-d", "@escape-link.txt", "https://api.example.com/v1/up"],
        ["--data-binary", "@escape-link.txt", "https://api.example.com/v1/up"],
        [
          "--data-urlencode",
          "k@escape-link.txt",
          "https://api.example.com/v1/up",
        ],
        ["-T", "escape-link.txt", "https://api.example.com/v1/up"],
        ["-o", "escape-link.txt", "https://api.example.com/v1/up"],
        ["-D", "escape-link.txt", "https://api.example.com/v1/up"],
        ["-c", "escape-link.txt", "https://api.example.com/v1/up"],
        ["-o", "subdir", "https://api.example.com/v1/up"],
        ["-D", "subdir", "https://api.example.com/v1/up"],
        ["-c", "subdir", "https://api.example.com/v1/up"],
        ["-o", "bad\x00name", "https://api.example.com/v1/up"],
      ]) {
        const res = await curlCommand.execute(args, rwCtx);
        expect(
          res.exitCode,
          `expected rwFs failure for: ${args.join(" ")}`,
        ).not.toBe(0);
      }

      // -F fails closed to empty content on unreadable symlink without leaking secret
      await curlCommand.execute(
        ["-F", "f=@escape-link.txt", "https://api.example.com/v1/up"],
        rwCtx,
      );
      expect(capturedBodies.join("")).not.toContain("OUTSIDE-HOST-SECRET");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("handles curl -u Basic auth edge cases, -b/-c cross-origin cookie isolation, and rejects unsupported config/resolve flags", async () => {
    // 1. -u Basic auth with colons, Unicode, newlines, and lone surrogates never injects CRLF
    for (const userVal of [
      "user:pa:ss:word",
      "user:café😀",
      "user:a\r\nb",
      "user:\ud800",
      ":",
    ]) {
      let seenAuth: string | null = null;
      const { ctx } = createOfflineCurlContext({
        allowedUrlPrefixes: ["https://api.example.com/v1/"],
        denyPrivateRanges: false,
        _fetch: async (_u, init) => {
          seenAuth = extractRequestHeaders(init).authorization ?? null;
          return new Response("ok");
        },
      });
      const res = await curlCommand.execute(
        ["-u", userVal, "https://api.example.com/v1/auth"],
        ctx,
      );
      expect(res.exitCode).toBe(0);
      expect(seenAuth).toMatch(/^Basic [A-Za-z0-9+/=]+$/);
    }

    // 2. -b cookies stripped cross-origin and prototype-key Set-Cookie does not pollute
    const seenCookies: (string | undefined)[] = [];
    const { ctx: ckCtx, fs: ckFs } = createOfflineCurlContext({
      allowedUrlPrefixes: [
        "https://a.example.com/v1/",
        "https://b.example.com/v1/",
      ],
      denyPrivateRanges: false,
      _fetch: async (u, init) => {
        seenCookies.push(extractRequestHeaders(init).cookie);
        if (String(u).startsWith("https://a.example.com")) {
          return new Response("", {
            status: 302,
            headers: {
              location: "https://b.example.com/v1/end",
              "set-cookie": "__proto__=hop1",
            },
          });
        }
        return new Response("ok", {
          status: 200,
          headers: { "set-cookie": "__proto__=hop2; constructor=bad" },
        });
      },
    });
    const ckRes = await curlCommand.execute(
      [
        "-b",
        "session=topsecret",
        "-c",
        "jar.txt",
        "https://a.example.com/v1/start",
      ],
      ckCtx,
    );
    expect(ckRes.exitCode).toBe(0);
    expect(seenCookies).toEqual(["session=topsecret", undefined]);
    expect(await ckFs.readFile("/work/jar.txt")).toBe(
      "__proto__=hop2; constructor=bad",
    );
    assertObjectPrototypeClean();

    // 3. Unsupported dangerous flags (-K, --config, --resolve) fail closed without reaching transport
    for (const args of [
      ["-K", "/etc/passwd", "https://api.example.com/v1/ok"],
      ["--config", "/etc/passwd", "https://api.example.com/v1/ok"],
      [
        "--resolve",
        "api.example.com:443:127.0.0.1",
        "https://api.example.com/v1/ok",
      ],
    ]) {
      const transport = vi.fn(async () => new Response("unreachable"));
      const { ctx } = createOfflineCurlContext({
        allowedUrlPrefixes: ["https://api.example.com/v1/"],
        denyPrivateRanges: false,
        _fetch: transport,
      });
      const res = await curlCommand.execute(args, ctx);
      expect(res.exitCode).not.toBe(0);
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it("createSecureFetch browser-fallback handles transport throws, pre-aborted signals, stream errors, and SSRF redirects", async () => {
    // Transport throw propagates as Error
    const sfThrow = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com/v1/"],
      denyPrivateRanges: false,
      _fetch: async () => {
        throw new Error("transport exploded");
      },
    });
    await expect(sfThrow("https://api.example.com/v1/ok")).rejects.toThrow(
      "transport exploded",
    );

    // Pre-aborted signal fails without invoking transport
    const abortTransport = vi.fn(async () => new Response("ok"));
    const sfAbort = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com/v1/"],
      denyPrivateRanges: false,
      _fetch: abortTransport,
    });
    const ac = new AbortController();
    ac.abort();
    await expect(
      sfAbort("https://api.example.com/v1/ok", { signal: ac.signal }),
    ).rejects.toThrow();
    expect(abortTransport).not.toHaveBeenCalled();

    // Mid-stream ReadableStream error fails closed
    const sfBadStream = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com/v1/"],
      denyPrivateRanges: false,
      _fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("stream broke"));
            },
          }),
        ),
    });
    await expect(sfBadStream("https://api.example.com/v1/ok")).rejects.toThrow(
      "stream broke",
    );

    // Redirects to obfuscated private IP literals under dangerouslyAllowFullInternetAccess are blocked preflight
    for (const target of [
      "http://%31%32%37.0.0.1/secret",
      "http://127\u30020\u30020\u30021/secret",
      "http://[::ffff:127.0.0.1]/secret",
      "http://[64:ff9b::10.0.0.1]/secret",
      "http://localhost./secret",
    ]) {
      let hops = 0;
      const sf = createSecureFetch({
        dangerouslyAllowFullInternetAccess: true,
        denyPrivateRanges: true,
        _fetch: async () => {
          hops++;
          if (hops === 1) {
            return new Response("", {
              status: 302,
              headers: { location: target },
            });
          }
          return new Response("LEAKED");
        },
      });
      await expect(sf("https://93.184.216.34/start")).rejects.toThrow();
      expect(hops).toBe(1);
    }
  });

  it("blocks response header bombs, redirect-chain header bombs, and conflicting duplicate Content-Length headers", async () => {
    // 1. 500 x 200B response headers rejected and body stream cancelled
    let bombCancelled = false;
    const hugeHeaders = new Headers();
    for (let i = 0; i < 500; i++) hugeHeaders.set(`x-h-${i}`, "V".repeat(200));
    const sfHeaderBomb = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com/v1/"],
      denyPrivateRanges: false,
      maxResponseSize: 1024,
      _fetch: async () =>
        new Response(
          new ReadableStream({
            cancel() {
              bombCancelled = true;
            },
          }),
          { status: 200, headers: hugeHeaders },
        ),
    });
    await expect(
      sfHeaderBomb("https://api.example.com/v1/bomb"),
    ).rejects.toThrow(ResponseTooLargeError);
    expect(bombCancelled).toBe(true);

    // 2. Cumulative redirect-chain header bomb (3 hops x 200 headers) rejected
    let hop = 0;
    const sfChainBomb = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com/v1/"],
      denyPrivateRanges: false,
      maxResponseSize: 1024,
      _fetch: async () => {
        hop++;
        const h = new Headers();
        for (let i = 0; i < 200; i++) h.set(`x-hop-${i}`, "H".repeat(200));
        h.set("location", `https://api.example.com/v1/hop${hop}`);
        return new Response("", { status: 302, headers: h });
      },
    });
    await expect(
      sfChainBomb("https://api.example.com/v1/start"),
    ).rejects.toThrow(ResponseTooLargeError);

    // 3. Conflicting duplicate Content-Length ("10, 9999999") rejected on fast path
    let clCancelled = false;
    const dupCl = new Headers();
    dupCl.append("content-length", "10");
    dupCl.append("content-length", "9999999");
    const sfDupCl = createSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com/v1/"],
      denyPrivateRanges: false,
      maxResponseSize: 1024,
      _fetch: async () =>
        new Response(
          new ReadableStream({
            cancel() {
              clCancelled = true;
            },
          }),
          { status: 200, headers: dupCl },
        ),
    });
    await expect(sfDupCl("https://api.example.com/v1/cl")).rejects.toThrow(
      ResponseTooLargeError,
    );
    expect(clCancelled).toBe(true);
  });

  it("curl never swallows SecurityViolationError, ExecutionLimitError, or ExecutionAbortedError and blocks symlink writes under defenseInDepth", async () => {
    for (const err of [
      new SecurityViolationError("blocked", {
        type: "eval",
        path: "globalThis.eval",
        message: "blocked",
        timestamp: Date.now(),
        executionId: "fuzz",
      }),
      new ExecutionLimitError("limit hit", "commands"),
      new ExecutionAbortedError("", "aborted\n"),
    ]) {
      const bash = new Bash({
        defenseInDepth: true,
        fetch: async () => {
          throw err;
        },
      });
      const res = await bash.exec(
        "curl -s https://api.example.com/v1/a; echo AFTER=$?",
      );
      expect(res.stdout).not.toContain("AFTER=");
      expect(res.exitCode).not.toBe(0);
    }

    // ReadWriteFs(allowSymlinks: true) still blocks -o / -D / -c escaping sandbox via symlinks
    const rootDir = await mkdtemp(join(tmpdir(), "jb-curl-did-root-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "jb-curl-did-out-"));
    try {
      const secret = join(outsideDir, "secret.txt");
      await writeFile(secret, "OUTSIDE_SECRET_UNTOUCHED");
      await symlink(secret, join(rootDir, "sym.txt"));

      const sf = createSecureFetch({
        allowedUrlPrefixes: ["https://api.example.com/v1/"],
        denyPrivateRanges: false,
        _fetch: async () =>
          new Response("CLOBBERED", {
            status: 200,
            headers: { "set-cookie": "a=b" },
          }),
      });
      const bash = new Bash({
        fs: new ReadWriteFs({ root: rootDir, allowSymlinks: true }),
        cwd: "/",
        defenseInDepth: true,
        fetch: sf,
      });
      for (const flag of ["-o", "-D", "-c"]) {
        const r = await bash.exec(
          `curl -sS ${flag} /sym.txt https://api.example.com/v1/a`,
        );
        expect(r.exitCode).not.toBe(0);
        expect(await readFile(secret, "utf8")).toBe("OUTSIDE_SECRET_UNTOUCHED");
      }
    } finally {
      await rm(rootDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }

    // Prototype-chain keys in headers, cookies, forms, and -w write-out never leak native functions
    const protoKeys = [
      "constructor",
      "prototype",
      "__proto__",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ];
    const txHeaders: Record<string, string> = Object.create(null);
    for (const k of protoKeys) txHeaders[k] = `tx-${k}`;
    const protoSf = createSecureFetch({
      allowedUrlPrefixes: [
        {
          url: "https://api.example.com/v1/",
          transform: [{ headers: txHeaders }],
        },
      ],
      allowedMethods: ["GET", "POST"],
      denyPrivateRanges: false,
      _fetch: async () =>
        new Response("ok", {
          status: 200,
          headers: {
            constructor: "c",
            prototype: "p",
            toString: "t",
            "set-cookie": "constructor=1; __proto__=2; prototype=3",
          },
        }),
    });
    const { ctx: protoCtx } = createOfflineCurlContext({
      allowedUrlPrefixes: ["https://api.example.com/v1/"],
      denyPrivateRanges: false,
      _fetch: async () => new Response("ok"),
    });
    protoCtx.fetch = protoSf;
    const protoArgs = [
      ...protoKeys.flatMap((k) => ["-H", `${k}: v-${k}`, "-F", `${k}=f-${k}`]),
      "-b",
      "constructor=1; __proto__=2; prototype=3",
      "-w",
      "%{constructor}%{__proto__}%{prototype}%{toString}",
      "https://api.example.com/v1/proto",
    ];
    const protoRes = await curlCommand.execute(protoArgs, protoCtx);
    expect(protoRes.exitCode).toBe(0);
    expect(protoRes.stdout).not.toContain("[native code]");
    expect(protoRes.stdout).toContain(
      "%{constructor}%{__proto__}%{prototype}%{toString}",
    );
    assertObjectPrototypeClean();
  });
});

describe("TB3 fuzz: DNS resolution, rebinding, mixed A/AAAA, and concurrent isolation", () => {
  const PUBLIC_V4: MockLookupResult = { address: "93.184.216.34", family: 4 };
  let guardedCreateSecureFetch: (config: NetworkConfig) => SecureFetch;
  let guardedTypes: typeof import("./types.js");

  beforeAll(async () => {
    vi.resetModules();
    [{ createSecureFetch: guardedCreateSecureFetch }, guardedTypes] =
      await Promise.all([import("./fetch.js"), import("./types.js")]);

    // Confirm mocked node:dns/promises is wired into guarded-fetch.
    dnsLookup.mockImplementation(async () => [PUBLIC_V4]);
    await guardedCreateSecureFetch({
      dangerouslyAllowFullInternetAccess: true,
      denyPrivateRanges: true,
      _fetch: async () => new Response("probe"),
    })("https://probe.example/");
    expect(dnsLookup).toHaveBeenCalledWith("probe.example");
    dnsLookup.mockReset();
  });

  afterEach(() => {
    dnsLookup.mockReset();
  });

  it("blocks mixed A/AAAA answers whenever any resolved record is private, reserved, or tunneled", async () => {
    const unsafeAnswers: readonly MockLookupResult[] = [
      { address: "127.0.0.1", family: 4 },
      { address: "10.0.0.1", family: 4 },
      { address: "169.254.169.254", family: 4 },
      { address: "100.64.0.1", family: 4 },
      { address: "224.0.0.1", family: 4 },
      { address: "0.0.0.0", family: 4 },
      { address: "::1", family: 6 },
      { address: "::ffff:127.0.0.1", family: 6 },
      { address: "::ffff:0:127.0.0.1", family: 6 },
      { address: "64:ff9b::10.0.0.1", family: 6 },
      { address: "2002:7f00:1::1", family: 6 },
      { address: "2001::1", family: 6 },
      { address: "fe80::1", family: 6 },
      { address: "fec0::1", family: 6 },
      { address: "fc00::1", family: 6 },
      { address: "ff02::1", family: 6 },
    ];

    for (const bad of unsafeAnswers) {
      for (const order of [
        [PUBLIC_V4, bad],
        [bad, PUBLIC_V4],
      ]) {
        dnsLookup.mockImplementation(async () => order);
        const transport = vi.fn(async () => new Response("unreachable"));
        const sf = guardedCreateSecureFetch({
          allowedUrlPrefixes: ["https://api.example.com"],
          denyPrivateRanges: true,
          _fetch: transport,
        });
        await expect(
          sf("https://api.example.com/data"),
          `mixed answer with ${bad.address} must be blocked`,
        ).rejects.toThrow(guardedTypes.NetworkAccessDeniedError);
        expect(transport).not.toHaveBeenCalled();
      }
    }
  });

  it("blocks DNS rebinding across multi-hop redirects, port changes, and host casing/trailing-dot variants", async () => {
    // 1. Same hostname rebinds from public -> loopback between hop 1 and hop 2
    let lookupCount = 0;
    dnsLookup.mockImplementation(async () => {
      lookupCount++;
      return lookupCount === 1
        ? [PUBLIC_V4]
        : [{ address: "127.0.0.1", family: 4 }];
    });
    const rebindTransport = vi.fn(
      async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://api.example.com/hop2" },
        }),
    );
    const sfRebind = guardedCreateSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com"],
      denyPrivateRanges: true,
      _fetch: rebindTransport,
    });
    await expect(sfRebind("https://api.example.com/hop1")).rejects.toThrow(
      guardedTypes.RedirectNotAllowedError,
    );
    expect(rebindTransport).toHaveBeenCalledTimes(1);

    // 2. Port change & trailing-dot mismatch are rejected by allow-list before DNS
    dnsLookup.mockReset();
    dnsLookup.mockImplementation(async () => [PUBLIC_V4]);
    const strictTransport = vi.fn(async () => new Response("ok"));
    const sfStrict = guardedCreateSecureFetch({
      allowedUrlPrefixes: ["https://api.example.com"],
      denyPrivateRanges: true,
      _fetch: strictTransport,
    });
    await expect(sfStrict("https://API.EXAMPLE.COM./data")).rejects.toThrow(
      guardedTypes.NetworkAccessDeniedError,
    );
    await expect(sfStrict("https://api.example.com:8443/data")).rejects.toThrow(
      guardedTypes.NetworkAccessDeniedError,
    );
    expect(dnsLookup).not.toHaveBeenCalled();
    expect(strictTransport).not.toHaveBeenCalled();

    // 3. Uppercase host (no trailing dot) normalizes cleanly and still runs DNS check
    const res = await sfStrict("https://API.EXAMPLE.COM/data");
    expect(res.status).toBe(200);
    expect(dnsLookup).toHaveBeenCalledWith("api.example.com");
  });

  it("fails closed on empty, whitespace, non-IP, and error DNS answers", async () => {
    const malformedAnswers: readonly MockLookupResult[][] = [
      [],
      [{ address: "", family: 4 }],
      [{ address: "   ", family: 4 }],
      [{ address: "not-an-ip", family: 4 }],
      [{ address: " 127.0.0.1 ", family: 4 }],
    ];
    for (const answers of malformedAnswers) {
      dnsLookup.mockImplementation(async () => answers);
      const transport = vi.fn(async () => new Response("unreachable"));
      const sf = guardedCreateSecureFetch({
        allowedUrlPrefixes: ["https://api.example.com"],
        denyPrivateRanges: true,
        _fetch: transport,
      });
      await expect(sf("https://api.example.com/data")).rejects.toThrow(
        guardedTypes.NetworkAccessDeniedError,
      );
      expect(transport).not.toHaveBeenCalled();
    }

    for (const code of ["ENOTFOUND", "ENODATA", "ESERVFAIL", "ETIMEDOUT"]) {
      dnsLookup.mockImplementation(async () => {
        const err = new Error(`lookup ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      });
      const transport = vi.fn(async () => new Response("unreachable"));
      const sf = guardedCreateSecureFetch({
        allowedUrlPrefixes: ["https://api.example.com"],
        denyPrivateRanges: true,
        _fetch: transport,
      });
      await expect(sf("https://api.example.com/data")).rejects.toThrow(
        guardedTypes.NetworkAccessDeniedError,
      );
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it("isolates concurrent requests with alternating public and private DNS resolutions", async () => {
    dnsLookup.mockImplementation(async (hostname: string) => {
      const isPrivate = hostname.startsWith("priv-");
      // Interleave microtasks to exercise concurrency
      await Promise.resolve();
      return isPrivate ? [{ address: "10.0.0.5", family: 4 }] : [PUBLIC_V4];
    });

    const reached: string[] = [];
    const sf = guardedCreateSecureFetch({
      dangerouslyAllowFullInternetAccess: true,
      denyPrivateRanges: true,
      _fetch: async (url) => {
        reached.push(String(url));
        return new Response("ok", { status: 200 });
      },
    });

    const tasks = Array.from({ length: 20 }, (_, i) => {
      const host = i % 2 === 0 ? `pub-${i}.example` : `priv-${i}.example`;
      return sf(`https://${host}/check`)
        .then(() => ({ host, ok: true }))
        .catch((err) => ({ host, ok: false, err }));
    });
    const results = await Promise.all(tasks);

    for (const r of results) {
      if (r.host.startsWith("pub-")) {
        expect(r.ok).toBe(true);
      } else {
        expect(r.ok).toBe(false);
        expect(
          "err" in r && r.err instanceof guardedTypes.NetworkAccessDeniedError,
        ).toBe(true);
      }
    }
    expect(reached.every((u) => u.includes("pub-"))).toBe(true);
    expect(reached).toHaveLength(10);
  });
});
