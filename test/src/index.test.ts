// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import { describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  rovo: { findSimilarIssues: vi.fn(), searchIssuesByText: vi.fn() },
}));
vi.mock("../../src/bindings", async () => {
  const { fakeBindings } = await import("../helpers/di");
  const { APP_BINDINGS } =
    await vi.importActual<typeof import("../../src/bindings")>("../../src/bindings");
  return {
    APP_BINDINGS: [
      ...APP_BINDINGS.filter((b) => b.name !== Symbol.for("RovoService")),
      ...fakeBindings({ RovoService: fakes.rovo }),
    ],
  };
});

import * as entry from "../../src/index";

describe("the entry points of manifest.yml", () => {
  it.each([
    "handler",
    "handlerSearch",
    "handlerAdmin",
    "handlerAgentSimilar",
    "handlerAgentSearch",
    "handlerIssueEvent",
    "handlerIndexQueue",
    "handlerSchedule",
    "handlerDiscover",
    "handlerIndexBatch",
    "handlerMigration",
    "handlerDropMigrations",
    "runSlowQuery",
  ])("exports %s as a function", (name) => {
    expect(typeof (entry as Record<string, unknown>)[name]).toBe("function");
  });

  it("only exports what the manifest uses", () => {
    expect(Object.keys(entry).sort()).toEqual(
      [
        "handler",
        "handlerAdmin",
        "handlerAgentSearch",
        "handlerAgentSimilar",
        "handlerDiscover",
        "handlerIndexBatch",
        "handlerIndexQueue",
        "handlerDropMigrations",
        "handlerIssueEvent",
        "handlerMigration",
        "handlerSchedule",
        "handlerSearch",
        "runSlowQuery",
      ].sort(),
    );
  });
});

describe("the Rovo actions", () => {
  it("find-similar-issues goes to the Rovo service", async () => {
    fakes.rovo.findSimilarIssues.mockResolvedValue({ issueKey: "KEY-1" });
    expect(await entry.handlerAgentSimilar({ issueKey: "KEY-1" })).toEqual({ issueKey: "KEY-1" });
    expect(fakes.rovo.findSimilarIssues).toHaveBeenCalledWith({ issueKey: "KEY-1" });
  });

  it("search-issues-by-text goes to the Rovo service", async () => {
    fakes.rovo.searchIssuesByText.mockResolvedValue({ query: "x", issues: [] });
    expect(await entry.handlerAgentSearch({ query: "x" })).toEqual({ query: "x", issues: [] });
    expect(fakes.rovo.searchIssuesByText).toHaveBeenCalledWith({ query: "x" });
  });
});

describe("the resolver functions of the pages", () => {
  const call = (definitions: typeof entry.handler, functionKey: string) =>
    definitions({ call: { functionKey, payload: {} }, context: {} } as never, {} as never);

  it("a page resolver knows only its own functions", async () => {
    await expect(call(entry.handler, "searchText")).rejects.toThrow();
    await expect(call(entry.handlerSearch, "getSettings")).rejects.toThrow();
    await expect(call(entry.handlerAdmin, "findSimilar")).rejects.toThrow();
  });
});
