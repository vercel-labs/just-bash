/**
 * Structured fuzz suite for TB3 secure fetch (redirects, credential stripping,
 * firewall header isolation, response-size bounds, prototype pollution) and
 * adversarial `curl` inputs (headers, multipart forms, write-out, flags).
 *
 * Strictly offline (mocked `_fetch` transport only; zero real network or DNS calls).
 */

import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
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
import { createSecureFetch } from "./fetch.js";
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
  RedirectNotAllowedError,
  ResponseTooLargeError,
  TooManyRedirectsError,
} from "./types.js";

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
});
