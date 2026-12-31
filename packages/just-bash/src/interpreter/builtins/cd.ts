/**
 * cd - Change directory builtin
 */

import { rethrowFatalExecutionError } from "../../fatal-execution-error.js";
import type { ExecResult } from "../../types.js";
import { isReadonly } from "../helpers/readonly.js";
import { failure, success } from "../helpers/result.js";
import type { InterpreterContext } from "../types.js";

export async function handleCd(
  ctx: InterpreterContext,
  args: string[],
): Promise<ExecResult> {
  let target: string;
  let printPath = false;
  let physical = false;

  // Parse options
  let i = 0;
  while (i < args.length) {
    if (args[i] === "--") {
      // End of options
      i++;
      break;
    } else if (args[i] === "-L") {
      physical = false;
      i++;
    } else if (args[i] === "-P") {
      physical = true;
      i++;
    } else if (args[i].startsWith("-") && args[i] !== "-") {
      // Unknown option - ignore for now
      i++;
    } else {
      break;
    }
  }

  // Get the target directory
  const remainingArgs = args.slice(i);
  let fromOldPwd = false;
  if (remainingArgs.length === 0) {
    target = ctx.state.env.get("HOME") || "/";
  } else if (remainingArgs[0] === "~") {
    target = ctx.state.env.get("HOME") || "/";
  } else if (remainingArgs[0] === "-") {
    const oldPwd = ctx.state.env.get("OLDPWD");
    if (oldPwd === undefined) {
      return failure("bash: cd: OLDPWD not set\n");
    }
    target = oldPwd;
    printPath = true; // cd - prints the new directory
    fromOldPwd = true;
  } else {
    target = remainingArgs[0];
  }

  // CDPATH support: if target doesn't start with / or ., search CDPATH directories
  // CDPATH is only used for relative paths that don't start with .
  if (
    (target !== "" || fromOldPwd) &&
    !target.startsWith("/") &&
    !target.startsWith("./") &&
    !target.startsWith("../") &&
    target !== "." &&
    target !== ".."
  ) {
    const cdpath = ctx.state.env.get("CDPATH");
    if (cdpath) {
      const cdpathDirs = cdpath.split(":");
      for (const dir of cdpathDirs) {
        const candidate =
          dir === ""
            ? target === ""
              ? ctx.state.cwd
              : `${ctx.state.cwd}/${target}`
            : dir.startsWith("/")
              ? `${dir}/${target}`
              : `${ctx.state.cwd}/${dir}/${target}`;
        try {
          const stat = await ctx.fs.stat(candidate);
          if (stat.isDirectory) {
            if (dir === "") {
              // Empty CDPATH entry represents current directory and does not print
              if (target === "") {
                printPath = false;
              }
            } else {
              // Found in CDPATH - use this path and print it
              target = candidate;
              printPath = true;
            }
            break;
          }
        } catch (error) {
          rethrowFatalExecutionError(error);
          // Directory doesn't exist in this CDPATH entry, continue
        }
      }
    }
  }

  // Check path components before normalization to catch cases like "nonexistent/.."
  // where the intermediate directory doesn't exist
  const pathToCheck = target.startsWith("/")
    ? target
    : `${ctx.state.cwd}/${target}`;
  const parts = pathToCheck.split("/").filter((p) => p && p !== ".");
  let currentPath = "";
  for (const part of parts) {
    if (part === "..") {
      // Go up one level
      currentPath = currentPath.split("/").slice(0, -1).join("/") || "/";
    } else {
      currentPath = currentPath ? `${currentPath}/${part}` : `/${part}`;
      try {
        const stat = await ctx.fs.stat(currentPath);
        if (!stat.isDirectory) {
          return failure(`bash: cd: ${target}: Not a directory\n`);
        }
      } catch (error) {
        rethrowFatalExecutionError(error);
        return failure(`bash: cd: ${target}: No such file or directory\n`);
      }
    }
  }

  let newDir = currentPath || "/";

  // If -P is specified, resolve symlinks to get the physical path
  if (physical) {
    try {
      newDir = await ctx.fs.realpath(newDir);
    } catch (error) {
      rethrowFatalExecutionError(error);
      // If realpath fails, use the logical path (matches bash behavior)
    }
  }

  ctx.state.previousDir = ctx.state.cwd;
  ctx.state.cwd = newDir;
  if (!isReadonly(ctx, "PWD")) {
    ctx.state.env.set("PWD", ctx.state.cwd);
  }
  if (!isReadonly(ctx, "OLDPWD")) {
    ctx.state.env.set("OLDPWD", ctx.state.previousDir);
  }

  // cd - prints the new directory
  // An empty OLDPWD keeps cwd unchanged and cd - prints an empty line.
  return success(printPath ? `${target === "" ? "" : newDir}\n` : "");
}
