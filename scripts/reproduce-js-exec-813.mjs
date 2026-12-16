// Historical comparison only. Run from the repo root on Linux x64 or arm64
// with Node 24, pnpm and no /usr/bin/bwrap.
// Read this file via stdin so each checkout resolves its own public export.
//
// set -e
// fixture="$PWD/scripts/reproduce-js-exec-813.mjs"
// for rev in 787e9684^ 787e9684; do
//   dir=$(mktemp -d)
//   git worktree add --detach "$dir" "$rev"
//   (cd "$dir" && pnpm --filter just-bash install --frozen-lockfile &&
//     pnpm --filter just-bash build && cd packages/just-bash &&
//     node --input-type=module < "$fixture")
//   git worktree remove "$dir"
// done

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { errorMonitor } from "node:events";
import { statSync } from "node:fs";
import { Bash } from "just-bash";

const revision = execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
assert.match(revision, /^(90521ae0|787e9684)/);
assert.equal(process.platform, "linux");
assert.throws(() => statSync("/usr/bin/bwrap"), { code: "ENOENT" });

async function run(shell, command) {
  const { exitCode, stdout, stderr } = await shell.exec(command);
  const result = { exitCode, stdout, stderr };
  console.log(revision, command, result);
  return result;
}

const success = { exitCode: 0, stdout: "3\n", stderr: "" };
assert.deepEqual(await run(new Bash(), "echo 3"), success);

// Bash redacts paths in stderr. Observe the actual failed spawn as well.
const failures = [];
subscribe("child_process", ({ process }) => {
  process.once(errorMonitor, ({ syscall, code }) => {
    failures.push({ syscall, code });
  });
});
const result = await run(
  new Bash({ javascript: true }),
  'js-exec -c "console.log(1 + 2)"',
);
if (revision.startsWith("90521ae0")) {
  assert.deepEqual(result, success);
} else {
  assert.deepEqual(failures, [
    { syscall: "spawn /usr/bin/bwrap", code: "ENOENT" },
  ]);
  assert.deepEqual(result, {
    exitCode: 1,
    stdout: "",
    stderr:
      "js-exec: Standalone runner failed before its first message. Check <path>, user namespaces and the installed Linux binary. (spawn <path> ENOENT)\n",
  });
}
