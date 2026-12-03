import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";

const testFiles = readdirSync(new URL("../tests/", import.meta.url))
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => `tests/${name}`);
const processUnderTest = spawn(
  process.execPath,
  ["--import", "tsx", "--test", ...testFiles],
  { stdio: "inherit", env: { ...process.env, RUN_SQL_TESTS: "1" } },
);
processUnderTest.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
