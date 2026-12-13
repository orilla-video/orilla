import { writeFileSync } from "node:fs";
import type { Reporter } from "vitest/node";

type Summary = NonNullable<Reporter["onTestRunEnd"]>;
type Failure = Parameters<Summary>[1][number];

// Errors and test titles can contain credentials or signed playback URLs.
// Keep only source locations and a fixed vocabulary of error categories.
function describe(error: Failure) {
  const text = [
    error.type,
    error.name,
    error.code,
    error.message,
    error.stack,
  ].join(" ");
  const kinds = text.match(
    /\b(?:Unhandled Rejection|Uncaught Exception|AssertionError|TypeError|ReferenceError|AbortError|TimeoutError|ENOENT|EACCES|ECONNREFUSED|EADDRINUSE|ENOSPC|ETIMEDOUT|ECONNRESET|EPIPE|Test timed out|Hook timed out|Worker exited|out of memory|cancelled|terminated|aborted|socket hang up|fetch failed|connection closed|Connection terminated|pool after calling end)\b/gi,
  );
  const frames = error.stack?.match(
    /(?:tests|apps|packages|scripts)\/[\w./-]+\.tsx?:\d+:\d+/g,
  );
  return [...new Set(kinds ?? ["Error"]), ...(frames?.slice(0, 4) ?? [])].join(
    " ",
  );
}

export default class CiReporter implements Reporter {
  onTestRunEnd: Summary = (modules, unhandled, reason) => {
    const failures: string[] = [];
    let total = 0,
      passed = 0;
    for (const mod of modules) {
      const file = mod.relativeModuleId;
      const record = (error: Failure) =>
        failures.push(file + " " + describe(error));
      mod.errors().forEach(record);
      for (const suite of mod.children.allSuites())
        suite.errors().forEach(record);
      for (const test of mod.children.allTests()) {
        total++;
        const result = test.result();
        if (result.state === "passed") passed++;
        if (result.state === "failed") result.errors.forEach(record);
      }
    }
    for (const error of unhandled) {
      const mod = modules.find((m) => m.moduleId === error.VITEST_TEST_PATH);
      failures.push(
        "Unhandled in " +
          (mod?.relativeModuleId ?? "runner") +
          " " +
          describe(error),
      );
    }
    writeFileSync(
      ".local/ci-summary.txt",
      [
        `Vitest ${reason}, ${passed} passed of ${total} tests, ${unhandled.length} unhandled errors`,
        ...failures,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
  };
}
