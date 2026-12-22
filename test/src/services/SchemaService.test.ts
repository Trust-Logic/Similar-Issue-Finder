import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  kvsGet: vi.fn(),
  kvsSet: vi.fn(),
  applySchemaMigrations: vi.fn(),
}));
vi.mock("@forge/kvs", () => ({
  kvs: { get: mocks.kvsGet, set: mocks.kvsSet },
}));
vi.mock("forge-sql-orm", () => ({
  applySchemaMigrations: mocks.applySchemaMigrations,
}));

import migration, { MIGRATION_VERSION } from "../../../src/database/migration";

const ok = { statusCode: 200, body: "Migrations successfully executed" };
const failed = { statusCode: 500, body: "Table already exists" };

/** The module keeps what it knows between calls, so every test loads a fresh one. */
const fresh = async () => {
  vi.resetModules();
  const { SchemaService, INSTALLING } = await import("../../../src/services/SchemaService");
  const { SchemaVersionStorage } = await import("../../../src/storage");
  const service = new SchemaService(new SchemaVersionStorage());
  return {
    ensureSchema: () => service.ensure(),
    schemaReady: () => service.isReady(),
    INSTALLING,
  };
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("the version of the schema", () => {
  it("is the number of steps, so a new migration raises it by itself", async () => {
    expect(MIGRATION_VERSION).toBeGreaterThanOrEqual(1);
    const enqueued: string[] = [];
    const runner = {
      enqueue(name: string) {
        enqueued.push(name);
        return runner;
      },
    };
    await migration(runner as never);
    expect(enqueued.length).toBeGreaterThanOrEqual(MIGRATION_VERSION);
  });
});

describe("SchemaService.ensure", () => {
  it("applies the migrations and notes the version in KVS when the schema is not the latest", async () => {
    mocks.kvsGet.mockResolvedValue(undefined);
    mocks.applySchemaMigrations.mockResolvedValue(ok);
    const { ensureSchema } = await fresh();
    await ensureSchema();
    expect(mocks.applySchemaMigrations).toHaveBeenCalledOnce();
    expect(mocks.applySchemaMigrations).toHaveBeenCalledWith(expect.any(Function));
    expect(mocks.kvsSet).toHaveBeenCalledWith("schema_version", MIGRATION_VERSION);
  });

  it("applies them again when KVS has an older version", async () => {
    mocks.kvsGet.mockResolvedValue(MIGRATION_VERSION - 1);
    mocks.applySchemaMigrations.mockResolvedValue(ok);
    const { ensureSchema } = await fresh();
    await ensureSchema();
    expect(mocks.applySchemaMigrations).toHaveBeenCalledOnce();
  });

  it("does nothing when KVS says the schema is the latest", async () => {
    mocks.kvsGet.mockResolvedValue(MIGRATION_VERSION);
    const { ensureSchema } = await fresh();
    await ensureSchema();
    expect(mocks.applySchemaMigrations).not.toHaveBeenCalled();
    expect(mocks.kvsSet).not.toHaveBeenCalled();
  });

  it("reads the version as a number, whatever KVS keeps", async () => {
    mocks.kvsGet.mockResolvedValue(String(MIGRATION_VERSION));
    const { ensureSchema } = await fresh();
    await ensureSchema();
    expect(mocks.applySchemaMigrations).not.toHaveBeenCalled();
  });

  it("does not ask KVS again once it knows the schema is the latest", async () => {
    mocks.kvsGet.mockResolvedValue(MIGRATION_VERSION);
    const { ensureSchema } = await fresh();
    await ensureSchema();
    await ensureSchema();
    await ensureSchema();
    expect(mocks.kvsGet).toHaveBeenCalledOnce();
  });

  it("fails, and does not note the version, when forge-sql-orm answers with an error (it does not throw)", async () => {
    mocks.kvsGet.mockResolvedValue(undefined);
    mocks.applySchemaMigrations.mockResolvedValue(failed);
    const { ensureSchema } = await fresh();
    await expect(ensureSchema()).rejects.toThrow("The schema migration failed (500)");
    expect(mocks.kvsSet).not.toHaveBeenCalled();
  });

  it("tries again on the next call after a failure", async () => {
    mocks.kvsGet.mockResolvedValue(undefined);
    mocks.applySchemaMigrations.mockResolvedValueOnce(failed).mockResolvedValueOnce(ok);
    const { ensureSchema } = await fresh();
    await expect(ensureSchema()).rejects.toThrow();
    await ensureSchema();
    expect(mocks.applySchemaMigrations).toHaveBeenCalledTimes(2);
    expect(mocks.kvsSet).toHaveBeenCalledOnce();
  });

  it("passes on an error that is thrown", async () => {
    mocks.kvsGet.mockRejectedValue(new Error("KVS is down"));
    const { ensureSchema } = await fresh();
    await expect(ensureSchema()).rejects.toThrow("KVS is down");
  });

  it("applies the migrations once when many calls come at the same time", async () => {
    mocks.kvsGet.mockResolvedValue(undefined);
    mocks.applySchemaMigrations.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(ok), 5)),
    );
    const { ensureSchema } = await fresh();
    await Promise.all([ensureSchema(), ensureSchema(), ensureSchema()]);
    expect(mocks.applySchemaMigrations).toHaveBeenCalledOnce();
  });
});

describe("INSTALLING", () => {
  it("is the marker the pages wait on", async () => {
    expect((await fresh()).INSTALLING).toEqual({ installing: true });
  });
});

describe("SchemaService.isReady", () => {
  it("is true when the schema is the latest", async () => {
    mocks.kvsGet.mockResolvedValue(MIGRATION_VERSION);
    const { schemaReady } = await fresh();
    expect(await schemaReady()).toBe(true);
  });

  it("is false, and does not throw, while the schema cannot be applied", async () => {
    mocks.kvsGet.mockResolvedValue(undefined);
    mocks.applySchemaMigrations.mockResolvedValue(failed);
    const { schemaReady } = await fresh();
    expect(await schemaReady()).toBe(false);
  });
});
