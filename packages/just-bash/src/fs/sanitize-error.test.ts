import { describe, expect, it } from "vitest";
import {
  sanitizeErrorMessage,
  sanitizeHostErrorMessage,
  sanitizeLeakedHostDetails,
} from "./sanitize-error.js";

describe("sanitizeErrorMessage", () => {
  it("scrubs additional host paths and file URLs that previously leaked", () => {
    const input =
      "ENOENT: open '/Users/alice/project.js' then '/workspace/secret/app.js' then '/root/.ssh/id_rsa' via file:///srv/app/main.js\n    at open (node:fs:1:1)";

    expect(sanitizeHostErrorMessage(input)).toBe(
      "ENOENT: open '<path>' then '<path>' then '<path>' via <path>",
    );
  });

  it("scrubs case-insensitive file URLs, Windows drive/UNC paths, and CRLF stack traces", () => {
    const input =
      "Failed FILE:///Users/alice/a.js and file:///C:/Users/bob/b.js and c:\\Users\\bob\\c.txt and D:/secret/d.txt and \\\\fileserver\\share\\secret.txt\r\n    at Object.run (node:internal/modules/cjs/loader:1:1)";
    const sanitized = sanitizeErrorMessage(input);
    expect(sanitized).toBe(
      "Failed <path> and <path> and <path> and <path> and <path>",
    );
    expect(sanitizeHostErrorMessage(input)).toBe(sanitized);
  });

  it("sanitizeLeakedHostDetails preserves virtual bash paths while scrubbing unambiguous host leaks", () => {
    const normalVirtual =
      "cat: /tmp/foo: No such file or directory\nls: /home/user/bar: No such file or directory\ngrep: /etc/missing: No such file or directory\n";
    expect(sanitizeLeakedHostDetails(normalVirtual)).toBe(normalVirtual);

    const leaked =
      "cmd: failed reading /Users/alice/secret.txt and /home/runner/work/secret and /workspace/app/k.env and file:///private/var/folders/x/y and C:\\Users\\bob\\key.pem\r\n    at Object.run (node:internal/modules/cjs/loader:10:5)";
    expect(sanitizeLeakedHostDetails(leaked)).toBe(
      "cmd: failed reading <path> and <path> and <path> and <path> and <path>",
    );
  });
});
