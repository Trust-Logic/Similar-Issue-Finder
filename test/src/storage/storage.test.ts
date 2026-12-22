import { beforeEach, describe, expect, it, vi } from "vitest";

const kvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn() }));
vi.mock("@forge/kvs", () => ({ kvs }));

import { ProgressStorage, SchemaVersionStorage, SettingsStorage } from "../../../src/storage";

beforeEach(() => {
  kvs.get.mockReset().mockResolvedValue(undefined);
  kvs.set.mockReset();
  kvs.delete.mockReset();
});

describe("SettingsStorage", () => {
  it("reads the window as a number and stores it", async () => {
    kvs.get.mockResolvedValue("6");
    const storage = new SettingsStorage();
    expect(await storage.getWindowMonths()).toBe(6);
    await storage.setWindowMonths(9);
    expect(kvs.set).toHaveBeenCalledWith("index_window_months", 9);
  });
});

describe("SchemaVersionStorage", () => {
  it("reads the version as a number and stores it", async () => {
    kvs.get.mockResolvedValue("2");
    const storage = new SchemaVersionStorage();
    expect(await storage.getVersion()).toBe(2);
    await storage.setVersion(3);
    expect(kvs.set).toHaveBeenCalledWith("schema_version", 3);
  });

  it("reads NaN when nothing is stored", async () => {
    expect(await new SchemaVersionStorage().getVersion()).toBeNaN();
  });

  it("forgets the version (TEMPORARY, with the drop web trigger)", async () => {
    await new SchemaVersionStorage().clearVersion();
    expect(kvs.delete).toHaveBeenCalledWith("schema_version");
  });
});

describe("ProgressStorage", () => {
  const storage = new ProgressStorage();

  it("keeps the scan mark", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    await storage.markScan();
    expect(kvs.set).toHaveBeenCalledWith("index_scan", 1000);
    await storage.getScanStamp();
    expect(kvs.get).toHaveBeenCalledWith("index_scan");
    await storage.clearScan();
    expect(kvs.delete).toHaveBeenCalledWith("index_scan");
  });

  it("keeps the heartbeat of the batch chain", async () => {
    vi.spyOn(Date, "now").mockReturnValue(2000);
    await storage.markChain();
    expect(kvs.set).toHaveBeenCalledWith("index_batch_chain", 2000);
    await storage.getChainStamp();
    expect(kvs.get).toHaveBeenCalledWith("index_batch_chain");
    await storage.clearChain();
    expect(kvs.delete).toHaveBeenCalledWith("index_batch_chain");
  });

  it("keeps the last error of every job", async () => {
    const error = { job: "batch" as const, at: "2026-01-01T00:00:00Z", message: "x" };
    await storage.setError(error);
    expect(kvs.set).toHaveBeenCalledWith("index_last_error_batch", error);
    await storage.getError("scan");
    expect(kvs.get).toHaveBeenCalledWith("index_last_error_scan");
    await storage.clearError("scan");
    expect(kvs.delete).toHaveBeenCalledWith("index_last_error_scan");
  });
});
