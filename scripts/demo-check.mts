/**
 * Demo-vault gate (outsider O-1): the shipped example notes under
 * `examples/demo-vault/` are exercised like code - a broken fixture
 * or a pipeline regression fails `bun run check`.
 *
 * Entries are built from the fixture files on disk with the same
 * pure seams the plugin uses (frontmatter parsing, ATX heading
 * scan, learned-alias harvest over link records simulated from the
 * fixtures' wikilinks). Obsidian's metadata cache is the only piece
 * replaced by the simulation; everything downstream is the real
 * pipeline (`processNoteContent`).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  groupEntriesByTitle,
  prepareIndexForEntries,
  processNoteContent,
  type NoteIndexEntry,
} from '../src/lib/auto-linker';
import {
  harvestLearnedAliases,
  learnedAliasesByTitle,
  type LearnedAliasRecord,
} from '../src/lib/learned-aliases';
import { parseNoteFrontmatter } from '../src/lib/note-metadata';
import { splitFrontmatter } from '../src/lib/text';
import { createDefaultSettings } from '../src/types';

const VAULT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'examples',
  'demo-vault'
);

function* markdownFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      yield* markdownFiles(full);
    } else if (full.endsWith('.md')) {
      yield full;
    }
  }
}

/** ATX headings outside fenced code (demo-scale scan; fences in fixtures are simple). */
function scanHeadings(content: string): string[] {
  const headings: string[] = [];
  let fence: string | null = null;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (
      fence === null &&
      (trimmed.startsWith('```') || trimmed.startsWith('~~~'))
    ) {
      fence = trimmed.slice(0, 3);
      continue;
    }
    if (fence !== null && trimmed.startsWith(fence)) {
      fence = null;
      continue;
    }
    if (fence !== null) {
      continue;
    }
    const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (match?.[1] !== undefined && match[1] !== '') {
      headings.push(match[1]);
    }
  }
  return headings;
}

interface Fixture {
  readonly entry: NoteIndexEntry;
  readonly content: string;
  readonly basename: string;
}

function loadFixtures(): Fixture[] {
  const fixtures: Fixture[] = [];
  for (const full of markdownFiles(VAULT_DIR)) {
    const relPath = relative(VAULT_DIR, full).split(sep).join('/');
    const content = readFileSync(full, 'utf8');
    const basename = relPath
      .slice(relPath.lastIndexOf('/') + 1)
      .replace(/\.md$/iu, '');
    const { frontmatter } = splitFrontmatter(content);
    const { aliases, frontmatterTitle } = parseNoteFrontmatter(
      parseFrontmatterYaml(frontmatter)
    );
    fixtures.push({
      entry: {
        title: basename,
        path: relPath,
        aliases,
        frontmatterTitle,
        headings: scanHeadings(content),
      },
      content,
      basename,
    });
  }
  fixtures.sort((a, b) => a.entry.path.localeCompare(b.entry.path));
  return fixtures;
}

/**
 * Minimal frontmatter reader for the DEMO fixtures only (aliases as
 * a YAML block list). The plugin itself reads Obsidian's parsed
 * frontmatter; this keeps the demo free of a YAML dependency while
 * still feeding the real `parseNoteFrontmatter` seam.
 */
function parseFrontmatterYaml(frontmatter: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  let currentKey: string | null = null;
  for (const line of frontmatter.split('\n')) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item !== null && currentKey !== null) {
      const list = result[currentKey];
      if (Array.isArray(list)) {
        list.push(item[1] ?? '');
      }
      continue;
    }
    const keyValue = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (keyValue !== null) {
      currentKey = keyValue[1] ?? null;
      const value = keyValue[2] ?? '';
      result[keyValue[1] ?? ''] = value === '' ? [] : value;
    }
  }
  return result;
}

/** Simulated cache.links records from fixture wikilinks with display text. */
function linkRecords(fixtures: readonly Fixture[]): LearnedAliasRecord[] {
  const byTitle = new Map(fixtures.map((f) => [f.entry.title, f.entry]));
  const records: LearnedAliasRecord[] = [];
  for (const fixture of fixtures) {
    for (const match of fixture.content.matchAll(
      /\[\[([^\]|#\n]+)\|([^\]\n]+)\]\]/gu
    )) {
      const targetTitle = (match[1] ?? '').trim();
      const dest = byTitle.get(targetTitle);
      if (dest === undefined) {
        continue;
      }
      records.push({
        displayText: match[2],
        sourcePath: fixture.entry.path,
        resolvedTitle: dest.title,
        resolvedPath: dest.path,
        subpath: '',
      });
    }
  }
  return records;
}

function buildEntries(fixtures: readonly Fixture[]): NoteIndexEntry[] {
  const learned = harvestLearnedAliases(linkRecords(fixtures), true);
  const byTitle = learnedAliasesByTitle(learned);
  return fixtures.map((fixture) => {
    const surfaces = byTitle.get(fixture.entry.title);
    return surfaces === undefined
      ? fixture.entry
      : { ...fixture.entry, learnedAliases: surfaces };
  });
}

let failures = 0;
function check(name: string, actual: string, expected: string): void {
  if (actual === expected) {
    console.log(`ok demo ${name}`);
  } else {
    failures += 1;
    console.error(
      `FAIL demo ${name}\n--- expected ---\n${expected}\n--- actual ---\n${actual}`
    );
  }
}

function main(): void {
  const fixtures = loadFixtures();
  const entries = buildEntries(fixtures);
  const byPath = new Map(fixtures.map((f) => [f.entry.path, f]));
  const settings = createDefaultSettings();
  const prepared = prepareIndexForEntries(entries, settings);
  const entriesByTitle = groupEntriesByTitle(entries);

  const morning = byPath.get('Notes/Morning.md');
  const secret = byPath.get('Private/Secret.md');
  const sourceA = byPath.get('A/Source.md');
  if (morning === undefined || secret === undefined || sourceA === undefined) {
    console.error('FAIL demo fixtures missing (Morning/Secret/Source)');
    process.exitCode = 1;
    return;
  }

  const runMorning = (overrides: Partial<typeof settings>) =>
    processNoteContent({
      content: morning.content,
      entries,
      entriesByTitle,
      preparedIndex:
        overrides.includeSectionLinks === true
          ? prepareIndexForEntries(entries, { ...settings, ...overrides })
          : prepared,
      settings: { ...settings, ...overrides },
      selfTitle: morning.basename,
      sourcePath: morning.entry.path,
    });

  const expectedDefault = morning.content
    .replace('the cafe near', 'the [[Café|cafe]] near')
    .replace('the coffeehouse crowd', 'the [[Café|coffeehouse]] crowd');
  check(
    'morning defaults (accent + learned/fm alias, fence untouched, sections off)',
    runMorning({}).content,
    expectedDefault
  );

  const expectedSections = expectedDefault.replace(
    'Read the setup notes',
    'Read the [[Project#Setup|setup]] notes'
  );
  check(
    'morning sections on',
    runMorning({ includeSectionLinks: true }).content,
    expectedSections
  );

  const secretResult = processNoteContent({
    content: secret.content,
    entries,
    entriesByTitle,
    preparedIndex: prepared,
    settings,
    selfTitle: secret.basename,
    sourcePath: secret.entry.path,
  });
  check(
    'opt-out note untouched',
    secretResult.optedOut ? secretResult.content : 'NOT OPTED OUT',
    secret.content
  );

  const dupResult = processNoteContent({
    content: sourceA.content,
    entries,
    entriesByTitle,
    preparedIndex: prepared,
    settings,
    selfTitle: sourceA.basename,
    sourcePath: sourceA.entry.path,
  });
  check(
    'duplicate basename resolves to same-folder copy',
    dupResult.content,
    'From folder A, see the [[A/Index|Index]] page.\n'
  );

  if (failures > 0) {
    console.error(`demo-check: ${failures} failure(s)`);
    process.exitCode = 1;
  }
}

main();
