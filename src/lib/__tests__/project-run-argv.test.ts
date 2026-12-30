import { describe, expect, it } from "bun:test";
import { preprocessProjectRunArgv } from "../project-run-argv";
import { eachCase } from "./named-cases";

describe("preprocessProjectRunArgv", () => {
  it("passes through argv for unrelated commands", () => {
    const argv = ["projects", "--foo", "bar"];
    expect(preprocessProjectRunArgv(argv)).toEqual({ argv });
  });

  it("every project-run command takes the command as positionals or after ---", () => {
    const cases: Record<string, [string[], string[]]> = {
      "one positional is the command": [["pwd"], ["--cmd=pwd"]],
      "target, then the command": [["/tmp", "echo", "hi"], ["/tmp", "--cmd=echo hi"]],
      "a target repeated after --project is dropped": [["--project", "/tmp", "/tmp", "echo", "hi"], ["--project", "/tmp", "--cmd=echo hi"]],
      "--- after --project": [["--project", "/tmp", "---", "echo", "hello", "world"], ["--project", "/tmp", "--cmd=echo hello world"]],
      "--- alone, flags kept": [["---", "ls", "-la"], ["--cmd=ls -la"]],
      "--- with no tail: no command": [["--project", "/tmp", "---"], ["--project", "/tmp"]],
    };
    for (const name of ["project-run", "project-exec", "run-project", "project-run-stream"]) {
      eachCase(cases, ([given, argv]) => {
        expect(preprocessProjectRunArgv([name, ...given])).toEqual({ argv: [name, ...argv] });
      });
    }
  });
});
