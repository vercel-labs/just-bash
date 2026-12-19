/**
 * `createExecutor` — main entry point.
 *
 * Builds an `ExecutorHandle` containing:
 *   - `commands`: bash namespace commands derived from inline tools and/or
 *     SDK-discovered tools, ready to pass to `new Bash({ customCommands })`
 *   - `invokeTool`: a `(path, argsJson, abortSignal) => Promise<string>` callback to wire
 *     into `new Bash({ javascript: { invokeTool } })`
 *   - `sdk?`: the SDK handle when `setup` was provided, exposed for advanced
 *     use (e.g. listing sources)
 */
import { initExecutorSDK } from "./executor-init.js";
import { parseToolArgs } from "./parse-tool-args.js";
import { buildNamespaceCommands } from "./tool-command.js";
const neverAbortSignal = new AbortController().signal;
function readString(value) {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
/**
 * Build an `ExecutorHandle` from a config of inline tools and/or an SDK setup.
 *
 * - **Inline tools** (`tools`): registered locally; calls go through
 *   `tool.execute(args)` directly.
 * - **SDK setup** (`setup`): boots `@executor-js/sdk` with the GraphQL,
 *   OpenAPI, MCP, and discovery plugins; calls go through
 *   `sdk.tools.invoke()` with approval/elicitation gates applied.
 *
 * Both can be present in one call. Inline tools take precedence over
 * SDK-discovered tools with the same path.
 */
export async function createExecutor(config = {}) {
    const inlineTools = Object.assign(Object.create(null), config.tools ?? {});
    const exposeAsCommands = config.exposeToolsAsCommands !== false;
    const allEntries = [];
    for (const path of Object.keys(inlineTools)) {
        allEntries.push({
            path,
            description: inlineTools[path].description,
        });
    }
    const inlineInvokeTool = async (path, argsJson, abortSignal) => {
        abortSignal.throwIfAborted();
        const tool = inlineTools[path];
        if (!tool)
            throw new Error(`Unknown tool: ${path}`);
        const args = parseToolArgs(argsJson);
        const result = await tool.execute(args, { abortSignal });
        abortSignal.throwIfAborted();
        const serialized = result !== undefined ? JSON.stringify(result) : undefined;
        return serialized ?? "";
    };
    // No SDK setup → inline-only path. Done.
    if (!config.setup) {
        return {
            commands: exposeAsCommands
                ? buildNamespaceCommands(allEntries, inlineInvokeTool)
                : [],
            invokeTool: (path, argsJson, abortSignal = neverAbortSignal) => inlineInvokeTool(path, argsJson, abortSignal),
        };
    }
    // SDK path: boot SDK, run user setup, list discovered tools, build a merged
    // invokeTool that prefers inline tools and falls through to the SDK pipeline.
    const { invokeTool: invokeSDKTool, sdk, rawExecutor, } = await initExecutorSDK(config.setup, config.plugins, config.onElicitation);
    const discoveredTools = (await sdk.tools.list());
    for (const tool of discoveredTools) {
        if (Object.hasOwn(inlineTools, tool.id))
            continue; // inline wins
        allEntries.push({ path: tool.id, description: tool.description });
    }
    const approval = config.onToolApproval;
    const sdkInvokeTool = async (path, argsJson, abortSignal) => {
        abortSignal.throwIfAborted();
        const args = parseToolArgs(argsJson);
        if (approval && approval !== "allow-all") {
            if (approval === "deny-all") {
                throw new Error(`Tool invocation denied: ${path}`);
            }
            const allTools = (await rawExecutor.tools.list());
            const toolMeta = allTools.find((t) => t.id === path);
            const sourceId = readString(toolMeta?.sourceId) ??
                readString(toolMeta?.source_id) ??
                "unknown";
            const allSources = (await rawExecutor.sources.list());
            const sourceMeta = allSources.find((source) => source.id === sourceId);
            const approvalLabel = readString(toolMeta?.annotations?.approvalDescription) ?? null;
            const decision = await approval({
                toolPath: path,
                sourceId,
                sourceName: readString(sourceMeta?.name) ?? sourceId,
                operationKind: "unknown",
                args,
                reason: approvalLabel ?? `Tool ${path} invoked`,
                approvalLabel,
            });
            abortSignal.throwIfAborted();
            if (!decision.approved) {
                throw new Error(`Tool invocation denied: ${path}${decision.reason ? ` (${decision.reason})` : ""}`);
            }
        }
        const result = await invokeSDKTool(path, args, abortSignal);
        abortSignal.throwIfAborted();
        const serialized = result !== undefined ? JSON.stringify(result) : undefined;
        return serialized ?? "";
    };
    const invokeTool = async (path, argsJson, abortSignal = neverAbortSignal) => {
        if (Object.hasOwn(inlineTools, path)) {
            return inlineInvokeTool(path, argsJson, abortSignal);
        }
        return sdkInvokeTool(path, argsJson, abortSignal);
    };
    return {
        commands: exposeAsCommands
            ? buildNamespaceCommands(allEntries, invokeTool)
            : [],
        invokeTool,
        sdk,
    };
}
