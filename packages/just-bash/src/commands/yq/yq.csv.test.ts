import { describe, expect, it, vi } from "vitest";
import { Bash } from "../../Bash.js";

describe("yq CSV headers", () => {
  it.each([
    ["name,name,name_1\nfirst,second,third\n", "name_2"],
    [
      '\r\n"name";"name";"name_1";"name_2"\r\nfirst;second;third;fourth\r\n',
      "name_3",
    ],
  ])(
    "reserves existing names before renaming duplicates in %j",
    async (csv, renamed) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const bash = new Bash({ files: { "/data.csv": csv } });
        const result = await bash.exec(
          `yq -p csv '.[0] | .name, .name_1, .${renamed}' /data.csv`,
        );
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe("first\nthird\nsecond\n");
        expect(result.stderr).toBe("");
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );
});
