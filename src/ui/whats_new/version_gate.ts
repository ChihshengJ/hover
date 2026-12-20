/**
 * Which What's New releases a user has not seen yet. Pure, so it can be tested
 * without storage or the DOM.
 */

import type { WhatsNewRelease } from "./releases.js";

/** Compare dotted numeric versions ("0.10.6" vs "0.9.12"). Missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Releases up to and including `current`, newest first. */
export function releasedUpTo(
  releases: WhatsNewRelease[],
  current: string,
): WhatsNewRelease[] {
  return releases
    .filter((r) => r.items.length > 0 && compareVersions(r.version, current) <= 0)
    .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The releases to show on this launch, newest first.
 *
 * `lastSeen` is the version the dialog was last checked at. When it is null the
 * user predates the dialog itself, so how far back they were is unknown: show
 * only the newest release, the one they most likely just updated to.
 */
export function unseenReleases(
  releases: WhatsNewRelease[],
  lastSeen: string | null,
  current: string,
): WhatsNewRelease[] {
  const shipped = releasedUpTo(releases, current);
  if (lastSeen === null) return shipped.slice(0, 1);
  return shipped.filter((r) => compareVersions(r.version, lastSeen) > 0);
}
