/**
 * Playback failover bookkeeping (pure, so it is easy to test).
 *
 * LavalinkMusic.resolve() already falls back to another node when a SEARCH fails. A song can
 * also fail AFTER it was found: the node that has to stream it cannot
 * ("All YouTube clients failed to resolve a stream, remote cipher /resolve_url returned status
 * 500" — a node-side problem, the song itself is fine). This remembers which nodes already
 * failed the song that is playing, so it is retried on every other connected node at most
 * once and can never bounce between nodes forever.
 */

/** A song that broke less than this far in is restarted from 0 instead of "where it broke". */
const RESUME_MIN_MS = 3_000;

/** A node whose socket dropped within this window counts as flaky and is tried last. */
export const FLAKY_WINDOW_MS = 5 * 60_000;

export class FailoverTracker {
  private tried = new Map<string, Set<string>>();

  /** `node` failed the current song of `guildId` (or is about to be tried): never offer it again for this song. */
  markTried(guildId: string, node: string): void {
    let set = this.tried.get(guildId);
    if (!set) this.tried.set(guildId, (set = new Set()));
    set.add(node);
  }

  /** First of `candidates` (already in the order they should be tried) that has not been tried yet, or null. */
  next(guildId: string, candidates: readonly string[]): string | null {
    const set = this.tried.get(guildId);
    return candidates.find((n) => !set?.has(n)) ?? null;
  }

  /** How many nodes have been tried for the current song. */
  count(guildId: string): number {
    return this.tried.get(guildId)?.size ?? 0;
  }

  /** A new song started (or the guild left voice): forget everything. */
  reset(guildId: string): void {
    this.tried.delete(guildId);
  }
}

/** Where to restart a song whose stream broke: near where it died, or 0 when it never really began. */
export function failoverStartMs(positionMs: unknown): number {
  const n = typeof positionMs === "number" ? positionMs : Number(positionMs);
  return Number.isFinite(n) && n >= RESUME_MIN_MS ? Math.floor(n) : 0;
}

/**
 * `names` (priority order) → steadiest first. Nodes whose socket did not drop in the last
 * `windowMs` keep their order and go first; flaky ones follow (also in priority order).
 * `lastClose` = epoch ms of each node's last socket close.
 */
export function steadiestFirst(
  names: readonly string[],
  lastClose: ReadonlyMap<string, number>,
  now: number,
  windowMs = FLAKY_WINDOW_MS,
): string[] {
  const steady = (n: string) => now - (lastClose.get(n) ?? -Infinity) > windowMs;
  return [...names.filter(steady), ...names.filter((n) => !steady(n))];
}
