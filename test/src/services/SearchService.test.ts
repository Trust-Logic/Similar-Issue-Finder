// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordedQueries, setDbResults, stepArgs } from "../../helpers/db";

const mocks = vi.hoisted(() => ({
  recognizeTexts: vi.fn(),
  getVector: vi.fn(),
  rerank: vi.fn(),
  findCandidates: vi.fn(),
  nearestChunks: vi.fn(),
  nearestImages: vi.fn(),
  fetchIssueSummary: vi.fn(),
  searchIssuesByText: vi.fn(),
  fetchIssuesByKeys: vi.fn(),
}));
vi.mock("../../../src/database/DbObserver", () => ({
  withDbMetrics: (_name: string, run: () => unknown) => run(),
}));
vi.mock("../../../src/database/DbUtils", async () => ({
  FORGE_SQL_ORM: (await import("../../helpers/db")).forgeSQL,
}));
vi.mock("../../../src/database/VectorQueries", () => ({
  nearestChunkRows: mocks.nearestChunks,
  nearestImageRows: mocks.nearestImages,
}));

import { ImageChunkRepository } from "../../../src/database";
import { ImageIndexRepository } from "../../../src/database";
import { SearchService } from "../../../src/services";

const service = new SearchService(
  {
    recognizeTexts: mocks.recognizeTexts,
    getVector: mocks.getVector,
    rerank: mocks.rerank,
  } as never,
  {
    fetchIssueSummary: mocks.fetchIssueSummary,
    searchIssuesByText: mocks.searchIssuesByText,
    fetchIssuesByKeys: mocks.fetchIssuesByKeys,
  } as never,
  new ImageIndexRepository(),
  new ImageChunkRepository(),
  { findCandidates: mocks.findCandidates } as never,
  { getWindowCutoff: async () => new Date("2026-08-30T00:00:00Z") } as never,
);
const searchByText = (query: string, includeWeak?: boolean) =>
  service.searchByText(query, includeWeak);
const searchByImage = (image: Buffer) => service.searchByImage(image);

const stored = (id: string, text = "checkout failed with error 500 for the payment") => ({
  attachmentId: id,
  issueKey: `KEY-${id}`,
  filename: `${id}.png`,
  text,
});
const info = { summary: "Checkout fails", status: "Open" };

beforeEach(() => {
  mocks.recognizeTexts.mockReset();
  mocks.getVector.mockReset().mockResolvedValue([0.1, 0.2]);
  // by default every text is a fair match for the query
  mocks.rerank
    .mockReset()
    .mockImplementation(async (_q: string, texts: string[]) => texts.map(() => 2));
  mocks.findCandidates.mockReset().mockResolvedValue([]);
  mocks.nearestChunks.mockReset().mockResolvedValue([]);
  mocks.nearestImages.mockReset().mockResolvedValue([]);
  mocks.fetchIssueSummary.mockReset().mockResolvedValue(info);
  mocks.searchIssuesByText.mockReset().mockResolvedValue([]);
  mocks.fetchIssuesByKeys.mockReset().mockResolvedValue([]);
  setDbResults();
});

describe("searchByText", () => {
  it("returns nothing for an empty query without touching anything", async () => {
    expect(await searchByText("   ")).toEqual({ results: [] });
    expect(mocks.getVector).not.toHaveBeenCalled();
    expect(recordedQueries()).toHaveLength(0);
  });

  it("searches only the rows of the window, by words and by vector", async () => {
    setDbResults([], []);
    await searchByText("checkout error");
    const since = new Date("2026-08-30T00:00:00Z");
    expect(mocks.nearestImages).toHaveBeenCalledWith([0.1, 0.2], since, 30, undefined);
    expect(mocks.nearestChunks).toHaveBeenCalledWith([0.1, 0.2], since, 30, undefined);
    // the LIKE query is filtered by created_at as well
    const like = recordedQueries()[0];
    expect(stepArgs(like, "where")).toBeDefined();
  });

  it("finds an image by its words and marks it as a text match", async () => {
    setDbResults([{ attachmentId: "a" }], [stored("a")]);
    const { results } = await searchByText("checkout error");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      attachmentId: "a",
      issueKey: "KEY-a",
      summary: "Checkout fails",
      status: "Open",
      textMatch: true,
      similarity: null,
    });
    expect(results[0].snippet).toContain("checkout");
    expect(results[0].matchedWords).toEqual(["checkout", "error"]);
  });

  it("finds an image by meaning only, above the semantic floor", async () => {
    mocks.nearestImages.mockResolvedValue([
      { attachmentId: "near", distance: 0.2 },
      { attachmentId: "far", distance: 0.9 },
    ]);
    setDbResults([], [stored("near")]);
    const { results } = await searchByText("payment problem");
    expect(results.map((r) => r.attachmentId)).toEqual(["near"]);
    expect(results[0].textMatch).toBe(false);
    expect(results[0].similarity).toBeCloseTo(0.8);
  });

  it("uses the better of the whole-text and the chunk similarity", async () => {
    mocks.nearestImages.mockResolvedValue([{ attachmentId: "a", distance: 0.5 }]);
    mocks.nearestChunks.mockResolvedValue([{ attachmentId: "a", distance: 0.1 }]);
    setDbResults([], [stored("a")]);
    const { results } = await searchByText("payment");
    expect(results[0].similarity).toBeCloseTo(0.9);
  });

  it("ranks an image found by both ways above one found by one way", async () => {
    mocks.nearestImages.mockResolvedValue([
      { attachmentId: "b", distance: 0.1 },
      { attachmentId: "a", distance: 0.3 },
    ]);
    setDbResults([{ attachmentId: "a" }], [stored("a"), stored("b")]);
    const { results } = await searchByText("checkout");
    expect(results.map((r) => r.attachmentId)).toEqual(["a", "b"]);
  });

  describe("rerank", () => {
    it("asks the cross-encoder about the query and the text of each image", async () => {
      mocks.nearestImages.mockResolvedValue([{ attachmentId: "a", distance: 0.2 }]);
      setDbResults([], [stored("a", "Cloud hosting, monthly plan 480.00 USD")]);
      await searchByText("cloud hosting payment");
      expect(mocks.rerank).toHaveBeenCalledWith("cloud hosting payment", [
        "Cloud hosting, monthly plan 480.00 USD",
      ]);
    });

    it("drops an image found only by meaning when it does not fit the query", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "invoice", distance: 0.3 },
        { attachmentId: "contract", distance: 0.35 },
      ]);
      mocks.rerank.mockResolvedValue([4.1, -10.3]);
      setDbResults([], [stored("invoice", "invoice text"), stored("contract", "contract text")]);
      const { results } = await searchByText("cloud hosting payment");
      expect(results.map((r) => r.attachmentId)).toEqual(["invoice"]);
    });

    it("keeps a question-like fit (-2.5) and drops the noise floor (-8 and below)", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "fit", distance: 0.3 },
        { attachmentId: "edge", distance: 0.3 },
        { attachmentId: "noise", distance: 0.3 },
      ]);
      mocks.rerank.mockResolvedValue([-2.5, -8, -8.01]);
      setDbResults([], [stored("fit"), stored("edge"), stored("noise")]);
      const { results } = await searchByText("have we already paid");
      expect(results.map((r) => r.attachmentId).sort()).toEqual(["edge", "fit"]);
    });

    it("labels the quality of each match: strong, possible, low", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "strong", distance: 0.3 },
        { attachmentId: "possible", distance: 0.3 },
        { attachmentId: "low", distance: 0.3 },
      ]);
      mocks.rerank.mockResolvedValue([8.9, -5, -10.7]);
      setDbResults([], [stored("strong"), stored("possible"), stored("low")]);
      const { results } = await searchByText("hosting bill", true);
      const label = Object.fromEntries(results.map((r) => [r.attachmentId, r.match]));
      expect(label).toEqual({ strong: "strong", possible: "possible", low: "low" });
    });

    it("hides a low match by default and returns it, labelled, when asked", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "fit", distance: 0.3 },
        { attachmentId: "low", distance: 0.3 },
      ]);
      mocks.rerank.mockResolvedValue([4, -10.7]);
      setDbResults([], [stored("fit"), stored("low")]);
      const hidden = await searchByText("hosting bill");
      expect(hidden.results.map((r) => r.attachmentId)).toEqual(["fit"]);
      setDbResults([], [stored("fit"), stored("low")]);
      const all = await searchByText("hosting bill", true);
      expect(all.results.map((r) => r.attachmentId).sort()).toEqual(["fit", "low"]);
    });

    it("lifts a document with the words of the query from low to possible", async () => {
      mocks.rerank.mockResolvedValue([-11]);
      setDbResults([{ attachmentId: "a" }], [stored("a", "502 Bad Gateway")]);
      const { results } = await searchByText("bad gateway", true);
      expect(results[0].match).toBe("possible");
    });

    it("is confident in the order when one document stands out", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "a", distance: 0.3 },
        { attachmentId: "b", distance: 0.3 },
      ]);
      mocks.rerank.mockResolvedValue([8.9, -2.9]);
      setDbResults([], [stored("a"), stored("b")]);
      const response = await searchByText("non-disclosure agreement", true);
      expect(response.confidence).toBe("clear");
      expect(response.results.find((r) => r.attachmentId === "a")!.share).toBeGreaterThan(0.99);
    });

    it("says the top is contested when two documents score alike", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "a", distance: 0.3 },
        { attachmentId: "b", distance: 0.3 },
      ]);
      mocks.rerank.mockResolvedValue([-10.5, -11.1]);
      setDbResults([], [stored("a"), stored("b")]);
      const response = await searchByText("pizza recipe", true);
      expect(response.confidence).toBe("contested");
    });

    it("gives no confidence for a single scored document", async () => {
      mocks.nearestImages.mockResolvedValue([{ attachmentId: "a", distance: 0.3 }]);
      mocks.rerank.mockResolvedValue([-10.9]);
      setDbResults([], [stored("a")]);
      const response = await searchByText("how to bake bread", true);
      expect(response.confidence).toBeUndefined();
      expect(response.results[0]).toMatchObject({ match: "low", share: undefined });
    });

    it("keeps an image whose text contains the words, whatever the model says", async () => {
      mocks.rerank.mockResolvedValue([-11]);
      setDbResults([{ attachmentId: "a" }], [stored("a", "502 Bad Gateway")]);
      const { results } = await searchByText("bad gateway");
      expect(results.map((r) => r.attachmentId)).toEqual(["a"]);
      expect(results[0].textMatch).toBe(true);
    });

    it("lets the rerank rank outweigh the vector rank in the order", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "a", distance: 0.1 },
        { attachmentId: "b", distance: 0.2 },
        { attachmentId: "c", distance: 0.3 },
      ]);
      // by vector: a, b, c. The cross-encoder reads them the other way round: c, b, a.
      const score: Record<string, number> = { first: 0, second: 3, third: 6 };
      mocks.rerank.mockImplementation(async (_q: string, texts: string[]) =>
        texts.map((t) => score[t]),
      );
      setDbResults([], [stored("a", "first"), stored("b", "second"), stored("c", "third")]);
      const { results } = await searchByText("payment problem");
      expect(results.map((r) => r.attachmentId)).toEqual(["c", "b", "a"]);
    });

    it("still ranks an image with the words of the query above a slightly better rerank", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "fit", distance: 0.1 },
        { attachmentId: "words", distance: 0.2 },
      ]);
      mocks.rerank.mockImplementation(async (_q: string, texts: string[]) =>
        texts.map((t) => (t === "fits best" ? 3 : 2)),
      );
      setDbResults(
        [{ attachmentId: "words" }],
        [stored("fit", "fits best"), stored("words", "has checkout words")],
      );
      const { results } = await searchByText("checkout");
      expect(results.map((r) => r.attachmentId)).toEqual(["words", "fit"]);
    });

    it("reads a long text in windows and takes the best one", async () => {
      const long = `${"x ".repeat(900)}${"y ".repeat(900)}`; // 3600 chars, two windows
      mocks.nearestImages.mockResolvedValue([{ attachmentId: "a", distance: 0.3 }]);
      mocks.rerank.mockImplementation(async (_q: string, texts: string[]) => {
        expect(texts).toHaveLength(2);
        return [-11, 3];
      });
      setDbResults([], [stored("a", long)]);
      const { results } = await searchByText("payment problem");
      expect(results.map((r) => r.attachmentId)).toEqual(["a"]);
    });

    it("keeps the results of the text and vector search when the model fails", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      mocks.rerank.mockRejectedValue(new Error("model missing"));
      setDbResults([{ attachmentId: "a" }], [stored("a")]);
      const { results } = await searchByText("checkout");
      expect(results.map((r) => r.attachmentId)).toEqual(["a"]);
      expect(error).toHaveBeenCalled();
      error.mockRestore();
    });

    it("uses the stricter semantic floor when the model fails: 0.25 is shown only with the model", async () => {
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "close", distance: 0.5 },
        { attachmentId: "weak", distance: 0.75 },
      ]);
      setDbResults([], [stored("close"), stored("weak")]);
      expect((await searchByText("payment problem")).results.map((r) => r.attachmentId)).toEqual([
        "close",
        "weak",
      ]);

      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      mocks.rerank.mockRejectedValue(new Error("model missing"));
      setDbResults([], [stored("close"), stored("weak")]);
      expect((await searchByText("payment problem")).results.map((r) => r.attachmentId)).toEqual([
        "close",
      ]);
      error.mockRestore();
    });

    it("does not rerank a search by an image", async () => {
      mocks.recognizeTexts.mockResolvedValue([
        "checkout failed with error 500 for the payment page",
      ]);
      await searchByImage(Buffer.from("x"));
      expect(mocks.rerank).not.toHaveBeenCalled();
    });
  });

  it("drops an image of an issue the user cannot see", async () => {
    mocks.fetchIssueSummary.mockImplementation(async (key: string) =>
      key === "KEY-secret" ? null : info,
    );
    setDbResults(
      [{ attachmentId: "secret" }, { attachmentId: "open" }],
      [stored("secret"), stored("open")],
    );
    const { results } = await searchByText("checkout");
    expect(results.map((r) => r.attachmentId)).toEqual(["open"]);
  });

  it("keeps at most 20 results", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `i${i}`);
    setDbResults(
      ids.map((attachmentId) => ({ attachmentId })),
      ids.map((id) => stored(id)),
    );
    const { results } = await searchByText("checkout");
    expect(results).toHaveLength(20);
  });

  describe("Jira (two JQL requests as the user)", () => {
    const hit = (key: string) => ({ key, summary: `${key} from Jira`, status: "Done" });

    it("asks for the words, and for the keys of the found screenshots, at once", async () => {
      setDbResults([{ attachmentId: "a" }, { attachmentId: "b" }], [stored("a"), stored("b")]);
      await searchByText("checkout error");
      expect(mocks.searchIssuesByText).toHaveBeenCalledWith(["checkout", "error"]);
      expect(mocks.fetchIssuesByKeys).toHaveBeenCalledWith(["KEY-a", "KEY-b"]);
    });

    it("takes the data of the screenshot issues from Jira, without one request per issue", async () => {
      mocks.fetchIssuesByKeys.mockResolvedValue([hit("KEY-a")]);
      setDbResults([{ attachmentId: "a" }], [stored("a")]);
      const { results } = await searchByText("checkout");
      expect(results[0]).toMatchObject({ issueKey: "KEY-a", summary: "KEY-a from Jira" });
      expect(mocks.fetchIssueSummary).not.toHaveBeenCalled();
    });

    it("asks for an issue one by one when Jira did not return it", async () => {
      mocks.fetchIssuesByKeys.mockResolvedValue([hit("KEY-a")]);
      setDbResults([{ attachmentId: "a" }, { attachmentId: "b" }], [stored("a"), stored("b")]);
      const { results } = await searchByText("checkout");
      expect(mocks.fetchIssueSummary).toHaveBeenCalledTimes(1);
      expect(mocks.fetchIssueSummary).toHaveBeenCalledWith("KEY-b");
      expect(results.map((r) => r.summary)).toEqual(["KEY-a from Jira", "Checkout fails"]);
    });

    it("puts first what Jira found by text, then Jira only, then the screenshot only", async () => {
      mocks.searchIssuesByText.mockResolvedValue([hit("KEY-9"), hit("KEY-b")]);
      mocks.nearestImages.mockResolvedValue([
        { attachmentId: "a", distance: 0.1 },
        { attachmentId: "b", distance: 0.3 },
      ]);
      setDbResults([], [stored("a"), stored("b")]);
      const { results } = await searchByText("checkout");
      expect(results.map((r) => [r.issueKey, r.issueTextMatch])).toEqual([
        ["KEY-b", true],
        ["KEY-9", true],
        ["KEY-a", false],
      ]);
      expect(results[1]).toMatchObject({
        attachmentId: "",
        filename: "",
        summary: "KEY-9 from Jira",
        status: "Done",
        textMatch: false,
        similarity: null,
        snippet: "",
        matchedWords: [],
      });
    });

    it("finds issues by text when no screenshot matches", async () => {
      mocks.searchIssuesByText.mockResolvedValue([hit("KEY-9")]);
      const { results } = await searchByText("checkout");
      expect(mocks.fetchIssuesByKeys).toHaveBeenCalledWith([]);
      expect(results.map((r) => r.issueKey)).toEqual(["KEY-9"]);
    });

    it("still returns the screenshot results when Jira fails", async () => {
      mocks.searchIssuesByText.mockRejectedValue(new Error("400"));
      mocks.fetchIssuesByKeys.mockRejectedValue(new Error("400"));
      setDbResults([{ attachmentId: "a" }], [stored("a")]);
      const { results } = await searchByText("checkout");
      expect(results.map((r) => [r.attachmentId, r.summary])).toEqual([["a", "Checkout fails"]]);
    });

    it("does not show a screenshot of an issue Jira left out and the user cannot open", async () => {
      mocks.fetchIssueSummary.mockResolvedValue(null);
      setDbResults([{ attachmentId: "a" }], [stored("a")]);
      expect((await searchByText("checkout")).results).toEqual([]);
    });
  });

  it("searches with at most eight distinct words", async () => {
    setDbResults([], []);
    await searchByText("a b c d e f g h i j a b");
    expect(mocks.getVector).toHaveBeenCalledTimes(1);
  });
});

describe("searchByImage", () => {
  const candidate = (id: string, tokens: string, errorTokens = "") => ({
    attachmentId: id,
    issueKey: `KEY-${id}`,
    filename: `${id}.png`,
    tokens,
    errorTokens,
    embedding: [1, 0],
    chunkSimilarity: 0.9,
  });
  const page = "dashboard project settings billing invoices members permissions audit export";

  it("reports how many words it read when there are too few to search", async () => {
    mocks.recognizeTexts.mockResolvedValue(["ok go"]);
    expect(await searchByImage(Buffer.from("png"))).toEqual({ results: [], recognizedWords: 0 });
    expect(mocks.findCandidates).not.toHaveBeenCalled();
  });

  it("searches the window with the text and quarters of the screenshot", async () => {
    // 16 words: long enough to be split into the whole text and four quarters
    mocks.recognizeTexts.mockResolvedValue([
      `${page} reports teams roles labels workflows automations integrations`,
    ]);
    setDbResults([]);
    const { recognizedWords } = await searchByImage(Buffer.from("png"));
    expect(recognizedWords).toBe(16);
    const [query, exclude, since] = mocks.findCandidates.mock.calls[0];
    expect(query.vectors).toHaveLength(5);
    expect(exclude).toBe("");
    expect(since).toEqual(new Date("2026-08-30T00:00:00Z"));
  });

  it("returns the images that match and skips the ones that do not", async () => {
    mocks.recognizeTexts.mockResolvedValue([page]);
    mocks.getVector.mockResolvedValue([1, 0]);
    mocks.findCandidates.mockResolvedValue([
      candidate("same", page),
      candidate("other", "login password forgot register welcome email account"),
    ]);
    // the fake candidates' whole-text similarity is 1 but chunk similarity 0.9: "other" has no words in common
    setDbResults([stored("same", page)]);
    const { results } = await searchByImage(Buffer.from("png"));
    const ids = results.map((r) => r.attachmentId);
    expect(ids).toContain("same");
    expect(results.find((r) => r.attachmentId === "same")?.verdict).toBe("same");
  });

  it("accepts the same error text even when the pages differ", async () => {
    mocks.recognizeTexts.mockResolvedValue([
      "Error 500 something went wrong\nlogin form email password",
    ]);
    mocks.getVector.mockResolvedValue([0.1, 0]);
    mocks.findCandidates.mockResolvedValue([
      candidate("err", "invoice table amount date overview", "error 500 something went wrong"),
    ]);
    setDbResults([stored("err")]);
    const { results } = await searchByImage(Buffer.from("png"));
    expect(results.map((r) => r.attachmentId)).toEqual(["err"]);
  });
});
