import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("jq assignment through parenthesized paths", () => {
  const input = '{"rows":[{"id":"a","s":"x"},{"id":"b","s":"x"}]}';

  it("assigns through a parenthesized pipe of static paths", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows | .[0]).s = "y"'`,
    );
    expect(result.stdout).toBe(
      '{"rows":[{"id":"a","s":"y"},{"id":"b","s":"x"}]}\n',
    );
    expect(result.exitCode).toBe(0);
  });

  it("assigns through a parenthesized pipe of field paths", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '{"a":{"b":0}}' | jq -c '(.a | .b) = 1'`,
    );
    expect(result.stdout).toBe('{"a":{"b":1}}\n');
    expect(result.exitCode).toBe(0);
  });

  it("updates each element through a parenthesized pipe", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | .s) = "y"'`,
    );
    expect(result.stdout).toBe(
      '{"rows":[{"id":"a","s":"y"},{"id":"b","s":"y"}]}\n',
    );
    expect(result.exitCode).toBe(0);
  });

  it("fails instead of writing to the root for select() assignment (#783)", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | select(.id=="a")).s = "y"'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function select is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });

  it("fails instead of writing to the root for select() update-assign (#783)", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | select(.id=="a")) |= (.s = "y")'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function select is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });

  it("fails instead of writing null to the root for select() |= (#783)", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c '(.rows[] | select(.id=="a")).s |= ascii_upcase'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function select is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });

  it("fails for getpath() in update position", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '${input}' | jq -c 'getpath(["rows",0,"s"]) |= ascii_upcase'`,
    );
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "jq: parse error: Invalid path expression in assignment: function getpath is not supported\n",
    );
    expect(result.exitCode).toBe(5);
  });

  it("reports the error to try/catch instead of replacing the input", async () => {
    const env = new Bash();
    const result = await env.exec(
      `echo '[{"a":1},{"a":2}]' | jq -c 'try ((map(select(.a == 1))[].b) = 10) catch .'`,
    );
    expect(result.stdout).toBe(
      '"Invalid path expression in assignment: function map is not supported"\n',
    );
    expect(result.exitCode).toBe(0);
  });

  it("leaves plain nested assignment working", async () => {
    const env = new Bash();
    const result = await env.exec(`echo '${input}' | jq -c '.rows[0].s = "y"'`);
    expect(result.stdout).toBe(
      '{"rows":[{"id":"a","s":"y"},{"id":"b","s":"x"}]}\n',
    );
    expect(result.exitCode).toBe(0);
  });
});
