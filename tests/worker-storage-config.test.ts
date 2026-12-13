import { afterEach, beforeEach, expect, it } from "vitest";
import {
  config,
  requireConfig,
} from "../packages/core/infrastructure/config.js";

const original = { ...config };
beforeEach(() =>
  Object.assign(config, {
    workerMinimumTemporaryBytes: 0,
    workerMinimumTemporaryInodes: 0,
  }),
);
afterEach(() => Object.assign(config, original));

for (const [field, name] of [
  ["workerMinimumTemporaryBytes", "WORKER_MIN_TEMPORARY_BYTES"],
  ["workerMinimumTemporaryInodes", "WORKER_MIN_TEMPORARY_INODES"],
] as const) {
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    `rejects invalid ${name} at startup: %s`,
    (value) => {
      Object.assign(config, { [field]: value });
      expect(() => requireConfig()).toThrow(`Invalid ${name}.`);
    },
  );
}
