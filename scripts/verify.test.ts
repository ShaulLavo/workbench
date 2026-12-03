import { expect, test } from "bun:test";
import { runVerify } from "./verify";

test("a failing install stage stops verify before the loopback stage starts", () => {
  const started: string[] = [];
  const code = runVerify({
    install: () => ({ status: 3, stdout: "/tmp/workbench-pack-fixtures-partial\n" }),
    loopback: (fixturesDir) => {
      started.push(fixturesDir);
      return 0;
    },
  });
  expect(code).toBe(3);
  expect(started).toEqual([]);
});

test("a passing install hands its fixtures directory to the loopback stage and returns its code", () => {
  const started: string[] = [];
  const code = runVerify({
    install: () => ({ status: 0, stdout: "/tmp/workbench-pack-fixtures-abc\n" }),
    loopback: (fixturesDir) => {
      started.push(fixturesDir);
      return 5;
    },
  });
  expect(code).toBe(5);
  expect(started).toEqual(["/tmp/workbench-pack-fixtures-abc"]);
});
