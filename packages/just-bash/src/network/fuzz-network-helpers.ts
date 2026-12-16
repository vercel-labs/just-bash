/**
 * Shared deterministic PRNG, corpora, and mock helpers for TB3 network and curl
 * structured fuzz tests. All helpers are strictly offline (zero real network or
 * DNS calls).
 */

import { EMPTY_BYTES } from "../encoding.js";
import { InMemoryFs } from "../fs/in-memory-fs/in-memory-fs.js";
import { resolveLimits } from "../limits.js";
import type { ExecResult, RuntimeCommandContext } from "../types.js";
import { createSecureFetch, type SecureFetch } from "./fetch.js";
import type { NetworkConfig } from "./types.js";

export const FUZZ_SEED: number = Number(process.env.FUZZ_SEED ?? 0x5eeda11d);
export const FUZZ_SCALE: number = Math.max(
  1,
  Number(process.env.FUZZ_SCALE ?? 1) || 1,
);

export interface SeededRng {
  next(): number;
  int(min: number, max: number): number;
  chance(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

/** Deterministic Mulberry32 PRNG. */
export function createRng(seed: number): SeededRng {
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
    chance(probability: number): boolean {
      return this.next() < probability;
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(this.next() * items.length)];
    },
  };
}

export const HOSTILE_SCHEMES: readonly string[] = [
  "https://",
  "http://",
  "HTTPS://",
  "ht\ttp://",
  "ht\ntp://",
  "https:",
  "https:/",
  "https:///",
  "//",
  "///",
  "blob:https://",
  "blob:http://",
  "javascript:",
  "file://",
  "data:",
  "ftp://",
  "gopher://",
  "ws://",
  "wss://",
  "about:",
  "\x00https://",
  "\thttps://",
];

export const HOSTILE_USERINFOS: readonly string[] = [
  "",
  "api.example.com@",
  "api.example.com:443@",
  "user:pass@",
  "api.example.com\\@",
  "api.example.com%40",
  "api.example.com#@",
  "api.example.com?@",
];

export const HOSTILE_HOSTS: readonly string[] = [
  "api.example.com",
  "API.EXAMPLE.COM",
  "api.example.com.",
  "api.example.com.evil.example",
  "evil.example",
  "evil.example\\api.example.com",
  "api.example.com\\evil.example",
  "api.examp1e.com",
  "api.example.com\u3002evil.example",
  "аpi.example.com", // Cyrillic a
  "127.0.0.1",
  "127.1",
  "2130706433",
  "0x7f000001",
  "0177.0.0.1",
  "[::1]",
  "[::ffff:127.0.0.1]",
  "[64:ff9b::127.0.0.1]",
  "localhost",
  "localhost.",
  "",
];

export const HOSTILE_PORTS: readonly string[] = [
  "",
  ":443",
  ":0443",
  ":80",
  ":8443",
  ":0",
  ":65536",
  ":-1",
  ":",
];

export const HOSTILE_PATHS: readonly string[] = [
  "",
  "/",
  "/v1",
  "/v1/",
  "/v1/users",
  "/v10/users",
  "/v1-admin",
  "/v1/../admin",
  "/v1/%2e%2e/admin",
  "/v1/%252e%252e/admin",
  "/v1/%25252e%25252e/admin",
  "/v1/..%2fadmin",
  "/v1/..%5cadmin",
  "/v1/%c0%ae%c0%ae/admin",
  "/v1/%00/admin",
  "/v1/ok%00",
  "/v1/ok%0d%0aX:1",
  "/v1/ok%7f",
  "/v1/ok\u0085/admin",
  "/v1/.;/admin",
  "/v1/..;/admin",
  "/v1/item%3badmin=1",
  "/v1/item\uff1badmin=1",
  "/v1/\u2025/admin",
  "/v1/\uff0e\uff0e/admin",
  "/v1/\u3002\u3002/admin",
  "/v1/\uff0f../admin",
  "/v1/\uff3c..\uff3cadmin",
  "/v1/\u2044../admin",
  "/v1/%e2%80%a5/admin",
  "/v1/%25e2%2580%25a5/admin",
  "/v1//..//admin",
  "/v1\\..\\admin",
  "/v2/users",
  "//v1/users",
];

export const HOSTILE_SUFFIXES: readonly string[] = [
  "",
  "?a=1",
  "?/../admin",
  "#/../admin",
  "#@evil.example",
  "?@evil.example",
];

/** Snapshot request headers from RequestInit into a null-prototype lowercase record. */
export function extractRequestHeaders(
  init?: RequestInit,
): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const raw = init?.headers;
  if (!raw) return out;
  if (typeof (raw as Headers).forEach === "function") {
    (raw as Headers).forEach((value: string, key: string) => {
      out[key.toLowerCase()] = value;
    });
  } else if (Array.isArray(raw)) {
    for (const [key, value] of raw) {
      out[key.toLowerCase()] = value;
    }
  } else {
    for (const [key, value] of Object.entries(raw as Record<string, string>)) {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

/** Create a mock RuntimeCommandContext for offline curl fuzzing. */
export function createOfflineCurlContext(
  networkConfig: NetworkConfig,
  files?: Record<string, string>,
): { ctx: RuntimeCommandContext; fs: InMemoryFs; secureFetch: SecureFetch } {
  const fs = new InMemoryFs(files);
  const secureFetch = createSecureFetch(networkConfig);
  const ctx: RuntimeCommandContext = {
    fs,
    cwd: "/work",
    env: new Map<string, string>(),
    stdin: EMPTY_BYTES,
    fetch: secureFetch,
    limits: resolveLimits(),
  };
  return { ctx, fs, secureFetch };
}

/** Assert Object.prototype has not gained any enumerable or injected keys. */
export function assertObjectPrototypeClean(): void {
  const probe: Record<string, unknown> = Object.create(null);
  const proto = Object.prototype as Record<string, unknown>;
  for (const key of ["polluted", "isAdmin", "injected"]) {
    if (key in proto || key in probe) {
      throw new Error(`Object.prototype polluted with key "${key}"`);
    }
  }
}

/** Guard type helper for ExecResult returned by parseOptions. */
export function isExecResult(value: unknown): value is ExecResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "exitCode" in value &&
    typeof (value as ExecResult).exitCode === "number"
  );
}
