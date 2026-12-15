/**
 * Deterministic lab perf bench for the pure matching engine
 * (outsider O-4 perf ratchet; origin: ledger perf audits).
 *
 * Synthetic seeded vaults (mulberry32, fixed seed) measure the two
 * journeys that matter: dense-mention notes and sparse-mention
 * notes, at 1k and 10k index terms. Wall-clock numbers are
 * machine-dependent (Bun/JSC here, not Obsidian's V8), so the
 * ratchet compares against `scripts/perf-baseline.json` with a
 * generous 2x tolerance: it catches order-of-magnitude regressions
 * (e.g. losing the Aho-Corasick engine), not noise.
 *
 * Usage:
 *   bun scripts/perf-bench.mts                    human table
 *   bun scripts/perf-bench.mts --json             machine-readable
 *   bun scripts/perf-bench.mts --check <baseline> ratchet gate
 */

import { readFileSync } from 'node:fs';
import { prepareTitleIndex } from '../src/lib/matcher';
import {
  groupEntriesByTitle,
  processNoteContent,
} from '../src/lib/auto-linker';
import { createDefaultSettings } from '../src/types';

function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  'machine',
  'learning',
  'café',
  'naïve',
  'reacteur',
  'Ωμέγα',
  '日本',
  '笔记',
  'quantique',
  'réseau',
  'système',
  'orchidée',
  'volcano',
  'harbor',
  'lantern',
  'mosaïque',
  'tundra',
  'velvet',
  'quantum',
  'archive',
  'beacon',
  'cobalt',
  'deltaforce',
  'ember',
  'fjord',
  'garnet',
  'purple',
  'silver',
  'hidden',
];

function pick(rand: () => number, items: readonly string[]): string {
  const item = items[Math.floor(rand() * items.length)];
  if (item === undefined) {
    throw new Error('pick from empty list');
  }
  return item;
}

function makeTitles(rand: () => number, count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `${pick(rand, WORDS)} ${pick(rand, WORDS)} ${i}`
  );
}

function denseBody(
  rand: () => number,
  titles: readonly string[],
  chars: number
): string {
  let text = '';
  while (text.length < chars) {
    const roll = rand();
    if (roll < 0.35) {
      text += ` mention of ${pick(rand, titles)} in prose.`;
    } else if (roll < 0.45) {
      text += ' ```code ' + pick(rand, titles) + '``` ';
    } else if (roll < 0.55) {
      text += ` [[${pick(rand, titles)}]] `;
    } else {
      text +=
        ' ordinary words and punctuation, numbers 12345, café accents everywhere. ';
    }
  }
  return text.slice(0, chars);
}

const FILLER =
  'ordinary prose about cooking gardening weather history music travel markets gardens novels cinema photography hiking bicycles winter summers rivers mountains villages bridges.';

function sparseBody(
  rand: () => number,
  titles: readonly string[],
  chars: number
): string {
  let text = `lead ${pick(rand, titles)} middle `;
  while (text.length < chars - 200) {
    text += FILLER + ' ';
  }
  text += `tail ${pick(rand, titles)} end`;
  return text.slice(0, chars);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted[Math.floor(sorted.length / 2)];
  if (middle === undefined) {
    throw new Error('median of empty list');
  }
  return middle;
}

interface BenchCase {
  readonly name: string;
  readonly terms: number;
  readonly perNoteMsMedian: number;
  readonly links: number;
}

function runCase(name: string, dense: boolean, termCount: number): BenchCase {
  const rand = mulberry32(20261215);
  const titles = makeTitles(rand, termCount);
  const terms = titles.map((title) => ({ term: title, title }));
  const settings = {
    ...createDefaultSettings(),
    linkType: 'wikilink' as const,
  };
  const prepared = prepareTitleIndex(terms, {
    ignoreAccents: true,
    minimumTitleLength: 2,
    ignoredTitles: [],
  });
  const entries = titles.map((title, i) => ({
    title,
    path: `folder${i % 50}/${title}.md`,
  }));
  const entriesByTitle = groupEntriesByTitle(entries);
  const bodies = Array.from({ length: 20 }, () =>
    dense ? denseBody(rand, titles, 4000) : sparseBody(rand, titles, 4000)
  );
  const firstBody = bodies[0];
  if (firstBody === undefined) {
    throw new Error('empty bench corpus');
  }
  // Warmup: JIT and lazy structures settle before timing.
  processNoteContent({
    content: firstBody,
    entries,
    entriesByTitle,
    settings,
    preparedIndex: prepared,
  });
  const times: number[] = [];
  let links = 0;
  for (const body of bodies) {
    const start = performance.now();
    links += processNoteContent({
      content: body,
      entries,
      entriesByTitle,
      settings,
      preparedIndex: prepared,
    }).linksCreated;
    times.push(performance.now() - start);
  }
  return {
    name,
    terms: termCount,
    perNoteMsMedian: Number(median(times).toFixed(3)),
    links,
  };
}

function main(argv: readonly string[]): void {
  const cases = [
    runCase('dense', true, 1000),
    runCase('dense', true, 10000),
    runCase('sparse', false, 1000),
    runCase('sparse', false, 10000),
  ];
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ cases }, null, 2));
    return;
  }
  const checkAt = argv.indexOf('--check');
  if (checkAt !== -1) {
    const baselinePath = argv[checkAt + 1];
    if (baselinePath === undefined) {
      console.error('--check needs a baseline path');
      process.exitCode = 2;
      return;
    }
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
      cases: ReadonlyArray<{
        name: string;
        terms: number;
        perNoteMsMedian: number;
      }>;
    };
    const tolerance = 2;
    let failed = false;
    for (const benchCase of cases) {
      const base = baseline.cases.find(
        (entry) =>
          entry.name === benchCase.name && entry.terms === benchCase.terms
      );
      if (base === undefined) {
        console.error(
          `MISSING baseline for ${benchCase.name} terms=${benchCase.terms}`
        );
        failed = true;
        continue;
      }
      const ratio = benchCase.perNoteMsMedian / base.perNoteMsMedian;
      const status = ratio <= tolerance ? 'ok' : 'REGRESSED';
      console.log(
        `${status} ${benchCase.name} terms=${benchCase.terms} ` +
          `median=${benchCase.perNoteMsMedian}ms baseline=${base.perNoteMsMedian}ms ratio=${ratio.toFixed(2)}x`
      );
      if (ratio > tolerance) {
        failed = true;
      }
    }
    if (failed) {
      process.exitCode = 1;
    }
    return;
  }
  for (const benchCase of cases) {
    console.log(
      `${benchCase.name} terms=${benchCase.terms} perNoteMedianMs=${benchCase.perNoteMsMedian} ` +
        `vault1000estMs=${Math.round(benchCase.perNoteMsMedian * 1000)} links=${benchCase.links}`
    );
  }
}

main(process.argv.slice(2));
