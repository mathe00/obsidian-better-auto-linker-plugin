/** Unit tests for the undo snapshot collector (moved from auto-linker.test in U-11). */

import { describe, expect, it } from 'vitest';
import {
  SNAPSHOT_MAX_BYTES,
  captureSnapshotContent,
  createSnapshotCollector,
  discardSnapshotContent,
  snapshotTruncationNote,
} from './snapshot';

describe('snapshot collector', () => {
  it('captures and discards snapshots by path', () => {
    const collector = createSnapshotCollector();
    captureSnapshotContent(collector, 'A.md', 'hello');
    expect(collector.contents.get('A.md')).toBe('hello');
    discardSnapshotContent(collector, 'A.md');
    expect(collector.contents.has('A.md')).toBe(false);
    expect(collector.bytes).toBe(0);
  });

  it('marks the snapshot truncated when the byte cap would be exceeded', () => {
    // Poke the public byte counter near the cap instead of allocating a
    // ~17M-char string: 'ab' accounts 4 bytes, only 2 remain.
    const collector = createSnapshotCollector();
    collector.bytes = SNAPSHOT_MAX_BYTES - 2;
    captureSnapshotContent(collector, 'A.md', 'ab');
    expect(collector.truncated).toBe(true);
    expect(collector.contents.size).toBe(0);
  });

  it('ignores captures after truncation and discards of unknown paths', () => {
    const collector = createSnapshotCollector();
    collector.bytes = SNAPSHOT_MAX_BYTES - 2;
    captureSnapshotContent(collector, 'A.md', 'ab');
    expect(collector.truncated).toBe(true);
    captureSnapshotContent(collector, 'B.md', 'hi');
    expect(collector.contents.has('B.md')).toBe(false);
    discardSnapshotContent(collector, 'missing.md');
    expect(collector.contents.size).toBe(0);
    const nonempty = createSnapshotCollector();
    captureSnapshotContent(nonempty, 'A.md', 'hello');
    discardSnapshotContent(nonempty, 'missing.md');
    expect(nonempty.contents.size).toBe(1);
    expect(nonempty.bytes).toBe(10);
  });

  it('re-capturing a path replaces content without double-counting (T-17)', () => {
    const collector = createSnapshotCollector();
    captureSnapshotContent(collector, 'A.md', 'hello');
    captureSnapshotContent(collector, 'A.md', 'hello');
    expect(collector.bytes).toBe(10);
    expect(collector.contents.size).toBe(1);
    captureSnapshotContent(collector, 'A.md', 'hi');
    expect(collector.contents.get('A.md')).toBe('hi');
    expect(collector.bytes).toBe(4);
    discardSnapshotContent(collector, 'A.md');
    expect(collector.bytes).toBe(0);
    expect(collector.contents.size).toBe(0);
  });

  it('keeps the snapshot collector consistent under seeded sequences (ST-1)', () => {
    // Deterministic PRNG (mulberry32, fixed seed): 300 capture/discard ops
    // checked against a trivial Map model after EVERY step. The cap path
    // is covered by the dedicated its above; this pins the state machine.
    let seed = 0x5eed;
    const next = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const collector = createSnapshotCollector();
    const model = new Map<string, string>();
    const paths = ['A.md', 'B.md', 'C.md'];
    for (let step = 0; step < 300; step += 1) {
      const path = paths[Math.floor(next() * paths.length)] ?? 'A.md';
      if (next() < 0.3) {
        discardSnapshotContent(collector, path);
        model.delete(path);
      } else {
        const content = 'x'.repeat(Math.floor(next() * 40));
        captureSnapshotContent(collector, path, content);
        model.set(path, content);
      }
      expect(collector.contents).toEqual(model);
      expect(collector.bytes).toBe(
        [...model.values()].reduce((sum, v) => sum + v.length * 2, 0)
      );
      expect(collector.truncated).toBe(false);
    }
  });

  it('renders per-scope truncation notes (U-12)', () => {
    const collector = createSnapshotCollector();
    expect(snapshotTruncationNote(collector, 'note')).toBe('');
    expect(snapshotTruncationNote(collector, 'run')).toBe('');
    collector.truncated = true;
    expect(snapshotTruncationNote(collector, 'note')).toBe(
      ' (Undo snapshot incomplete: note exceeded the size cap.)'
    );
    expect(snapshotTruncationNote(collector, 'run')).toBe(
      ' (Undo snapshot incomplete: run exceeded the size cap.)'
    );
  });
});
