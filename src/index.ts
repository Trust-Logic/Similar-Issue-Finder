// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import Resolver from "@forge/resolver";
import { APP_BINDINGS } from "./bindings";
import { FORGE_INJECTION_TOKENS } from "./constants";
import {
  DiscoverConsumer,
  IndexBatchConsumer,
  IndexQueueConsumer,
  IssueEventTrigger,
  ScheduleTrigger,
  SchemaDropTrigger,
  SchemaMigrationTrigger,
  SlowQueryTrigger,
} from "./controllers";
import { withContainer } from "./core/decorators";
import { admin, global, issue } from "./resolvers";
import type { RovoService } from "./services";

// Several Forge functions share this bundle so that their memory stays separate (see manifest.yml):
// the issue panel never loads the AI models, the global page and the indexing do.
const issueResolver = new Resolver();
const globalResolver = new Resolver();
const adminResolver = new Resolver();

issue(issueResolver);
global(globalResolver);
admin(adminResolver);

export const handler = issueResolver.getDefinitions();
export const handlerSearch = globalResolver.getDefinitions();
export const handlerAdmin = adminResolver.getDefinitions();

// Rovo agent actions (see RovoService). Searching by text loads the models, so it has its own
// function; finding similar issues only reads the index.
export const handlerAgentSimilar = withContainer(...APP_BINDINGS)(
  (container, payload: { issueKey?: string }) =>
    container.get<RovoService>(FORGE_INJECTION_TOKENS.RovoService).findSimilarIssues(payload),
);
export const handlerAgentSearch = withContainer(...APP_BINDINGS)(
  (container, payload: { query?: string }) =>
    container.get<RovoService>(FORGE_INJECTION_TOKENS.RovoService).searchIssuesByText(payload),
);

// Background indexing: separate Forge functions, so the models never share memory with a resolver.
export const handlerIssueEvent = async (event: { issue?: { key?: string } }) =>
  IssueEventTrigger.handler(event);
export const handlerIndexQueue = async (event: { body: { issueKey?: string } }) =>
  IndexQueueConsumer.handler(event);
export const handlerSchedule = async () => ScheduleTrigger.handler();
export const handlerDiscover = async (event: { body: { pageToken?: string } }) =>
  DiscoverConsumer.handler(event);
export const handlerIndexBatch = async () => IndexBatchConsumer.handler();

// On install and upgrade, and every hour: applies the migrations unless KVS says they are applied.
export const runSlowQuery = async () => SlowQueryTrigger.handler();

export const handlerMigration = async () => SchemaMigrationTrigger.handler();

// TEMPORARY web trigger (manifest.yml `drop-schema-migration`): drops the database (never in
// production). To be removed when there is a production version.
export const handlerDropMigrations = async () => SchemaDropTrigger.handler();
