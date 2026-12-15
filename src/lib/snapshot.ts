/**
 * Undo snapshot collector: pre-run contents of changed notes, size-capped.
 *
 * Pure functions only - no Obsidian or DOM imports. Split out of
 * auto-linker.ts (untangle U-11/U-12): the collector owns its state,
 * its byte accounting, and the truncation summary wording, so the
 * plugin entry holds ONE snapshot object instead of parallel fields.
 */

/** Collects pre-run contents of changed notes so a run can be undone. */
export interface SnapshotCollector {
  readonly contents: Map<string, string>;
  bytes: number;
  truncated: boolean;
}

/** Hard cap on undo-snapshot memory (roughly 32 MiB of note text). */
export const SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;

/** Creates an empty undo-snapshot collector. */
export function createSnapshotCollector(): SnapshotCollector {
  return { contents: new Map<string, string>(), bytes: 0, truncated: false };
}

/**
 * Stores one pre-run content in the collector, honoring the size cap.
 * Re-capturing a path REPLACES its previous content (gate decision
 * T-17): the byte total always equals the sum over current contents,
 * computed atomically — if the replacement would exceed the cap the
 * collector latches truncated and keeps the previous entry untouched.
 */
export function captureSnapshotContent(
  collector: SnapshotCollector,
  path: string,
  content: string
): void {
  if (collector.truncated) {
    return;
  }
  const previous = collector.contents.get(path);
  const previousBytes = previous === undefined ? 0 : previous.length * 2;
  const nextBytes = collector.bytes - previousBytes + content.length * 2;
  if (nextBytes > SNAPSHOT_MAX_BYTES) {
    collector.truncated = true;
    return;
  }
  collector.contents.set(path, content);
  collector.bytes = nextBytes;
}

/** Removes a captured entry (e.g. its write failed after capture). */
export function discardSnapshotContent(
  collector: SnapshotCollector,
  path: string
): void {
  const removed = collector.contents.get(path);
  if (removed !== undefined) {
    collector.bytes -= removed.length * 2;
    collector.contents.delete(path);
  }
}

/**
 * Run-summary fragment for an incomplete snapshot (U-12): empty when
 * the snapshot is complete. The scope label preserves the per-flow
 * wording (`note` for the active-note run, `run` for the vault run) —
 * visible copy stays byte-identical to before the split.
 */
export function snapshotTruncationNote(
  collector: SnapshotCollector,
  scope: 'note' | 'run'
): string {
  if (!collector.truncated) {
    return '';
  }
  return scope === 'note'
    ? ' (Undo snapshot incomplete: note exceeded the size cap.)'
    : ' (Undo snapshot incomplete: run exceeded the size cap.)';
}
