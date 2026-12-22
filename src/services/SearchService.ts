// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import { withDbMetrics } from "../database/DbObserver";
import { inject, injectable } from "inversify";
import { FORGE_INJECTION_TOKENS } from "../constants";
import {
  chunkTexts,
  compareIndexed,
  cosine,
  embeddingInput,
  extractErrorTokens,
  tokenize,
  Verdict,
} from "../core/utils";
import type { ImageChunkRepository, ImageIndexRepository } from "../database";
import type { IssueHit, JiraService } from "../jira";
import type { AiService } from "./AiService";
import type { CandidateService } from "./CandidateService";
import type { SettingsService } from "./SettingsService";

const SEMANTIC_HITS = 30;
const LIKE_HITS = 50;
const MAX_RESULTS = 20;
/**
 * A short query is far from a whole page in embedding space, so the floor is low. The cross-encoder
 * then removes what does not fit, so more candidates may pass this floor than would be shown alone;
 * without the cross-encoder (it failed) the stricter floor below is used.
 */
const MIN_SEMANTIC = 0.2;
const MIN_SEMANTIC_WITHOUT_RERANK = 0.3;
const MIN_IMAGE_SIMILARITY = 0.5;
const MIN_QUERY_WORDS_FOR_IMAGE = 3;
/**
 * Quality of a match: the raw logit of the cross-encoder (it is not a probability, so it is never
 * shown as a percent). The two limits are measured on the test corpus (right answers scored from
 * +8.9 down to -7.4, unrelated texts about -10 to -11.5): a limit only chooses a label, so a wrong
 * limit changes a label and does not hide a document from an agent. They are not proven for other
 * data and should be recalibrated on real documents.
 */
const STRONG_RERANK = 0;
const WEAK_RERANK = -8;
/**
 * Confidence in the order: the share of the best document in a softmax over the logits of the
 * candidates. It needs no limit on the logit: it says whether one document stands out from the
 * others (a share at or above this value) or the top of the list is a toss-up.
 */
const CLEAR_SHARE = 0.9;
/** The cross-encoder reads about 500 tokens: a longer text is read in windows of this size. */
const RERANK_WINDOW_CHARS = 1800;
const RERANK_MAX_WINDOWS = 4;
const RRF_K = 60;
/**
 * The cross-encoder is the most exact signal, so its rank counts for more in the fusion (a smaller
 * k): on the test documents it put the right page first for every query, while the vector rank
 * alone sometimes put a page with the same words in another context (a bank statement with "rent"
 * above a lease) first.
 */
const RRF_K_RERANK = 20;
const SNIPPET_CHARS = 180;

/** How well a document fits the query: `low` is only the closest thing the index has. */
export type MatchLevel = "strong" | "possible" | "low";

/** Whether the best document stands out from the others (see CLEAR_SHARE). */
type Confidence = "clear" | "contested";

const matchOf = (logit: number, textMatch: boolean): MatchLevel => {
  if (logit >= STRONG_RERANK) return "strong";
  return textMatch || logit >= WEAK_RERANK ? "possible" : "low";
};

interface SearchResult {
  attachmentId: string;
  issueKey: string;
  summary: string;
  status: string;
  filename: string;
  /** Best embedding similarity (0-1); null when the image was found by text only. */
  similarity: number | null;
  /** The query words occur in the stored OCR text (SQL LIKE). */
  textMatch: boolean;
  /** The query words occur in the summary or description of the issue (JQL, as the user). */
  issueTextMatch: boolean;
  /** Part of the OCR text around the first matching word. */
  snippet: string;
  /** The words of the query that occur in the OCR text: the words of the asker, never text of the document. */
  matchedWords: string[];
  verdict?: Verdict;
  /** Quality of the match by the cross-encoder; not set when it did not run (image, Jira only). */
  match?: MatchLevel;
  /** Share (0-1) of this document in a softmax over the logits of all candidates; 2 or more. */
  share?: number;
}

export interface SearchResponse {
  results: SearchResult[];
  /** Whether the best document stands out from the others; not set without 2 scored documents. */
  confidence?: Confidence;
  /** Words recognised in an image used as the query. */
  recognizedWords?: number;
}

interface Scored {
  attachmentId: string;
  score: number;
  similarity: number | null;
  textMatch: boolean;
  verdict?: Verdict;
  match?: MatchLevel;
  share?: number;
}

/** Scores texts for the query, as the cross-encoder does; a long text scores as its best window. */
type Rerank = (texts: string[]) => Promise<number[]>;

/** Gives the data of the issues in one request (before the per-issue requests are tried). */
type Prefetch = (keys: string[]) => Promise<IssueHit[]>;

const queryWords = (query: string): string[] =>
  [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);

const matchedWordsOf = (text: string, words: string[]): string[] => {
  const lower = text.toLowerCase();
  return words.filter((w) => lower.includes(w));
};

function snippetOf(text: string, words: string[]): string {
  const lower = text.toLowerCase();
  const at = words.map((w) => lower.indexOf(w)).find((i) => i >= 0) ?? 0;
  const from = Math.max(0, at - SNIPPET_CHARS / 3);
  const part = text.slice(from, from + SNIPPET_CHARS).trim();
  return `${from > 0 ? "…" : ""}${part}${from + SNIPPET_CHARS < text.length ? "…" : ""}`;
}

function confidenceOf(results: SearchResult[]): Confidence | undefined {
  const shares = results.map((r) => r.share).filter((v): v is number => v !== undefined);
  if (shares.length === 0) return undefined;
  return Math.max(...shares) >= CLEAR_SHARE ? "clear" : "contested";
}

/** A failed Jira request must never break the image search: it means "no hits". */
const orNone = (request: Promise<IssueHit[]>): Promise<IssueHit[]> => request.catch(() => []);

/** Search of the index by words or by a document image. */
@injectable()
export class SearchService {
  constructor(
    @inject(FORGE_INJECTION_TOKENS.AiService) private readonly ai: AiService,
    @inject(FORGE_INJECTION_TOKENS.JiraService) private readonly jira: JiraService,
    @inject(FORGE_INJECTION_TOKENS.ImageIndexRepository)
    private readonly imageIndex: ImageIndexRepository,
    @inject(FORGE_INJECTION_TOKENS.ImageChunkRepository)
    private readonly imageChunks: ImageChunkRepository,
    @inject(FORGE_INJECTION_TOKENS.CandidateService)
    private readonly candidates: CandidateService,
    @inject(FORGE_INJECTION_TOKENS.SettingsService) private readonly settings: SettingsService,
  ) {}

  /** Attachments nearest to the vector, best first (whole-text rows and chunks, best of both). */
  private async semanticRows(vector: number[], since: Date): Promise<Map<string, number>> {
    const best = new Map<string, number>();
    const note = (attachmentId: string, distance: number) =>
      best.set(attachmentId, Math.max(best.get(attachmentId) ?? -1, 1 - distance));
    const [whole, chunks] = await Promise.all([
      this.imageIndex.nearest(vector, since, SEMANTIC_HITS),
      this.imageChunks.nearest(vector, since, SEMANTIC_HITS),
    ]);
    for (const row of [...whole, ...chunks]) note(row.attachmentId, row.distance);
    return best;
  }

  private rerankerOf(query: string): Rerank {
    return async (texts) => {
      const windows = texts.map((text) => {
        const clean = text.replace(/\s+/g, " ").trim();
        const parts: string[] = [];
        for (
          let i = 0;
          i < clean.length && parts.length < RERANK_MAX_WINDOWS;
          i += RERANK_WINDOW_CHARS
        ) {
          parts.push(clean.slice(i, i + RERANK_WINDOW_CHARS));
        }
        return parts.length > 0 ? parts : [""];
      });
      const scores = await this.ai.rerank(query, windows.flat());
      let at = 0;
      return windows.map((parts) => Math.max(...scores.slice(at, (at += parts.length))));
    };
  }

  /**
   * Fills in issue data, drops images of issues the user cannot see, keeps the best MAX_RESULTS.
   * `prefetch` may know many issues at once; the others are asked one by one, as the user.
   */
  private async finish(
    scored: Scored[],
    words: string[],
    prefetch?: Prefetch,
    rerank?: Rerank,
    includeWeak = false,
  ): Promise<SearchResult[]> {
    let ranked = scored.sort((a, b) => b.score - a.score).slice(0, MAX_RESULTS * 2);
    if (ranked.length === 0) {
      await prefetch?.([]);
      return [];
    }
    const rows = await this.imageIndex.findTexts(ranked.map((r) => r.attachmentId));
    const byId = new Map(rows.map((r) => [r.attachmentId, r]));
    if (rerank) ranked = await this.rerankRanked(ranked, byId, rerank, includeWeak);
    const known = new Map(
      ((await prefetch?.([...new Set(rows.map((r) => r.issueKey))])) ?? []).map((h) => [h.key, h]),
    );
    const issues = new Map<string, Promise<{ summary: string; status: string } | null>>();
    const issueInfo = (key: string) => {
      const hit = known.get(key);
      if (hit) return Promise.resolve({ summary: hit.summary, status: hit.status });
      if (!issues.has(key)) issues.set(key, this.jira.fetchIssueSummary(key));
      return issues.get(key)!;
    };

    const results: SearchResult[] = [];
    for (const item of ranked) {
      const row = byId.get(item.attachmentId);
      if (!row) continue;
      const info = await issueInfo(row.issueKey);
      if (!info) continue; // no access to that issue
      results.push({
        attachmentId: row.attachmentId,
        issueKey: row.issueKey,
        filename: row.filename,
        ...info,
        similarity: item.similarity,
        textMatch: item.textMatch,
        issueTextMatch: false,
        verdict: item.verdict,
        match: item.match,
        share: item.share,
        snippet: snippetOf(row.text, words),
        matchedWords: matchedWordsOf(row.text, words),
      });
      if (results.length >= MAX_RESULTS) break;
    }
    return results;
  }

  /**
   * The cross-encoder reads the query with the text of every image. Every image gets a `match`
   * label from its logit and a `share` of the best one (see CLEAR_SHARE). An image labelled `low`
   * (found only by meaning, logit under WEAK_RERANK) is dropped unless `includeWeak` is set (an
   * agent gets it, labelled, and says that there is no good match). The order of the rest also
   * takes the rerank rank into account (with more weight than the other signals, see
   * RRF_K_RERANK). If the model fails, the order from the text and vector search stays (with the
   * stricter semantic floor): the rerank only refines it.
   */
  private async rerankRanked(
    ranked: Scored[],
    byId: Map<string, { text: string }>,
    rerank: Rerank,
    includeWeak: boolean,
  ): Promise<Scored[]> {
    const items = ranked.filter((r) => byId.has(r.attachmentId));
    let logits: number[];
    try {
      logits = await rerank(items.map((r) => byId.get(r.attachmentId)!.text));
    } catch (err) {
      console.error("Rerank failed, keeping the order of the text and vector search:", err);
      // nothing else guards the precision: the stricter floor of the vector search alone
      return ranked.filter(
        (r) => r.textMatch || (r.similarity ?? 0) >= MIN_SEMANTIC_WITHOUT_RERANK,
      );
    }
    const best = Math.max(...logits);
    const total = logits.reduce((sum, logit) => sum + Math.exp(logit - best), 0);
    const scored = items.map((item, i) => {
      item.match = matchOf(logits[i], item.textMatch);
      item.share = items.length >= 2 ? Math.exp(logits[i] - best) / total : undefined;
      return { item, logit: logits[i] };
    });
    const kept = scored.filter(({ item }) => includeWeak || item.match !== "low");
    [...kept]
      .sort((a, b) => b.logit - a.logit)
      .forEach(({ item }, rank) => {
        item.score += 1 / (RRF_K_RERANK + rank);
      });
    return kept.map(({ item }) => item).sort((a, b) => b.score - a.score);
  }

  /**
   * Words typed by the user. First the images: SQL LIKE on the OCR text plus semantic search,
   * fused with RRF. Then Jira, as the user, with two JQL requests at the same time: the words in
   * the summary and description, and `key in (<issues of the found images>)` (their data, and
   * the check that the user can see them). Order of the answer: found in Jira and on an image,
   * then found in Jira only (no image), then found on an image only. If Jira fails, each
   * issue is asked one by one and only the image results are returned.
   */
  private async textSearch(query: string, includeWeak: boolean): Promise<SearchResponse> {
    const words = queryWords(query);
    if (words.length === 0) return { results: [] };
    const vector = await this.ai.getVector(embeddingInput(query) || query.toLowerCase());
    const since = await this.settings.getWindowCutoff();
    const [likeIds, semantic] = await Promise.all([
      this.imageIndex.findIdsByWords(words, since, LIKE_HITS),
      this.semanticRows(vector, since),
    ]);

    const semanticIds = [...semantic.entries()]
      .filter(([, similarity]) => similarity >= MIN_SEMANTIC)
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
    const scored = new Map<string, Scored>();
    const add = (id: string, rank: number, patch: Partial<Scored>) => {
      const item = scored.get(id) ?? {
        attachmentId: id,
        score: 0,
        similarity: semantic.get(id) ?? null,
        textMatch: false,
      };
      item.score += 1 / (RRF_K + rank);
      Object.assign(item, patch);
      scored.set(id, item);
    };
    likeIds.forEach((id, rank) => add(id, rank, { textMatch: true }));
    semanticIds.forEach((id, rank) => add(id, rank, {}));

    let byText: IssueHit[] = [];
    const prefetch: Prefetch = async (keys) => {
      const [text, data] = await Promise.all([
        orNone(this.jira.searchIssuesByText(words)),
        orNone(this.jira.fetchIssuesByKeys(keys)),
      ]);
      byText = text;
      return [...data, ...text];
    };
    const imageResults = await this.finish(
      [...scored.values()],
      words,
      prefetch,
      this.rerankerOf(query),
      includeWeak,
    );

    const inJira = new Set(byText.map((h) => h.key));
    const shown = new Set(imageResults.map((r) => r.issueKey));
    const flagged = imageResults.map((r) => ({ ...r, issueTextMatch: inJira.has(r.issueKey) }));
    const jiraOnly: SearchResult[] = byText
      .filter((h) => !shown.has(h.key))
      .map((h) => ({
        attachmentId: "",
        issueKey: h.key,
        summary: h.summary,
        status: h.status,
        filename: "",
        similarity: null,
        textMatch: false,
        issueTextMatch: true,
        snippet: "",
        matchedWords: [],
      }));
    const both = flagged.filter((r) => r.issueTextMatch);
    const imageOnly = flagged.filter((r) => !r.issueTextMatch);
    return {
      results: [...both, ...jiraOnly, ...imageOnly].slice(0, MAX_RESULTS),
      confidence: confidenceOf(imageResults),
    };
  }

  /**
   * An image used as the query: its text is read with OCR and matched like indexed images are
   * (whole text and quarters, so a crop finds its page).
   */
  private async imageSearch(image: Buffer): Promise<SearchResponse> {
    const [raw] = await this.ai.recognizeTexts([image]);
    const words = tokenize(raw);
    if (words.length < MIN_QUERY_WORDS_FOR_IMAGE) {
      return { results: [], recognizedWords: words.length };
    }
    const tokens = words.join(" ");
    const vectors = await Promise.all(chunkTexts(tokens).map((text) => this.ai.getVector(text)));
    const whole = vectors[0];
    const query = { tokens, errorTokens: extractErrorTokens(raw).join(" ") };

    const scored: Scored[] = [];
    for (const candidate of await this.candidates.findCandidates(
      { embedding: whole, vectors },
      "",
      await this.settings.getWindowCutoff(),
    )) {
      const wholeSimilarity = cosine(whole, candidate.embedding);
      const match = compareIndexed(
        query,
        candidate,
        wholeSimilarity,
        false,
        candidate.chunkSimilarity,
      );
      const similarity = Math.max(wholeSimilarity, candidate.chunkSimilarity);
      const relevant =
        match.verdict === "same" || match.sameError || similarity >= MIN_IMAGE_SIMILARITY;
      if (!relevant) continue;
      scored.push({
        attachmentId: candidate.attachmentId,
        score: (match.verdict === "same" ? 1 : 0) + similarity + (match.sameError ? 0.1 : 0),
        similarity,
        textMatch: false,
        verdict: match.verdict,
      });
    }
    const results = await this.finish(scored, words.slice(0, 8));
    return { results, recognizedWords: words.length };
  }

  /** Words typed by the user (see textSearch); the vector search is timed, a slow one is logged. */
  searchByText(query: string, includeWeak = false): Promise<SearchResponse> {
    return withDbMetrics("The text search", () => this.textSearch(query, includeWeak));
  }

  /** An image used as the query (see imageSearch); the vector search is timed, a slow one is logged. */
  searchByImage(image: Buffer): Promise<SearchResponse> {
    return withDbMetrics("The image search", () => this.imageSearch(image));
  }
}
