/**
 * What's New gating (src/ui/whats_new/version_gate.ts): which releases a user
 * sees after an update.
 */

import { describe, test, expect } from "bun:test";

import type { WhatsNewRelease } from "../src/ui/whats_new/releases.js";
import {
  compareVersions,
  releasedUpTo,
  unseenReleases,
} from "../src/ui/whats_new/version_gate.js";

const item = { title: "t", body: "b" };
const releases: WhatsNewRelease[] = [
  { version: "0.12.0", items: [item] }, // not shipped yet in most cases below
  { version: "0.10.6", items: [item] },
  { version: "0.11.0", items: [item] }, // deliberately out of order
  { version: "0.10.9", items: [] }, // empty entries never show
  { version: "0.9.2", items: [item] },
];
const versions = (rs: WhatsNewRelease[]) => rs.map((r) => r.version);

describe("compareVersions", () => {
  test("compares numerically, not as strings", () => {
    expect(compareVersions("0.10.0", "0.9.12")).toBeGreaterThan(0);
    expect(compareVersions("0.9.12", "0.10.0")).toBeLessThan(0);
  });

  test("missing parts count as zero", () => {
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.1", "1.0")).toBeGreaterThan(0);
  });
});

describe("releasedUpTo", () => {
  test("drops unshipped and empty releases, newest first", () => {
    expect(versions(releasedUpTo(releases, "0.11.0"))).toEqual([
      "0.11.0",
      "0.10.6",
      "0.9.2",
    ]);
  });
});

describe("unseenReleases", () => {
  test("shows every release since the last one seen", () => {
    expect(versions(unseenReleases(releases, "0.10.5", "0.11.0"))).toEqual([
      "0.11.0",
      "0.10.6",
    ]);
  });

  test("shows nothing again once the running version is seen", () => {
    expect(unseenReleases(releases, "0.11.0", "0.11.0")).toEqual([]);
  });

  test("a patch with no entry still surfaces the entry it skipped over", () => {
    expect(versions(unseenReleases(releases, "0.10.5", "0.10.9"))).toEqual([
      "0.10.6",
    ]);
  });

  test("a user who predates the dialog sees only the newest release", () => {
    expect(versions(unseenReleases(releases, null, "0.11.0"))).toEqual([
      "0.11.0",
    ]);
  });
});
