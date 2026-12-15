/**
 * Learned-alias harvest, pure core (roadmap H1).
 *
 * Existing links teach aliases: wherever a vault note already writes
 * `[[Café|coffeehouse]]`, the display text "coffeehouse" is a surface
 * its author uses for Café, so plain mentions of it elsewhere can link
 * the same way. The host extracts link records from Obsidian's
 * metadata cache (`cache.links`: displayText + destination, resolved
 * via `getFirstLinkpathDest`) once per command run; this module owns
 * the filtering/dedupe policy and is unit-tested without Obsidian.
 *
 * Nothing is persisted: the harvest is recomputed every run, so
 * renames/deletions/link edits are reflected immediately and there is
 * no store to re-key or prune. The market's persistent harvesters
 * (MrDanRave's silent data.json) offer no staleness correction; the
 * command-time preview (house pattern) makes ephemeral learning safe
 * to apply silently-off users too, because every learned match still
 * goes through the same preview/confirm gate as a title match.
 */

import { termKey } from './matcher';

/** One existing link, as extracted by the host from the metadata cache. */
export interface LearnedAliasRecord {
  /** Link display text as written (`undefined` when the cache has none). */
  readonly displayText: string | undefined;
  /** Vault-relative path of the note containing the link. */
  readonly sourcePath: string;
  /** Basename (canonical title) of the resolved destination note. */
  readonly resolvedTitle: string;
  /** Vault-relative path of the resolved destination note. */
  readonly resolvedPath: string;
  /** Link subpath (`#Heading` / `^block`) when the link targets a section. */
  readonly subpath: string;
}

/** One harvested surface → canonical title, with its observed link count. */
export interface LearnedAlias {
  /** Display surface as first written in the vault (trimmed). */
  readonly term: string;
  /** Canonical note title the surface links to. */
  readonly title: string;
  /** How many existing links use this surface for this title. */
  readonly count: number;
}

/**
 * Upper bound on distinct learned terms per run (security audit,
 * H1 design-stage): a pathological vault can mint one term per anchor
 * text; the cap keeps index size (and every scan) bounded. First
 * terms win in record order; the cap is far above realistic vaults.
 */
export const MAX_LEARNED_ALIASES = 10000;

/**
 * Maximum learned-term length in UTF-16 units: real display texts are
 * short phrases; longer strings are prose that happens to be linked,
 * not aliases, and would mint near-ubiquitous match terms.
 */
const MAX_LEARNED_TERM_CHARS = 256;

/** Characters that would break out of link syntax if emitted (SEC-1). */
const LINK_SYNTAX_CHARS = /[[\]|#^]/u;

/** A learnable surface must contain at least one letter. */
const HAS_LETTER = /\p{L}/u;

/**
 * Filters raw link records into learned aliases. Drops, in order:
 * missing/blank display text; surfaces carrying link-syntax characters
 * (they can never be emitted safely); markup/punctuation-only surfaces
 * (no letter — "click here" style anchors still qualify, "***" does
 * not); subpath links (a section display teaches nothing about the
 * whole note); self-links (a note linking to itself by alias must not
 * teach linking itself from everywhere); surfaces that ARE the
 * resolved title (a bare `[[Café]]` teaches nothing new).
 *
 * Dedupe is by normalized surface + canonical title (`termKey`, honouring
 * the run's accent setting): accent/case variants merge into the first
 * surface as written, with a combined count. The same surface for two
 * different titles is kept twice — the index's first-claimant +
 * ambiguous-reporting machinery resolves and surfaces that collision,
 * never this filter.
 */
export function harvestLearnedAliases(
  records: readonly LearnedAliasRecord[],
  ignoreAccents: boolean
): LearnedAlias[] {
  const byKey = new Map<string, LearnedAlias>();
  for (const record of records) {
    if (byKey.size >= MAX_LEARNED_ALIASES) {
      break;
    }
    const surface = record.displayText?.trim() ?? '';
    if (surface === '' || surface.length > MAX_LEARNED_TERM_CHARS) {
      continue;
    }
    if (LINK_SYNTAX_CHARS.test(surface) || /[\n\r]/u.test(surface)) {
      continue;
    }
    if (!HAS_LETTER.test(surface)) {
      continue;
    }
    if (record.subpath !== '') {
      continue;
    }
    if (record.resolvedPath === record.sourcePath) {
      continue;
    }
    const surfaceKeyValue = termKey(surface, ignoreAccents);
    if (surfaceKeyValue === termKey(record.resolvedTitle, ignoreAccents)) {
      continue;
    }
    const titleKey = termKey(record.resolvedTitle, ignoreAccents);
    const key = `${titleKey}\u0000${surfaceKeyValue}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, { term: surface, title: record.resolvedTitle, count: 1 });
    } else {
      byKey.set(key, { ...existing, count: existing.count + 1 });
    }
  }
  return [...byKey.values()];
}

/** One pin-able proposal: a learned surface worth authoring as a frontmatter alias. */
export interface LearnedAliasProposal {
  readonly term: string;
  readonly title: string;
  readonly count: number;
}

/** Structural view of an index entry for proposal exclusion checks. */
export interface ProposalEntryView {
  readonly title: string;
  readonly aliases?: readonly string[] | undefined;
  readonly frontmatterTitle?: string | undefined;
}

/**
 * Filters harvested aliases down to surfaces worth proposing as
 * authored frontmatter aliases (roadmap O-3 proposer). A surface is
 * dropped when it is already authored for that note (title, fm
 * title, or an existing alias, normalized), when any OTHER note
 * claims the same normalized surface as title/fm data (it would lose
 * or ambiguate at link time), when two learned titles claim it, or
 * when the user ignores the term. Pure; the modal only renders and
 * confirms, the frontmatter write stays in the host command.
 */
export function learnedAliasProposals(
  learned: readonly LearnedAlias[],
  entries: readonly ProposalEntryView[],
  ignoreAccents: boolean,
  ignoredTitles: readonly string[] = []
): LearnedAliasProposal[] {
  const ignored = new Set(
    ignoredTitles.map((title) => termKey(title, ignoreAccents))
  );
  // Normalized surface -> owning title, from authored data only.
  const authoredOwnerByKey = new Map<string, string>();
  const authoredKeysByTitle = new Map<string, Set<string>>();
  const claim = (title: string, surface: string): void => {
    const key = termKey(surface, ignoreAccents);
    if (!authoredOwnerByKey.has(key)) {
      authoredOwnerByKey.set(key, title);
    }
    const keys = authoredKeysByTitle.get(title) ?? new Set<string>();
    keys.add(key);
    authoredKeysByTitle.set(title, keys);
  };
  for (const entry of entries) {
    claim(entry.title, entry.title);
    const fmTitle = entry.frontmatterTitle?.trim();
    if (fmTitle !== undefined && fmTitle !== '') {
      claim(entry.title, fmTitle);
    }
    for (const alias of entry.aliases ?? []) {
      if (alias.trim() !== '') {
        claim(entry.title, alias);
      }
    }
  }
  // Learned surfaces claimed by more than one title are ambiguous.
  const learnedTitlesByKey = new Map<string, Set<string>>();
  for (const alias of learned) {
    const key = termKey(alias.term, ignoreAccents);
    const titles = learnedTitlesByKey.get(key) ?? new Set<string>();
    titles.add(alias.title);
    learnedTitlesByKey.set(key, titles);
  }
  const proposals: LearnedAliasProposal[] = [];
  for (const alias of learned) {
    const key = termKey(alias.term, ignoreAccents);
    if (ignored.has(key)) {
      continue;
    }
    if (authoredKeysByTitle.get(alias.title)?.has(key) === true) {
      continue;
    }
    const authoredOwner = authoredOwnerByKey.get(key);
    if (authoredOwner !== undefined && authoredOwner !== alias.title) {
      continue;
    }
    if ((learnedTitlesByKey.get(key)?.size ?? 0) > 1) {
      continue;
    }
    proposals.push({
      term: alias.term,
      title: alias.title,
      count: alias.count,
    });
  }
  return proposals;
}

/**
 * Groups harvested aliases by canonical title for index entries:
 * title → surfaces in harvest order (first-claimant precedence is
 * downstream's job, not the harvester's).
 */
export function learnedAliasesByTitle(
  aliases: readonly LearnedAlias[]
): Map<string, string[]> {
  const byTitle = new Map<string, string[]>();
  for (const alias of aliases) {
    const surfaces = byTitle.get(alias.title);
    if (surfaces === undefined) {
      byTitle.set(alias.title, [alias.term]);
    } else {
      surfaces.push(alias.term);
    }
  }
  return byTitle;
}
