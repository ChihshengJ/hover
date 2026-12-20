/**
 * Turning a raw reference-list entry into a Google Scholar query.
 *
 * Sending the entry as it stands buries the title under authors, venue,
 * pages and identifiers, and Scholar stops reading after about 32 words, so a
 * long author list can push the title out of the query altogether.
 *
 * A stopgap until the reference text itself is extracted cleanly: the title
 * is taken only where a citation style makes it unambiguous, and every other
 * entry is searched whole, as before, with only the noise removed. A wrong
 * title would make the search miss outright, which is worse than the old
 * behaviour, so the rules stay few and conservative.
 *
 * Pure string work with no DOM, so it runs under plain Node like the rest of
 * analysis/.
 */

export interface ScholarQuery {
  /** What to send to Scholar. */
  query: string;
  /** The title found in the reference, or null when the entry goes whole. */
  title: string | null;
}

/** Scholar ignores words past about this many, so the fallback stops here. */
const MAX_QUERY_WORDS = 32;

/**
 * Words that end in a period without ending a sentence, lowercased, among
 * those that turn up in authors or titles. Initials never end one either.
 */
const ABBREVIATIONS = new Set(["vs", "cf", "e.g", "i.e", "jr", "sr", "st"]);

/** A leading list label: `[12]`, `[Vas+17]`, `(12)`, `12.`, `12)`. */
const LABEL = /^\s*(?:\[[^\]]{1,16}\]|\(\d{1,4}\)|\d{1,4}[.)])\s*/;

/** Words a venue segment starts with, which a title doesn't. */
const VENUE_START =
  /^(?:in\b|in:|proc\b|proceedings\b|arxiv\b|journal\b|advances in\b|ieee\b|acm\b|pp\b|vol\b|technical report\b|preprint\b|retrieved\b|available\b|accessed\b|url\b)/i;

/** A segment that is only a year: `2017`, `2017a`, `(2017)`. */
const YEAR_ONLY = /^\(?(?:1[89]|20)\d{2}[a-z]?\)?$/;

/** Authors that end in the year: `… Parmar, N. (2017)`, `… Sun J. 2016`. */
const ENDS_WITH_YEAR =
  /(?:\((?:1[89]|20)\d{2}[a-z]?(?:,[^)]*)?\)|\.\s+(?:1[89]|20)\d{2}[a-z]?)$/;

/**
 * A first author written as a full name, `Kaiming He,`, `Jared D Kaplan,`
 * (NeurIPS, ICLR, CVPR), where no initial can be mistaken for the end of the
 * author list. The name has to end where the list goes on or stops, so
 * `Schett G. Effects of …` (Vancouver) isn't read as one, and `He, K.`,
 * `He K,` and `K. He` don't match either.
 */
const FULL_NAME_FIRST =
  /^\p{Lu}\p{Ll}[\p{L}'’-]*(?:\s+\p{Lu}\.?)*\s+\p{Lu}\p{Ll}[\p{L}'’-]*(?:,|\.|\s+and\s)/u;

/**
 * IEEE's quoted title: the quote opens after the punctuation that ends the
 * author list and closes on a comma or period, `J. Sun, “Deep …,” in`. Both
 * keep a phrase quoted inside a title (`Beyond "fake news," we …`) out.
 */
const QUOTED_TITLE = /(?:^|[,.:;]\s*)["“]\s*([^"“”]{8,}?)\s*[,.]\s*["”]/;

/**
 * A hyphen PDFium flagged as splitting a word at a line break, the space the
 * lines were joined with, and the word fragment before it. The text index
 * carries PDFium's raw 0x02 in place of the hyphen glyph; other paths carry
 * U+00AD (the soft hyphen) or U+FFFE (FPDFText_GetText's form).
 */
const LINE_BREAK_HYPHEN = /([\p{L}\p{N}'’-]*)[\u0002­￾]\s*/gu;

/**
 * Rejoin words PDFium split at a line break and drop its zero-width markers.
 *
 * Reference lines are joined with a space, so `faithful-` / `ness` arrives as
 * `faithful\u0002 ness` and shows as `faithful ness`. The marker and the space
 * go. The hyphen is kept only when the fragment before it is hyphenated
 * already, so `chain-of-` / `thought` stays `chain-of-thought`. Hyphens
 * PDFium didn't flag are left alone, so this is safe for display.
 */
export function joinLineBreakHyphens(text: string): string {
  return text
    .replace(LINE_BREAK_HYPHEN, (_, fragment: string) =>
      fragment.includes("-") ? `${fragment}-` : fragment,
    )
    .replace(/[​⁠﻿￿]/g, "");
}

/**
 * Normalize extracted PDF text for matching: fold ligatures and full-width
 * forms, rejoin split words, and collapse whitespace. A visible hyphen before
 * a line break (`atten- tion`) is also rejoined between lowercase letters,
 * which can wrongly merge a compound (`self- attention`) but costs a search
 * nothing.
 */
export function normalizeReferenceText(text: string): string {
  return joinLineBreakHyphens(text.normalize("NFKC"))
    .replace(/\s+/g, " ")
    .replace(/(\p{Ll})[-‐‑] (\p{Ll})/gu, "$1$2")
    .trim();
}

/** Drop the list label and identifiers that only add noise to a search. */
function stripNoise(text: string): string {
  return (
    text
      .replace(LABEL, "")
      // A URL broken after a slash, dot or dash at a line break arrives as
      // `https://arxiv.org/abs/ 2607.05394`; rejoin it so it goes whole.
      .replace(/(https?:\/\/\S*[/._-])\s+(?=\S)/gi, "$1")
      .replace(/\b(?:URL:?\s*)?https?:\/\/\S+/gi, " ")
      .replace(/\bdoi:\s*\S+/gi, " ")
      .replace(/\b10\.\d{4,9}\/\S+/g, " ")
      .replace(
        /\b(?:arXiv preprint\s+)?arXiv:\s*\d{4}\.\d{4,5}(?:v\d+)?(?:\s*\[[\w.-]+\])?/gi,
        " ",
      )
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * Split at sentence-ending punctuation, never at the period after an initial
 * or one of the few abbreviations. Segments come back without their period.
 * An author list that ends on an initial (`… Sun, J. Deep residual …`) stays
 * joined to the title, which is why only styles that can't do that get their
 * title taken by position.
 */
function splitSegments(text: string): string[] {
  const segments: string[] = [];
  let start = 0;
  for (const m of text.matchAll(/[.?!](?=\s|$)/g)) {
    const index = m.index ?? 0;
    if (m[0] === ".") {
      const lastWord =
        /([\p{L}.]+)$/u.exec(text.slice(start, index))?.[1] ?? "";
      if (/^(?:\p{Lu}\.)*\p{Lu}$/u.test(lastWord)) continue;
      if (ABBREVIATIONS.has(lastWord.toLowerCase())) continue;
    }
    const end = m[0] === "." ? index : index + 1;
    const segment = text.slice(start, end).trim();
    if (segment) segments.push(segment);
    start = index + 1;
  }
  const rest = text.slice(start).trim();
  if (rest) segments.push(rest);
  return segments;
}

function cleanTitle(title: string): string {
  return title
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .replace(/[\s,;:.]+$/, "")
    .trim();
}

/** Reject candidates that are plainly a venue, a year or a page range. */
function isPlausibleTitle(candidate: string | undefined): boolean {
  if (!candidate) return false;
  const title = cleanTitle(candidate);
  const words = title.split(" ");
  if (title.length < 8 || words.length < 2) return false;
  if (VENUE_START.test(title)) return false;
  // A short venue and year, such as `CVPR 2016`.
  if (words.length <= 3 && /(?:1[89]|20)\d{2}[a-z]?\)?$/.test(title)) {
    return false;
  }
  // A journal's volume and pages, such as `Blood 137, 3015–3026 (2021)`.
  if (/\b\d+(?:\(\d+\))?\s*[,:]\s*\d+\s*[–—-]\s*\d+/.test(title)) return false;
  if (ENDS_WITH_YEAR.test(title)) return false;
  return true;
}

interface TitleMatch {
  title: string;
  authors: string;
}

/** Find the title where the style leaves no doubt about where it is. */
function findTitle(text: string): TitleMatch | null {
  // IEEE: A. Vaswani, N. Shazeer, “Attention is all you need,” in Proc. …
  const quoted = QUOTED_TITLE.exec(text);
  if (quoted && isPlausibleTitle(quoted[1])) {
    return {
      title: cleanTitle(quoted[1]),
      authors: text.slice(0, quoted.index),
    };
  }

  const segments = splitSegments(text);

  // The title follows the year that closes the author list.
  //   ACL:      Ashish Vaswani, … and Illia Polosukhin. 2017. Attention is …
  //   APA/Cell: Vaswani, A., Shazeer, N., & Parmar, N. (2017). Attention is …
  //   eLife:    Vaswani A, Shazeer N, Parmar N. 2017. Attention is …
  const afterYear = YEAR_ONLY.test(segments[1] ?? "")
    ? segments[2]
    : ENDS_WITH_YEAR.test(segments[0] ?? "")
      ? segments[1]
      : undefined;
  if (isPlausibleTitle(afterYear)) {
    return { title: cleanTitle(afterYear), authors: segments[0] };
  }

  // Full names: Ashish Vaswani, … and Niki Parmar. Attention is … In NeurIPS
  if (FULL_NAME_FIRST.test(text) && isPlausibleTitle(segments[1])) {
    return { title: cleanTitle(segments[1]), authors: segments[0] };
  }

  return null;
}

/**
 * The first author's surname, from `A. Vaswani`, `Vaswani, A.` or
 * `Ashish Vaswani`; null when it doesn't look like a name.
 */
function firstAuthorSurname(authors: string): string | null {
  const first =
    authors.replace(/\bet al\b\.?/g, " ").split(/,|;|&|\band\b/)[0] ?? "";
  const words = first
    .replace(/(?<!\p{L})\p{Lu}\.(?:-\p{Lu}\.)?/gu, " ")
    .trim()
    .split(/\s+/);
  const surname = words[words.length - 1] ?? "";
  return /^\p{Lu}[\p{L}'’-]+$/u.test(surname) ? surname : null;
}

/**
 * Build the Scholar query for a reference: its title plus the first author's
 * surname when the title can be found, otherwise the reference with labels
 * and identifiers removed, cut to the words Scholar reads.
 */
export function buildScholarQuery(reference: string): ScholarQuery {
  const text = stripNoise(normalizeReferenceText(reference));
  const match = findTitle(text);

  if (match) {
    const surname = firstAuthorSurname(match.authors);
    const query = surname ? `${match.title} ${surname}` : match.title;
    return { query, title: match.title };
  }

  const query = text.split(" ").slice(0, MAX_QUERY_WORDS).join(" ");
  return { query: query || reference.trim(), title: null };
}

// ============================================
// Result matching
// ============================================

/**
 * Share of a result title's words that must appear in the reference. The
 * real title sits in the entry almost word for word, so it scores near 1.
 */
const MIN_PRECISION = 0.8;

/** Share of the extracted title's words that must appear in a result title. */
const MIN_RECALL = 0.6;

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "the",
  "to",
  "via",
  "with",
]);

/**
 * Words shorter than this only count as found when they match a whole word;
 * longer ones may also be found across a split (`mea suring`).
 */
const MIN_SPLIT_WORD = 4;

interface FoldedText {
  /** Lowercased content words. */
  tokens: Set<string>;
  /** Every letter and digit run together, for words split by a stray space. */
  squashed: string;
}

/**
 * Lowercased content words, accents folded and hyphens dropped, so
 * `Self-Attention` and `self- attention` (split at a line break) agree.
 */
function fold(text: string): FoldedText {
  const words = normalizeReferenceText(text)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/(\p{L})[-‐‑](?=\p{L})/gu, "$1")
    .replace(/[^\p{L}\p{N}…]+/gu, " ")
    .trim()
    .split(" ");
  const tokens = new Set<string>();
  for (const word of words) {
    // Scholar cuts long titles off with an ellipsis; the cut word won't match.
    if (word.length < 2 || word.endsWith("…") || STOPWORDS.has(word)) continue;
    tokens.add(word);
  }
  return { tokens, squashed: words.join("").replace(/…/g, "") };
}

/**
 * Share of `from`'s words found in `within`: as a whole word, or for longer
 * words anywhere in its letters, so a word a PDF split without a hyphen
 * (`mea suring`) still counts.
 */
function overlap(from: Set<string>, within: FoldedText): number {
  if (from.size === 0) return 0;
  let hits = 0;
  for (const token of from) {
    if (
      within.tokens.has(token) ||
      (token.length >= MIN_SPLIT_WORD && within.squashed.includes(token))
    ) {
      hits++;
    }
  }
  return hits / from.size;
}

/** Fewest content words a cut-off title needs before a prefix match counts. */
const MIN_CUT_OFF_WORDS = 3;

/** Below a full match, so a result that matches outright still wins. */
const CUT_OFF_SCORE = 0.85;

/**
 * Whether the reference stops partway through its title and the result's
 * title begins with what is there: the entry lost its last line
 * (`… 2020. Language models are few-shot`), so the rest of the real title
 * (`… learners`) is missing from it. Only when the title is the very end of
 * the entry, since otherwise a longer result (`Attention is all you need in
 * speech separation`) is a different paper.
 */
function isCutOffTitle(
  result: FoldedText,
  reference: FoldedText,
  extractedTitle: string,
): boolean {
  const title = fold(extractedTitle);
  if (title.tokens.size < MIN_CUT_OFF_WORDS) return false;
  return (
    reference.squashed.endsWith(title.squashed) &&
    result.squashed.startsWith(title.squashed)
  );
}

/**
 * How well a Scholar result title matches the reference, from 0 to 1, or
 * null when it doesn't match well enough to show.
 *
 * Precision asks whether the result's title appears in the reference. When
 * the reference's own title was found, recall also asks whether that title
 * is covered by the result, which stops a short result (`Deep learning`)
 * from passing on a reference that merely contains its words.
 */
export function scoreScholarMatch(
  resultTitle: string,
  reference: string,
  extractedTitle: string | null,
): number | null {
  const folded = fold(resultTitle);
  const result = folded.tokens;
  if (result.size === 0) return null;
  const referenceText = fold(reference);

  if (extractedTitle && isCutOffTitle(folded, referenceText, extractedTitle)) {
    return CUT_OFF_SCORE;
  }

  const precision = overlap(result, referenceText);
  if (precision < MIN_PRECISION) return null;

  if (extractedTitle) {
    const recall = overlap(fold(extractedTitle).tokens, folded);
    if (recall < MIN_RECALL) return null;
    return (precision + recall) / 2;
  }

  // Without a title to check against, a short result title is too easy to
  // find inside the entry by chance.
  if (result.size < 3 && precision < 1) return null;
  if (result.size < 2) return null;
  // A phrase from the title (`Mature lymphocyte populations`) passes as
  // well as the whole title does, so the result that accounts for more of
  // the entry ranks higher: 3 matching words score 0.75, 11 score 0.92.
  const hits = Math.round(precision * result.size);
  return (precision * hits) / (hits + 1);
}

/**
 * The result that best matches the reference, keeping Scholar's order on
 * ties, or null when none matches well enough.
 */
export function pickScholarMatch<T extends { title: string | null }>(
  results: T[],
  reference: string,
  extractedTitle: string | null,
): T | null {
  let best: T | null = null;
  let bestScore = 0;
  for (const result of results) {
    if (!result.title) continue;
    const score = scoreScholarMatch(result.title, reference, extractedTitle);
    if (score !== null && score > bestScore) {
      best = result;
      bestScore = score;
    }
  }
  return best;
}
