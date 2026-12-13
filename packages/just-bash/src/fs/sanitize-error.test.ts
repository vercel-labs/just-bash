import { describe, expect, it } from "vitest";
import {
  sanitizeErrorMessage,
  sanitizeHostErrorMessage,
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
});
