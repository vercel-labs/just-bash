import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

describe("expr uses POSIX basic regular expressions", () => {
  it("returns the text captured by \\( \\) (autoconf idiom)", async () => {
    const result = await new Bash().exec(
      String.raw`expr "xCPPFLAGS=-I/z" : 'x\([^=]*\)='`,
    );
    expect(result).toMatchObject({ stdout: "CPPFLAGS\n", exitCode: 0 });
  });

  it("supports the match form with \\( \\)", async () => {
    const result = await new Bash().exec(
      String.raw`expr match "abc123" 'abc\([0-9]*\)'`,
    );
    expect(result).toMatchObject({ stdout: "123\n", exitCode: 0 });
  });

  it("treats bare ( ) + ? | { } as literals", async () => {
    const literal = await new Bash().exec(`expr 'a+b(c)' : 'a+b(c)'`);
    expect(literal).toMatchObject({ stdout: "6\n", exitCode: 0 });
    const noOperator = await new Bash().exec(`expr 'aab' : 'a+b'`);
    expect(noOperator).toMatchObject({ stdout: "0\n", exitCode: 1 });
  });

  it("supports \\+ and \\| as operators", async () => {
    const plus = await new Bash().exec(String.raw`expr 'aaab' : 'a\+b'`);
    expect(plus).toMatchObject({ stdout: "4\n", exitCode: 0 });
    const alt = await new Bash().exec(String.raw`expr 'cat' : 'dog\|cat'`);
    expect(alt).toMatchObject({ stdout: "3\n", exitCode: 0 });
  });

  it("keeps ^ an anchor after \\| and \\(", async () => {
    const alt = await new Bash().exec(String.raw`expr 'cat' : 'dog\|^cat'`);
    expect(alt).toMatchObject({ stdout: "3\n", exitCode: 0 });
    const group = await new Bash().exec(
      String.raw`expr 'cat' : 'dog\|\(^cat\)'`,
    );
    expect(group).toMatchObject({ stdout: "cat\n", exitCode: 0 });
    const literal = await new Bash().exec(String.raw`expr 'a^b' : 'a^b'`);
    expect(literal).toMatchObject({ stdout: "3\n", exitCode: 0 });
  });

  it("still returns the match length without a group", async () => {
    const result = await new Bash().exec(`expr 'hello' : 'hel*'`);
    expect(result).toMatchObject({ stdout: "4\n", exitCode: 0 });
  });

  it("treats bare braces as literals and \\{ \\} as an interval", async () => {
    const literal = await new Bash().exec(`expr 'a{1,2}' : 'a{1,2}'`);
    expect(literal).toMatchObject({ stdout: "6\n", exitCode: 0 });
    const noOperator = await new Bash().exec(`expr 'aa' : 'a{2}'`);
    expect(noOperator).toMatchObject({ stdout: "0\n", exitCode: 1 });
    const interval = await new Bash().exec(String.raw`expr 'aa' : 'a\{2\}'`);
    expect(interval).toMatchObject({ stdout: "2\n", exitCode: 0 });
    const sed = await new Bash().exec(`echo 'a{,2}' | sed 's/a{,2}/X/'`);
    expect(sed).toMatchObject({ stdout: "X\n", exitCode: 0 });
    const address = `printf 'aa\na{2}\n' | sed`;
    const bre = await new Bash().exec(`${address} -n '/^a{2}$/p'`);
    expect(bre).toMatchObject({ stdout: "a{2}\n", exitCode: 0 });
    const ere = await new Bash().exec(`${address} -n -E '/^a{2}$/p'`);
    expect(ere).toMatchObject({ stdout: "aa\n", exitCode: 0 });
  });

  it("keeps $ an anchor before \\|", async () => {
    const alt = await new Bash().exec(String.raw`expr 'cat' : 'cat$\|dog'`);
    expect(alt).toMatchObject({ stdout: "3\n", exitCode: 0 });
    const longer = await new Bash().exec(String.raw`expr 'cats' : 'cat$\|dog'`);
    expect(longer).toMatchObject({ stdout: "0\n", exitCode: 1 });
  });

  it("returns an empty string when a group does not take part", async () => {
    for (const command of [
      String.raw`expr x : '\(y\)'`,
      String.raw`expr abc : 'a\(z\)\?bc'`,
      String.raw`expr ab : '\(x\)\|ab'`,
      String.raw`expr match x '\(y\)'`,
    ]) {
      const result = await new Bash().exec(command);
      expect(result).toMatchObject({ stdout: "\n", exitCode: 1 });
    }
  });
});
