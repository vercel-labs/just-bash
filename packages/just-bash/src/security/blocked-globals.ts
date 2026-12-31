/**
 * Blocked Globals for Defense-in-Depth Box
 *
 * This module defines which JavaScript globals should be blocked during
 * bash script execution to prevent code execution escape vectors.
 *
 * IMPORTANT: This is a SECONDARY defense layer. The primary security comes
 * from proper sandboxing and architectural constraints.
 *
 * NOTE: Dynamic import() is handled separately in defense-in-depth-box.ts via
 * ESM loader hooks. This module only defines global/property patching.
 */

import type { SecurityViolationType } from "./types.js";

declare const __BROWSER__: boolean | undefined;

/**
 * Strategy for handling a blocked global.
 * - "throw": Replace with a proxy that throws on access/call
 * - "freeze": Freeze the object to prevent modification
 */
export type BlockStrategy = "throw" | "freeze";

/**
 * Configuration for a blocked global.
 */
export interface BlockedGlobal {
  /**
   * The property name on the target object (e.g., "Function", "eval").
   */
  prop: string;

  /**
   * The target object containing the property.
   * Usually globalThis, but can be other objects like Object.prototype.
   */
  target: object;

  /**
   * Type of violation to record when this global is accessed.
   */
  violationType: SecurityViolationType;

  /**
   * Strategy for blocking this global.
   */
  strategy: BlockStrategy;

  /**
   * Human-readable description of why this is blocked.
   */
  reason: string;

  /**
   * For object proxies (strategy: "throw" on objects): allow reads of these
   * specific property names even inside the sandbox context. Node.js internals
   * read certain properties (e.g., process.env keys) during module loading
   * within the AsyncLocalStorage context, so they must be allowed through.
   */
  allowedKeys?: Set<string>;
}

let blockedGlobalViolationTypes: ReadonlySet<SecurityViolationType> | undefined;

export function getBlockedGlobalViolationTypes(): ReadonlySet<SecurityViolationType> {
  if (!blockedGlobalViolationTypes) getBlockedGlobals();
  // biome-ignore lint/style/noNonNullAssertion: getBlockedGlobals initializes the cache
  return blockedGlobalViolationTypes!;
}

/**
 * Get the list of globals to block during script execution.
 *
 * Note: This function must be called at runtime (not module load time)
 * because some globals may not exist in all environments.
 */
// @banned-pattern-ignore: intentional reference to Function/eval for security blocking
export function getBlockedGlobals(): BlockedGlobal[] {
  const globals: BlockedGlobal[] = [
    // Direct code execution vectors
    {
      prop: "Function",
      target: globalThis,
      violationType: "function_constructor",
      strategy: "throw",
      reason: "Function constructor allows arbitrary code execution",
    },
    {
      prop: "eval",
      target: globalThis,
      violationType: "eval",
      strategy: "throw",
      reason: "eval() allows arbitrary code execution",
    },

    // Timer functions with string argument allow code execution
    {
      prop: "setTimeout",
      target: globalThis,
      violationType: "setTimeout",
      strategy: "throw",
      reason: "setTimeout with string argument allows code execution",
    },
    {
      prop: "setInterval",
      target: globalThis,
      violationType: "setInterval",
      strategy: "throw",
      reason: "setInterval with string argument allows code execution",
    },
    {
      prop: "setImmediate",
      target: globalThis,
      violationType: "setImmediate",
      strategy: "throw",
      reason: "setImmediate could be used to escape sandbox context",
    },

    // Note: We intentionally do NOT block `process` entirely because:
    // 1. Node.js internals (Promise resolution, etc.) use process.nextTick
    // 2. Blocking process entirely breaks normal async operation
    // 3. The primary code execution vectors (Function, eval) are already blocked
    // However, we DO block specific dangerous process properties.
    ...((typeof __BROWSER__ === "undefined" || !__BROWSER__) &&
    typeof process !== "undefined" &&
    process !== null
      ? ([
          {
            prop: "env",
            target: process,
            violationType: "process_env",
            strategy: "throw",
            reason: "process.env could leak sensitive environment variables",
            // Node.js internals and bundled dependencies read these env vars
            // during module loading, file watching, and I/O within the
            // AsyncLocalStorage context. None are user secrets.
            allowedKeys: new Set([
              // Node.js core
              "NODE_V8_COVERAGE",
              "NODE_DEBUG",
              "NODE_DEBUG_NATIVE",
              "NODE_COMPILE_CACHE",
              "NODE_ENV",
              "WATCH_REPORT_DEPENDENCIES",
              // Dependencies
              "FORCE_COLOR", // chalk/supports-color
              "DEBUG", // debug package
              "UNDICI_NO_FG", // undici (Node.js fetch)
              "JEST_WORKER_ID", // jest/vitest worker detection
              "__MINIMATCH_TESTING_PLATFORM__", // minimatch
              "LOG_TOKENS", // query engine debug logging
              "LOG_STREAM", // query engine debug logging
            ]),
          },
          {
            prop: "binding",
            target: process,
            violationType: "process_binding",
            strategy: "throw",
            reason: "process.binding provides access to native Node.js modules",
          },
          {
            prop: "_linkedBinding",
            target: process,
            violationType: "process_binding",
            strategy: "throw",
            reason:
              "process._linkedBinding provides access to native Node.js modules",
          },
          {
            prop: "dlopen",
            target: process,
            violationType: "process_dlopen",
            strategy: "throw",
            reason: "process.dlopen allows loading native addons",
          },
          {
            prop: "_debugProcess",
            target: process,
            violationType: "process_binding",
            strategy: "throw",
            reason:
              "process._debugProcess can enable the V8 inspector on processes",
          },
          {
            prop: "_debugEnd",
            target: process,
            violationType: "process_binding",
            strategy: "throw",
            reason: "process._debugEnd controls the host V8 inspector",
          },
          {
            prop: "openStdin",
            target: process,
            violationType: "process_binding",
            strategy: "throw",
            reason:
              "process.openStdin attaches directly to the host process stdin",
          },
          ...[
            "_getActiveHandles",
            "_getActiveRequests",
            "_rawDebug",
            "_fatalException",
            "_startProfilerIdleNotifier",
            "_stopProfilerIdleNotifier",
            "getuid",
            "geteuid",
            "getgid",
            "getegid",
            "getgroups",
            "setuid",
            "seteuid",
            "setgid",
            "setegid",
            "setgroups",
            "initgroups",
          ].map(
            (prop): BlockedGlobal => ({
              prop,
              target: process,
              violationType: "process_binding",
              strategy: "throw",
              reason: `process.${prop} exposes host handles, direct debug output, or OS credentials`,
            }),
          ),
          ...[
            "moduleLoadList",
            "_preload_modules",
            "allowedNodeEnvironmentFlags",
          ].map(
            (prop): BlockedGlobal => ({
              prop,
              target: process,
              violationType: "process_report",
              strategy: "throw",
              reason: `process.${prop} discloses host runtime modules or flags`,
            }),
          ),
          {
            prop: "hasUncaughtExceptionCaptureCallback",
            target: process,
            violationType: "process_exception_handler",
            strategy: "throw",
            reason:
              "process.hasUncaughtExceptionCaptureCallback discloses host exception handler state",
          },
          {
            prop: "emitWarning",
            target: process,
            violationType: "process_exception_handler",
            strategy: "throw",
            reason: "process.emitWarning injects spoofed host runtime warnings",
          },
          {
            prop: "getBuiltinModule",
            target: process,
            violationType: "process_get_builtin_module",
            strategy: "throw",
            reason:
              "process.getBuiltinModule allows loading native Node.js modules (fs, child_process, vm)",
          },
          // Note: process.mainModule is handled specially in defense-in-depth-box.ts
          // and worker-defense-in-depth.ts because it may be undefined in ESM contexts
          // but we still want to block both reading and setting it.

          // Process control vectors
          {
            prop: "exit",
            target: process,
            violationType: "process_exit",
            strategy: "throw",
            reason: "process.exit could terminate the interpreter",
          },
          {
            prop: "reallyExit",
            target: process,
            violationType: "process_exit",
            strategy: "throw",
            reason: "process.reallyExit could terminate the interpreter",
          },
          {
            prop: "execve",
            target: process,
            violationType: "process_exit",
            strategy: "throw",
            reason:
              "process.execve invokes execve(2) to replace the host process with an arbitrary binary",
          },
          {
            prop: "assert",
            target: process,
            violationType: "process_binding",
            strategy: "throw",
            reason: "process.assert is an internal host assertion primitive",
          },
          {
            prop: "abort",
            target: process,
            violationType: "process_exit",
            strategy: "throw",
            reason: "process.abort could crash the interpreter",
          },
          {
            prop: "kill",
            target: process,
            violationType: "process_kill",
            strategy: "throw",
            reason: "process.kill could signal other processes",
          },
          {
            prop: "_kill",
            target: process,
            violationType: "process_kill",
            strategy: "throw",
            reason: "process._kill could signal other processes",
          },

          // Privilege escalation vectors
          {
            prop: "setuid",
            target: process,
            violationType: "process_setuid",
            strategy: "throw",
            reason: "process.setuid could escalate privileges",
          },
          {
            prop: "setgid",
            target: process,
            violationType: "process_setuid",
            strategy: "throw",
            reason: "process.setgid could escalate privileges",
          },
          {
            prop: "seteuid",
            target: process,
            violationType: "process_setuid",
            strategy: "throw",
            reason: "process.seteuid could escalate effective user privileges",
          },
          {
            prop: "setegid",
            target: process,
            violationType: "process_setuid",
            strategy: "throw",
            reason: "process.setegid could escalate effective group privileges",
          },
          {
            prop: "initgroups",
            target: process,
            violationType: "process_setuid",
            strategy: "throw",
            reason: "process.initgroups could modify supplementary group IDs",
          },
          {
            prop: "setgroups",
            target: process,
            violationType: "process_setuid",
            strategy: "throw",
            reason: "process.setgroups could modify supplementary group IDs",
          },

          // File permission manipulation
          {
            prop: "umask",
            target: process,
            violationType: "process_umask",
            strategy: "throw",
            reason: "process.umask could modify file creation permissions",
          },

          // Information disclosure vectors
          // Note: process.argv and process.execArgv are arrays (objects) so get object proxies
          {
            prop: "argv",
            target: process,
            violationType: "process_argv",
            strategy: "throw",
            reason: "process.argv may contain secrets in CLI arguments",
          },
          {
            prop: "execArgv",
            target: process,
            violationType: "process_argv",
            strategy: "throw",
            reason:
              "process.execArgv may contain host paths or secrets in Node flags",
          },
          // Note: process.execPath and process.argv0 are string primitives, handled specially
          // in defense-in-depth-box.ts and worker-defense-in-depth.ts

          // Note: process.connected is a boolean primitive, handled specially
          // in defense-in-depth-box.ts and worker-defense-in-depth.ts

          // Working directory access/manipulation
          {
            prop: "cwd",
            target: process,
            violationType: "process_chdir",
            strategy: "throw",
            reason:
              "process.cwd could disclose real host working directory path",
          },
          {
            prop: "chdir",
            target: process,
            violationType: "process_chdir",
            strategy: "throw",
            reason:
              "process.chdir could confuse the interpreter's CWD tracking",
          },

          // Diagnostic report and host runtime introspection
          {
            prop: "report",
            target: process,
            violationType: "process_report",
            strategy: "throw",
            reason:
              "process.report could disclose full environment, host paths, and system info",
          },
          {
            prop: "config",
            target: process,
            violationType: "process_report",
            strategy: "throw",
            reason:
              "process.config could disclose host build paths and runtime configuration",
          },
          {
            prop: "getActiveResourcesInfo",
            target: process,
            violationType: "process_report",
            strategy: "throw",
            reason:
              "process.getActiveResourcesInfo could disclose active host handles and sockets",
          },

          // Environment file loading (Node 21.7+)
          {
            prop: "loadEnvFile",
            target: process,
            violationType: "process_env",
            strategy: "throw",
            reason:
              "process.loadEnvFile could load env files bypassing env proxy",
          },

          // Exception handler and runtime diagnostic manipulation
          {
            prop: "setUncaughtExceptionCaptureCallback",
            target: process,
            violationType: "process_exception_handler",
            strategy: "throw",
            reason:
              "setUncaughtExceptionCaptureCallback could intercept security errors",
          },
          {
            prop: "setSourceMapsEnabled",
            target: process,
            violationType: "process_exception_handler",
            strategy: "throw",
            reason:
              "process.setSourceMapsEnabled mutates global Node.js diagnostic state",
          },
          ...[
            "on",
            "once",
            "addListener",
            "prependListener",
            "prependOnceListener",
            "listeners",
            "rawListeners",
            "removeAllListeners",
            "removeListener",
            "off",
            "setMaxListeners",
          ].map(
            (prop): BlockedGlobal => ({
              prop,
              target: process,
              violationType: "process_exception_handler",
              strategy: "throw",
              reason:
                "process-global listener APIs can hijack, inspect, or strip host events",
            }),
          ),

          // IPC communication vectors (may be undefined in non-IPC contexts)
          {
            prop: "send",
            target: process,
            violationType: "process_send",
            strategy: "throw",
            reason:
              "process.send could communicate with parent process in IPC contexts",
          },
          {
            prop: "channel",
            target: process,
            violationType: "process_channel",
            strategy: "throw",
            reason:
              "process.channel could access IPC channel to parent process",
          },
        ] as BlockedGlobal[])
      : []),

    // Timing side-channel vectors
    {
      prop: "PerformanceObserver",
      target: globalThis,
      violationType: "performance_timing",
      strategy: "throw",
      reason:
        "PerformanceObserver provides high-resolution timing entries enabling side-channel attacks",
    },
    ...(typeof globalThis.URL === "function"
      ? [
          {
            prop: "createObjectURL",
            target: globalThis.URL,
            violationType: "network_global" as const,
            strategy: "throw" as const,
            reason:
              "URL.createObjectURL mints host blob: URLs and can leak host memory",
          },
          {
            prop: "revokeObjectURL",
            target: globalThis.URL,
            violationType: "network_global" as const,
            strategy: "throw" as const,
            reason: "URL.revokeObjectURL could disrupt host-owned blob: URLs",
          },
        ]
      : []),
    ...(typeof globalThis.AbortSignal === "function"
      ? [
          {
            prop: "timeout",
            target: globalThis.AbortSignal,
            violationType: "setTimeout" as const,
            strategy: "throw" as const,
            reason:
              "AbortSignal.timeout schedules host timers that can bypass setTimeout blocking and outlive sandbox deactivation",
          },
        ]
      : []),
    ...(typeof globalThis.console === "object" && globalThis.console !== null
      ? [
          {
            prop: "Console",
            target: globalThis.console,
            violationType: "process_report" as const,
            strategy: "throw" as const,
            reason:
              "console.Console can construct console writers targeting arbitrary host streams",
          },
          {
            prop: "profile",
            target: globalThis.console,
            violationType: "process_report" as const,
            strategy: "throw" as const,
            reason: "console.profile controls the host V8 CPU profiler",
          },
          {
            prop: "profileEnd",
            target: globalThis.console,
            violationType: "process_report" as const,
            strategy: "throw" as const,
            reason: "console.profileEnd controls the host V8 CPU profiler",
          },
        ]
      : []),
    ...(typeof Intl !== "undefined" &&
    typeof Intl.DateTimeFormat === "function" &&
    Intl.DateTimeFormat.prototype
      ? [
          {
            prop: "resolvedOptions",
            target: Intl.DateTimeFormat.prototype,
            violationType: "process_report" as const,
            strategy: "throw" as const,
            reason:
              "Intl.DateTimeFormat.prototype.resolvedOptions discloses the host machine IANA timezone and locale",
          },
        ]
      : []),
    ...((typeof __BROWSER__ === "undefined" || !__BROWSER__) &&
    typeof process !== "undefined" &&
    process !== null
      ? ([
          {
            prop: "cpuUsage",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason: "process.cpuUsage could enable timing side-channel attacks",
          },
          {
            prop: "threadCpuUsage",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason:
              "process.threadCpuUsage could enable timing side-channel attacks",
          },
          {
            prop: "memoryUsage",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason:
              "process.memoryUsage could enable timing side-channel attacks",
          },
          {
            prop: "resourceUsage",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason:
              "process.resourceUsage could enable timing and memory side-channel attacks",
          },
          {
            prop: "uptime",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason:
              "process.uptime exposes high-resolution host process timing",
          },
          {
            prop: "constrainedMemory",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason: "process.constrainedMemory exposes host memory limits",
          },
          {
            prop: "availableMemory",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason: "process.availableMemory exposes host memory pressure",
          },
          {
            prop: "hrtime",
            target: process,
            violationType: "process_timing",
            strategy: "throw",
            reason: "process.hrtime could enable timing side-channel attacks",
          },
        ] as BlockedGlobal[])
      : []),

    // We also don't block `require` because:
    // 1. It may not exist in all environments (ESM)
    // 2. import() is the modern escape vector and can't be blocked this way

    // Direct network exfiltration vectors (just-bash's secure fetch runs inside runTrustedAsync)
    {
      prop: "fetch",
      target: globalThis,
      violationType: "network_global",
      strategy: "throw",
      reason:
        "globalThis.fetch bypasses just-bash's network allow-list and SSRF guard",
    },
    {
      prop: "WebSocket",
      target: globalThis,
      violationType: "network_global",
      strategy: "throw",
      reason:
        "globalThis.WebSocket allows direct network connections bypassing NetworkConfig",
    },
    {
      prop: "EventSource",
      target: globalThis,
      violationType: "network_global",
      strategy: "throw",
      reason:
        "globalThis.EventSource allows direct network connections bypassing NetworkConfig",
    },

    // Cross-context / cross-thread IPC vectors
    {
      prop: "BroadcastChannel",
      target: globalThis,
      violationType: "ipc_global",
      strategy: "throw",
      reason:
        "BroadcastChannel enables cross-context/cross-worker IPC escaping the sandbox",
    },
    {
      prop: "MessageChannel",
      target: globalThis,
      violationType: "ipc_global",
      strategy: "throw",
      reason:
        "MessageChannel enables port-based IPC channels that can outlive sandbox context",
    },
    {
      prop: "MessagePort",
      target: globalThis,
      violationType: "ipc_global",
      strategy: "throw",
      reason:
        "MessagePort enables port-based IPC channels that can outlive sandbox context",
    },

    // Dynamic realm / code execution vector (when available)
    {
      prop: "ShadowRealm",
      target: globalThis,
      violationType: "shadow_realm",
      strategy: "throw",
      reason: "ShadowRealm allows evaluating arbitrary JavaScript code",
    },

    // Reference leak vectors
    {
      prop: "WeakRef",
      target: globalThis,
      violationType: "weak_ref",
      strategy: "throw",
      reason: "WeakRef could be used to leak references outside sandbox",
    },
    {
      prop: "FinalizationRegistry",
      target: globalThis,
      violationType: "finalization_registry",
      strategy: "throw",
      reason:
        "FinalizationRegistry could be used to leak references outside sandbox",
    },

    // Introspection/interception vectors (freeze instead of throw)
    // SECURITY RATIONALE: Reflect is frozen (not blocked) because:
    // 1. Defense infrastructure uses Reflect.apply/get/set/construct internally
    // 2. Frozen Reflect cannot be mutated but remains fully functional
    // 3. Reflect.construct(Function, ['code']) IS safe because globalThis.Function
    //    is replaced with a blocking proxy — Reflect.construct receives the proxy
    // 4. Security depends on NEVER leaking original Function/eval references.
    //    If an unpatched Function ref leaked, Reflect.construct would bypass defense.
    {
      prop: "Reflect",
      target: globalThis,
      violationType: "reflect",
      strategy: "freeze",
      reason: "Reflect provides introspection capabilities",
    },
    {
      prop: "Proxy",
      target: globalThis,
      violationType: "proxy",
      strategy: "throw",
      reason: "Proxy allows intercepting and modifying object behavior",
    },

    // WebAssembly allows arbitrary code execution
    {
      prop: "WebAssembly",
      target: globalThis,
      violationType: "webassembly",
      strategy: "throw",
      reason: "WebAssembly allows executing arbitrary compiled code",
    },

    // SharedArrayBuffer and Atomics can enable side-channel attacks
    {
      prop: "SharedArrayBuffer",
      target: globalThis,
      violationType: "shared_array_buffer",
      strategy: "throw",
      reason:
        "SharedArrayBuffer could enable side-channel communication or timing attacks",
    },
    {
      prop: "Atomics",
      target: globalThis,
      violationType: "atomics",
      strategy: "throw",
      reason:
        "Atomics could enable side-channel communication or timing attacks",
    },

    // Note: Error.prepareStackTrace is handled specially in defense-in-depth-box.ts
    // because we only want to block SETTING it, not reading (V8 reads it internally)

    // Timing side-channel: performance.now() provides sub-millisecond resolution
    // Note: Date.now() is intentionally NOT blocked — it's used for $SECONDS,
    // date command, and has only ~1ms resolution (vs process.hrtime at ns).
    {
      prop: "performance",
      target: globalThis,
      violationType: "performance_timing",
      strategy: "throw",
      reason:
        "performance.now() provides sub-millisecond timing for side-channel attacks",
    },

    // Block direct access to process.stdout and process.stderr to prevent
    // writing to the host's actual stdout/stderr, bypassing the interpreter's
    // output accumulation.
    ...((typeof __BROWSER__ === "undefined" || !__BROWSER__) &&
    typeof process !== "undefined" &&
    process !== null
      ? ([
          {
            prop: "stdout",
            target: process,
            violationType: "process_stdout",
            strategy: "throw",
            reason:
              "process.stdout could bypass interpreter output to write to host stdout",
          },
          {
            prop: "stderr",
            target: process,
            violationType: "process_stderr",
            strategy: "throw",
            reason:
              "process.stderr could bypass interpreter output to write to host stderr",
          },
        ] as BlockedGlobal[])
      : []),

    // Prototype pollution vectors
    {
      prop: "__defineGetter__",
      target: Object.prototype,
      violationType: "prototype_mutation",
      strategy: "throw",
      reason:
        "__defineGetter__ allows prototype pollution via getter injection",
    },
    {
      prop: "__defineSetter__",
      target: Object.prototype,
      violationType: "prototype_mutation",
      strategy: "throw",
      reason:
        "__defineSetter__ allows prototype pollution via setter injection",
    },
    {
      prop: "__lookupGetter__",
      target: Object.prototype,
      violationType: "prototype_mutation",
      strategy: "throw",
      reason:
        "__lookupGetter__ enables introspection for prototype pollution attacks",
    },
    {
      prop: "__lookupSetter__",
      target: Object.prototype,
      violationType: "prototype_mutation",
      strategy: "throw",
      reason:
        "__lookupSetter__ enables introspection for prototype pollution attacks",
    },

    // Freeze JSON and Math to prevent mutation of built-in utility objects
    {
      prop: "JSON",
      target: globalThis,
      violationType: "json_mutation",
      strategy: "freeze",
      reason: "Freeze JSON to prevent mutation of parsing/serialization",
    },
    {
      prop: "Math",
      target: globalThis,
      violationType: "math_mutation",
      strategy: "freeze",
      reason: "Freeze Math to prevent mutation of math utilities",
    },
  ];

  // Audit conclusion for Intl, TextDecoder, TextEncoder:
  // TextEncoder/TextDecoder are used by 40+ files in the interpreter for
  // binary string handling. Intl is used by printf %()T for date formatting.
  // Neither provides code execution escape vectors. ACCEPTED RISK - no blocking.

  // Add async/generator function constructors if they exist
  // These are accessed via: (async function(){}).constructor
  try {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    if (AsyncFunction && AsyncFunction !== Function) {
      globals.push({
        prop: "constructor",
        target: Object.getPrototypeOf(async () => {}),
        violationType: "async_function_constructor",
        strategy: "throw",
        reason:
          "AsyncFunction constructor allows arbitrary async code execution",
      });
    }
  } catch {
    // AsyncFunction not available in this environment
  }

  try {
    const GeneratorFunction = Object.getPrototypeOf(
      function* () {},
    ).constructor;
    if (GeneratorFunction && GeneratorFunction !== Function) {
      globals.push({
        prop: "constructor",
        target: Object.getPrototypeOf(function* () {}),
        violationType: "generator_function_constructor",
        strategy: "throw",
        reason:
          "GeneratorFunction constructor allows arbitrary generator code execution",
      });
    }
  } catch {
    // GeneratorFunction not available in this environment
  }

  try {
    const AsyncGeneratorFunction = Object.getPrototypeOf(
      async function* () {},
    ).constructor;
    if (
      AsyncGeneratorFunction &&
      AsyncGeneratorFunction !== Function &&
      AsyncGeneratorFunction !==
        Object.getPrototypeOf(async () => {}).constructor
    ) {
      globals.push({
        prop: "constructor",
        target: Object.getPrototypeOf(async function* () {}),
        violationType: "async_generator_function_constructor",
        strategy: "throw",
        reason:
          "AsyncGeneratorFunction constructor allows arbitrary async generator code execution",
      });
    }
  } catch {
    // AsyncGeneratorFunction not available in this environment
  }

  // Filter out globals that don't exist in the current environment
  const availableGlobals = globals.filter((g) => {
    try {
      return (g.target as Record<string, unknown>)[g.prop] !== undefined;
    } catch {
      return false;
    }
  });
  blockedGlobalViolationTypes ??= new Set(
    availableGlobals.map(({ violationType }) => violationType),
  );
  return availableGlobals;
}

// Note: We don't protect Object.prototype.constructor because:
// 1. It's too aggressive and breaks normal JavaScript (e.g., new Error())
// 2. Accessing .constructor.constructor just returns our blocked Function proxy
// The protection of globalThis.Function is sufficient for the constructor escape vector.
