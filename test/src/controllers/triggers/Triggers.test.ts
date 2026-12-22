// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import { beforeEach, describe, expect, it, vi } from "vitest";

const fakes = vi.hoisted(() => ({
  sync: { enqueueIssue: vi.fn(), startDiscovery: vi.fn(), discover: vi.fn(), indexBatch: vi.fn() },
  schema: { ensure: vi.fn(), drop: vi.fn() },
  indexer: { indexIssue: vi.fn() },
  progress: { publishProgress: vi.fn() },
}));
vi.mock("../../../../src/bindings", async () => {
  const { fakeBindings } = await import("../../../helpers/di");
  return {
    APP_BINDINGS: fakeBindings({
      SyncService: fakes.sync,
      SchemaService: fakes.schema,
      IndexerService: fakes.indexer,
      ProgressService: fakes.progress,
    }),
  };
});

import {
  DiscoverConsumer,
  IndexBatchConsumer,
  IndexQueueConsumer,
  IssueEventTrigger,
  ScheduleTrigger,
  SchemaDropTrigger,
  SchemaMigrationTrigger,
} from "../../../../src/controllers";

beforeEach(() => {
  for (const fake of Object.values(fakes)) for (const fn of Object.values(fake)) fn.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("IssueEventTrigger", () => {
  it("queues an issue when it is created or updated", async () => {
    await IssueEventTrigger.handler({ issue: { key: "KEY-1" } });
    expect(fakes.sync.enqueueIssue).toHaveBeenCalledWith("KEY-1");
  });

  it("ignores an event without an issue key", async () => {
    await IssueEventTrigger.handler({});
    expect(fakes.sync.enqueueIssue).not.toHaveBeenCalled();
  });

  it("does not wait for the schema to put an issue on the queue", async () => {
    await IssueEventTrigger.handler({ issue: { key: "KEY-1" } });
    expect(fakes.schema.ensure).not.toHaveBeenCalled();
  });
});

describe("IndexQueueConsumer", () => {
  it("makes sure the schema is applied, then indexes the issue of the message", async () => {
    const order: string[] = [];
    fakes.schema.ensure.mockImplementation(async () => void order.push("schema"));
    fakes.indexer.indexIssue.mockImplementation(async () => (order.push("index"), 0));
    await IndexQueueConsumer.handler({ body: { issueKey: "KEY-1" } });
    expect(order).toEqual(["schema", "index"]);
    expect(fakes.indexer.indexIssue).toHaveBeenCalledWith("KEY-1");
  });

  it("tells the admin page after the issue brought new images into the index", async () => {
    fakes.indexer.indexIssue.mockResolvedValue(2);
    await IndexQueueConsumer.handler({ body: { issueKey: "KEY-1" } });
    expect(fakes.progress.publishProgress).toHaveBeenCalledOnce();
  });

  it("does not bother the admin page when an update brought no new image", async () => {
    fakes.indexer.indexIssue.mockResolvedValue(0);
    await IndexQueueConsumer.handler({ body: { issueKey: "KEY-1" } });
    expect(fakes.progress.publishProgress).not.toHaveBeenCalled();
  });

  it("ignores a message without an issue key", async () => {
    await IndexQueueConsumer.handler({ body: {} });
    expect(fakes.schema.ensure).not.toHaveBeenCalled();
    expect(fakes.indexer.indexIssue).not.toHaveBeenCalled();
  });

  it("logs the failure and throws it again, and does not tell the admin page", async () => {
    fakes.indexer.indexIssue.mockRejectedValue(new Error("worker crashed"));
    await expect(IndexQueueConsumer.handler({ body: { issueKey: "KEY-1" } })).rejects.toThrow(
      "worker crashed",
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("worker crashed"));
    expect(fakes.progress.publishProgress).not.toHaveBeenCalled();
  });

  it("does not index while the schema cannot be applied", async () => {
    fakes.schema.ensure.mockRejectedValue(new Error("migration failed"));
    await expect(IndexQueueConsumer.handler({ body: { issueKey: "KEY-1" } })).rejects.toThrow(
      "migration failed",
    );
    expect(fakes.indexer.indexIssue).not.toHaveBeenCalled();
  });
});

describe("ScheduleTrigger", () => {
  it("starts the hourly scan", async () => {
    await ScheduleTrigger.handler();
    expect(fakes.sync.startDiscovery).toHaveBeenCalledOnce();
  });
});

describe("DiscoverConsumer", () => {
  it("checks the schema, then continues a scan from its page token", async () => {
    await DiscoverConsumer.handler({ body: { pageToken: "NEXT" } });
    expect(fakes.schema.ensure).toHaveBeenCalled();
    expect(fakes.sync.discover).toHaveBeenCalledWith("NEXT");
  });

  it("starts a scan from the beginning without a token", async () => {
    await DiscoverConsumer.handler({});
    expect(fakes.sync.discover).toHaveBeenCalledWith(undefined);
  });

  it("does not scan while the schema is not ready", async () => {
    fakes.schema.ensure.mockRejectedValue(new Error("no tables"));
    await expect(DiscoverConsumer.handler({ body: {} })).rejects.toThrow("no tables");
    expect(fakes.sync.discover).not.toHaveBeenCalled();
  });
});

describe("IndexBatchConsumer", () => {
  it("checks the schema, then runs one batch", async () => {
    await IndexBatchConsumer.handler();
    expect(fakes.schema.ensure).toHaveBeenCalled();
    expect(fakes.sync.indexBatch).toHaveBeenCalledOnce();
  });

  it("does not run a batch while the schema is not ready", async () => {
    fakes.schema.ensure.mockRejectedValue(new Error("no tables"));
    await expect(IndexBatchConsumer.handler()).rejects.toThrow("no tables");
    expect(fakes.sync.indexBatch).not.toHaveBeenCalled();
  });
});

describe("SchemaDropTrigger (TEMPORARY)", () => {
  it("drops the schema through the schema service", async () => {
    await SchemaDropTrigger.handler();
    expect(fakes.schema.drop).toHaveBeenCalledOnce();
  });

  it("fails when the drop fails, so Forge shows it", async () => {
    fakes.schema.drop.mockRejectedValue(new Error("drop failed"));
    await expect(SchemaDropTrigger.handler()).rejects.toThrow("drop failed");
  });
});

describe("SchemaMigrationTrigger", () => {
  it("makes sure the schema is applied on install, upgrade and every hour", async () => {
    await SchemaMigrationTrigger.handler();
    expect(fakes.schema.ensure).toHaveBeenCalledOnce();
  });

  it("fails when the schema cannot be applied, so Forge shows it", async () => {
    fakes.schema.ensure.mockRejectedValue(new Error("migration failed"));
    await expect(SchemaMigrationTrigger.handler()).rejects.toThrow("migration failed");
  });
});
