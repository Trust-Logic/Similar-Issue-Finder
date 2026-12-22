// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import { kvs } from "@forge/kvs";
import { injectable } from "inversify";

const VERSION_KEY = "schema_version";

/** The version of the database schema that was applied (KVS). */
@injectable()
export class SchemaVersionStorage {
  async getVersion(): Promise<number> {
    return Number(await kvs.get<number | string>(VERSION_KEY));
  }

  async setVersion(version: number): Promise<void> {
    await kvs.set(VERSION_KEY, version);
  }

  /** TEMPORARY, with the drop web trigger: forgets the version, so the next call applies the schema again. */
  async clearVersion(): Promise<void> {
    await kvs.delete(VERSION_KEY);
  }
}
