// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import { applySchemaMigrations, dropSchemaMigrations } from "forge-sql-orm";
import { inject, injectable } from "inversify";
import { FORGE_INJECTION_TOKENS } from "../constants";
import migration, { MIGRATION_VERSION } from "../database/migration";
import { SchemaVersionStorage } from "../storage";

/**
 * The event `avi:forge:installed:app` can come late, so the first calls to the app may find no
 * tables. The version of the schema that was applied is kept in KVS, and every entry point of the
 * app that reads the database first makes sure that it is the latest one: if it is not, the
 * migrations are applied right there (they only do what is still missing, so it is safe to repeat).
 * While that does not work yet, a resolver answers INSTALLING and the page shows a spinner.
 */

/** What a resolver answers while the app is being installed; the page keeps a spinner and asks again. */
export const INSTALLING = { installing: true } as const;

let known = false;
let applying: Promise<void> | null = null;

@injectable()
export class SchemaService {
  constructor(
    @inject(FORGE_INJECTION_TOKENS.SchemaVersionStorage)
    private readonly storage: SchemaVersionStorage,
  ) {}

  /** Applies the migrations when KVS does not say that the schema is the latest. Throws if that fails. */
  ensure(): Promise<void> {
    if (known) return Promise.resolve();
    applying ??= (async () => {
      if ((await this.storage.getVersion()) !== MIGRATION_VERSION) {
        const response = await applySchemaMigrations(migration);
        // forge-sql-orm reports a failed migration as a 500 response, it does not throw
        if (response.statusCode !== 200) {
          throw new Error(`The schema migration failed (${response.statusCode}): ${response.body}`);
        }
        await this.storage.setVersion(MIGRATION_VERSION);
      }
      known = true;
    })().finally(() => {
      applying = null;
    });
    return applying;
  }

  /**
   * TEMPORARY, for the drop web trigger (to be removed with it): drops every table and the
   * migration history, and forgets the schema version, so the next call applies the schema again.
   * forge-sql-orm refuses to drop in PRODUCTION (it answers with an error status).
   */
  async drop(): Promise<void> {
    const response = await dropSchemaMigrations();
    console.warn(`The schema drop answered ${response.statusCode}: ${response.body}`);
    if (response.statusCode !== 200) return;
    known = false;
    await this.storage.clearVersion();
  }

  /** The schema is ready (it was made ready just now, if need be). False while the install is not done. */
  async isReady(): Promise<boolean> {
    try {
      await this.ensure();
      return true;
    } catch (e) {
      console.warn("The schema is not ready yet:", e instanceof Error ? e.message : e);
      return false;
    }
  }
}
