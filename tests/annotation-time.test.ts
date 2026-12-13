import { it, expect } from "vitest";
import {
  annotationLocalInput,
  annotationLocalSeconds,
} from "../apps/web/src/features/analytics/annotation-time.js";

it("preserves an unchanged second occurrence of a repeated DST hour when editing only the note", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    expect(annotationLocalInput(Date.parse("2026-11-01T06:30:00.123Z"))).toBe(
      "2026-11-01T01:30:00.123",
    );
    expect(
      annotationLocalSeconds(
        "2026-11-01T01:30:00.123",
        "2026-11-01T06:30:00.123Z",
      ),
    ).toBe(1793514600.123);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
it("rejects a nonexistent local DST time instead of shifting it to another instant", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    expect(() => annotationLocalSeconds("2026-03-08T02:30")).toThrow();
    expect(annotationLocalSeconds("2026-03-08T03:30")).toBe(1772955000);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
it("converts local milliseconds to Unix seconds and preserves a zero-seconds input", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/Santo_Domingo";
  try {
    expect(annotationLocalSeconds("2026-10-15T01:02:03.123")).toBe(
      1792040523.123,
    );
    expect(annotationLocalSeconds("2026-10-15T01:02")).toBe(1792040520);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
