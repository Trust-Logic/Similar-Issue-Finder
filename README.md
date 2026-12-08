# Similar Issue Finder: Documents & Scans — OCR + Vector Search for Jira

> Codegeist project.

A Jira Forge app that makes **scans of documents attached to issues** searchable: invoices, contracts, forms, certificates, photos of printed pages, and screenshots too (a screenshot is just another image of text). It reads the text of every attached PNG, JPEG or PDF, so an issue can be found by what is written inside its documents. It does three things:

1. **Similar documents** – finds images in _other_ issues that show the same page or screen, a crop of it, or the same text or error message.
2. **Document search** – a global page that finds documents and screenshots by typed words, or by uploading a scan or a screenshot. The same words are also searched in the summary and description of issues, and a match there ranks higher.
3. **An AI/OCR index for Rovo and MCP** – Rovo can open the attachment of one issue it is looking at, but it has no index of the text inside documents and scans, so it cannot search them across the issues of a site. The same search is available to Rovo agents and other MCP clients as two tools, and that adds the missing index to what Rovo can find (see [Rovo](#rovo-agent-skills-mcp)).

Everything runs inside Forge: OCR (`tesseract.js`), sentence embeddings (`all-MiniLM-L6-v2` via ONNX), a cross-encoder that reranks the results of a text search (`ms-marco-MiniLM-L6-v2` via ONNX) and the storage/vector search (**Forge SQL + TiDB `VECTOR`** through `forge-sql-orm` and Drizzle).

## What it reads

- **Document scans and photos of printed pages** (invoices, contracts, forms, certificates, reports) and **screenshots**: any PNG, JPEG or **PDF** attachment up to 8 MB with **English** text. The first 5 pages of a PDF are read.
- It works best on clean, straight, readable text. A rough scan (skewed, blurred, noisy) is still read: in the automated test (`test/documents.ocr.test.ts`, a synthetic scan, not real customer data) 49 of 51 words of a page were found, and the scan was taken for the same page as the clean one.
- It does **not** read handwriting, other languages, or images without text. Of a PDF only the first 5 pages are read (`MAX_PDF_PAGES` in `ai-lib/src/pdf.ts`), and a PDF that cannot be opened (damaged or protected by a password) is indexed without text.
- The app is about **documents**: a screenshot is one more kind of image of text, and the app does not care whether an image is a scan, a photo, a screenshot or a PDF page.

## How it works

![Architecture](docs/architecture.svg)

### Indexing (background)

![Indexing an image](docs/uml/indexing.svg)

`avi:jira:created:issue` / `avi:jira:updated:issue` → `onIssueEvent` puts the issue key on the `index-queue` → `indexConsumer` (`IndexerService`, `src/services/IndexerService.ts`):

1. Lists the issue's PNG, JPEG and PDF attachments (≤ 8 MB) and skips the ones already indexed.
2. Runs **OCR** (Tesseract, English) on the new images.
3. Keeps word-like tokens, the lines that look like an **error message**, and the full text.
4. Computes a **384-dim MiniLM embedding** of the whole text and of its four quarters (so a small crop can still match the page that contains it).
5. Stores everything in two tables (see [Data model](#data-model)). Inserts are idempotent (unique key on the attachment id).

**PDF.** A PDF goes through the same path as an image, so nothing after the OCR knows the difference. In the sidecar (`ai-lib/src/pdf.ts`) the first 5 pages are drawn as 150 dpi PNG images by PDFium (WebAssembly, `@hyzyla/pdfium/inline`, so no native library and no file to lose in the bundle), and Tesseract reads each page; the pages are joined with a blank line. The same way reads a PDF made of text, a PDF that is only a scan and a PDF of both. A page of a huge format is scaled down to 2400 pixels on its longer side; a PDF that cannot be opened gives an empty text instead of failing the whole group.

### Catching up (hourly)

![Hourly catch-up](docs/uml/catchup.svg)

Issue events can be missed (the app was installed later, a function failed), so an hourly **scheduled trigger** (`onSchedule`) makes sure every image of the look-back window ends up in the index (`SyncService`, `src/services/SyncService.ts`):

1. `onSchedule` pushes a message to the `discover-queue`.
2. `discoverConsumer` searches Jira (`updated >= <window start> AND attachments IS NOT EMPTY`, 100 issues per page, continuing itself through the queue for large sites), keeps the PNG, JPEG and PDF attachments (≤ 8 MB) of the window that are not in `image_index`, and **marks** them as rows of `index_task` (`INSERT IGNORE`, so a screenshot is never added twice).
3. If tasks are pending and no batch chain is running, it starts one on the `index-batch-queue`. `indexBatchConsumer` takes the **10 newest** tasks (`BATCH_SIZE`), indexes them (OCR + embeddings), deletes the finished tasks and, while tasks are left, queues the next batch with a **30 s delay** (`BATCH_DELAY_SECONDS`). The chain ends when no task is left.
4. An image that cannot be read is retried up to 3 times (`MAX_ATTEMPTS`); its row then stays, so the scan does not add it again. Only one batch runs at a time (queue `concurrency` limit 1), and a KVS heartbeat prevents a second chain while one is running.
5. An image attached to a new or changed issue is indexed at once by the issue event into the same index (`image_index`), so the scan skips it. If the scan had marked it before the event came, the event deletes that task, and a batch drops a task whose image is already indexed without reading it again. The issue event also sends the admin event when it indexed at least one new screenshot (not for an update without one), so the page shows it.

### Similar images (issue panel)

![Similar documents and search](docs/uml/search.svg)

`findSimilar` (`SimilarService`, `CandidateService`, `src/core/utils/textDiff.ts`):

- Every chunk vector of the issue's images is searched with `VEC_COSINE_DISTANCE` among the chunks of **other** issues (plus a whole-text nearest-neighbour safety net).
- Candidates are re-scored with the words: Jaccard overlap, containment of a crop in a larger text, shared word pairs, and shared error tokens → verdict `same` / `similar` / `different`.
- The best match per issue (max 3) is shown with removed/added words. You can jump to the issue in one click. Issues the user cannot see are dropped (the issue is loaded as the user).
- **No polling.** The panel asks `findSimilar` when it opens. When an image is indexed (by an issue event or by a batch of the hourly scan), `notifyIssuePanels` (`RelatedService`) sends an event `{ type: "issue" }` (no data) to the **signed channel of each issue the new image concerns**: its own issue, and every issue that has a screenshot it matches, found with the same vector search and the same rule as the panel (`isRelevantMatch`). So a panel that showed "no similar screenshots" updates when a matching screenshot appears in another issue, and the panels of unrelated issues are not disturbed. At most 25 issues are told per indexing. The panel then asks `findSimilar` again, which loads everything as the viewing user. The channel is `issue-index-<KEY>`; the token comes from `getRealtimeToken`, which gives one only to a user who can see the issue, and Forge delivers an event only to a subscription whose token has exactly the same claims (`{ scope: "issue", issueKey }`), so a token works for its own issue only. The match is computed from the new screenshot's side, so it can differ slightly from what the other panel's own search finds; the panel always has the last word.

### Search (global page)

`searchText` / `searchImage` (`SearchService`, `src/services/SearchService.ts`):

- **Text** – SQL `LIKE` on the stored OCR text + semantic search over the vectors, fused with **Reciprocal Rank Fusion**. Then a **cross-encoder rerank** (`ms-marco-MiniLM-L6-v2`, `rerank` in `ai-lib/src/index.ts`, used by `SearchService`) reads the query together with the OCR text of every candidate image and gives it a relevance logit (a text longer than about 500 tokens is read in windows and scores as its best window). Every image gets two labels from it. **`match`** (quality, from the raw logit; it is not a probability, so it is never shown as a percent): `strong` from 0, `possible` from −8 (`STRONG_RERANK`, `WEAK_RERANK`), `low` under −8; an image whose text contains the words is at least `possible`. **`share` / `confidence`** (order, no limit on the logit): the share of a document in a softmax over the logits of all candidates, and for the whole answer `clear` when the best one has at least 90% (`CLEAR_SHARE`), `contested` when the top is a toss-up (not set with fewer than two scored documents). The search page hides a `low` image (unrelated texts score about −10 to −11.5, while even a question put as a sentence ("Have we already paid for cloud hosting?") scores above −6); the Rovo action and the MCP tool ask for the weak matches too and get the labels with a `note` for the agent (nothing fits well / several documents are close), so a weak answer is explained instead of being cut. The limits are measured on the synthetic test corpus, not proven: they only choose a label, and should be recalibrated on real documents. For the rest, the rerank rank is added to the fusion with more weight than the other signals (`RRF_K_RERANK` 20 against 60), so the order mostly follows the fit. The rerank is only a refinement: if the model fails, the order of the text and vector search stays. A search by an image is not reranked. Then Jira is asked as the user with two JQL requests at the same time: the words in the **summary and description** (`summary ~ "…" OR description ~ "…"`), and `key in (<issues of the found screenshots>)`, which returns the data (summary, status) of those issues in one request instead of one request per issue. Jira leaves out issues the user cannot see; an issue it did not return is asked for one by one, so nothing is shown without that check. **Order:** found in Jira and on a screenshot first, then found in Jira only (no screenshot, badge _in summary or description_), then found on a screenshot only. A match in the text of the issue ranks higher than a match on a screenshot. If Jira fails, the screenshot results are still returned.
- **Image** – the uploaded scan or screenshot (≤ 6 MB) is OCR'd and matched exactly like an indexed image (whole text + quarters).

### Rovo (agent, skills, MCP)

**The app adds an AI/OCR index to the search of Rovo, and is a bridge between Rovo / MCP and the customer's data.** Scans and screenshots are pixels. Neither Jira search, nor Rovo search, nor the Atlassian MCP server has an OCR/AI index of the text inside images. A Rovo agent can open an attachment of one issue and read it itself, but only issue by issue: to find "1 480.00 USD" without an index it has to list the issues and open their attachments one after another (on a site with four issues, in a manual try, that took 20 steps of the agent), which grows with the number of issues and does not fit the limits of an agent on a large site.

The app reads and indexes the documents inside Forge once (OCR text, vectors, a rerank when searching), so a question to Rovo or to an MCP client is one call to the index instead of a walk through the issues, and the answer is the same ranked list the search page shows. The app offers this as tools. The split of work is the point:

- **Rovo or the MCP client brings the context**: what the user asks (an issue key, some words from a screen) and the conversation around it. It also words the final reply.
- **The app decides what comes out**: which documents match (the same thresholds and rules as the panel and the search page), which issues the user may see, how many are returned and which facts go with each (link, status, similarity, why it matches). The model does not get raw data to pick from, so it cannot show a weaker match or an issue the user cannot open, and it is told to add nothing that the tools did not return.

So an answer in the chat, in the issue panel and on the search page is the same result, whoever asks.

Who does what in one question ("is PROJ-1 a duplicate?"):

![Rovo and MCP: who does what](docs/uml/rovo.svg)

Mechanically this is an ordinary `action` (and `rovo:mcp` tool): there is no special Rovo feature behind it. The difference is how much the action does:

|                          | A typical action                                                | This app                                                                                                            |
| ------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| What it is               | A thin wrapper over an API (Jira, a third party): fetch records | The search itself, over data the app builds (OCR text and vectors in Forge SQL)                                     |
| What it returns          | Raw records; the model filters, compares and ranks them         | The final ranked list; the model only words it                                                                      |
| Who decides what matches | The model, by its prompt, so it varies from run to run          | Code with fixed thresholds, covered by tests, the same as in the panel                                              |
| Who enforces permissions | Often the prompt ("do not show private issues")                 | Code: every issue is loaded as the asking user, and one they cannot see is dropped before the model sees it         |
| Work a model cannot do   | None needed                                                     | OCR of pixels, embeddings, cosine search and a rerank over an index of all documents, which a prompt cannot replace |

Four modules of `manifest.yml` work together. The two **actions** (`action`) are the one piece of code; the agent, the skills and the MCP server are ways to reach them.

```
rovo:agent  ──uses──▶  rovo:skill (instructions)  ──depend on──▶  action (code, RovoService)
rovo:mcp    ──────────────────────────exposes as tools──────────▶  action
```

**Actions** (`RovoService`, `src/services/RovoService.ts`). They answer with issues, not images: a Rovo answer is text, so every issue comes as its key, a link, summary, status and why it matches.

| Action                  | Input      | What it returns                                                                                                                                                                                                                                              |
| ----------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `find-similar-issues`   | `issueKey` | The same search and rule as the issue panel (`SimilarService.findSimilarMatches`): up to 3 issues with the similarity, the verdict (same page / similar / same error text), the documents compared; also how many documents of the issue are not indexed yet |
| `search-issues-by-text` | `query`    | The same search as the global page (`searchByText`): the best image of each issue (or an issue found only by its summary or description), at most 10 issues, with the text found on it                                                                       |

Both only read (`actionVerb: GET`). Every issue is loaded as the user who asks, so issues the user cannot see never appear, and a failure comes back as a short message with no details (they are in the log). The text search embeds the query, so it runs in its own function, apart from the one that only reads the index.

**Agent** (`rovo:agent`, key `finder-agent`). Answers in the Rovo chat. Its prompt only sets the role and tone; it lists the two actions, the two skills and some conversation starters. An **Ask Rovo** button (`static/ui/src/AskRovo.tsx`) at the top of the issue panel, the search page and the admin page opens the chat with this agent (`rovo.open` of `@forge/bridge`): in the issue panel with a ready question about the issue, on the search and admin pages with an empty prompt. It is shown only when Rovo is enabled for the site (`rovo.isEnabled`) and the page can open the chat.

**Skills** (`rovo:skill`, in preview). A skill is a directory with a `SKILL.md` (a short frontmatter with `name` and `description`, then instructions). The agent chooses a skill by its description, so there is nothing to call by name. Skills add no scopes.

| Skill               | File                                | What it holds                                                                                                                                                                                        |
| ------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `find-similar-docs` | `skills/find-similar-docs/SKILL.md` | Which action to use (by an issue key or by words from a screen), how to answer, what to say when the answer is empty or incomplete, and what never to do (invent issues, call two issues duplicates) |
| `finder-help`       | `skills/finder-help/SKILL.md`       | The help: what the app does, where to use it, how to read a match, why a document may be missing (PNG, JPEG or PDF, 8 MB, English, look-back window), privacy                                        |

A skill that uses actions lists them in `dependencies.tools` and in `allowed-tools`. The help is plain text, so when behaviour changes (formats, limits, window) update it together with this README. `test/manifest.test.ts` checks that the manifest and the skills agree (names, descriptions, tools, the agent using them).

**MCP server** (`rovo:mcp`, in preview, one per app). It exposes the same two actions as MCP tools, so no extra code. `app.rovo` (tag, description, keywords) in `manifest.yml` is required with it and describes the app to Rovo.

- **Rovo Studio agents** can add the tools: Agent → Tools → Add tools → Connected apps.
- **Other MCP clients** (Claude, Cursor, …) are off by default. A site administrator first allows them in Atlassian Administration (Apps → Sites → the site → Connected apps). The client then connects to `https://mcp.atlassian.com/forge/<app id>`, where the id is the one in `app.id` of `manifest.yml` without `ari:cloud:ecosystem::app/`. For example: `claude mcp add --transport http similar-issue-finder https://mcp.atlassian.com/forge/<app id>`.
- The client signs in with OAuth and chooses the site; the tools run with that user's own permissions, so the visibility rule above holds. Only data of the site where the app is installed is reachable.

## Diagrams

The diagrams above are PlantUML (`docs/uml/*.puml`) rendered to SVG next to the sources; the architecture picture is Graphviz (`docs/architecture.dot`). After a change, render them again: `plantuml -tsvg docs/uml/*.puml` and `dot -Tsvg docs/architecture.dot -o docs/architecture.svg`.

![Components](docs/uml/components.svg)

| File              | Shows                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `components.puml` | Components: Jira, Custom UI, backend functions, queues, local engines, storage, realtime, Rovo               |
| `indexing.puml`   | Indexing an image attached to an issue, and the events sent afterwards                                       |
| `catchup.puml`    | The hourly scan: discover, index tasks, batches with a pause, errors and the "Stalled" status                |
| `layers.puml`     | The layers of the backend (controllers, services, repositories, Jira, KVS) and where the query observer sits |
| `search.puml`     | Similar documents in the issue panel, search by words and by image                                           |
| `realtime.puml`   | Signed channels: tokens, claims, events without data                                                         |
| `rovo.puml`       | Rovo agent and MCP: what Rovo does and what the app does                                                     |
| `data-model.puml` | The three Forge SQL tables                                                                                   |

## Architecture notes

The memory limits of Forge functions drive the layout. One bundle, several functions (`manifest.yml`). The functions that load the OCR or the models (`searchResolver`, `agentSearch`, `indexConsumer`, `indexBatchConsumer`) are set to the most memory Forge allows, 1024 MB (`runtime.memoryMB`; the default is 512 MB, and more memory also gives more CPU), and the panel and the light functions keep the default:

| Function             | Handler                     | Purpose                                                                                                                            |
| -------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `resolver`           | `index.handler`             | Issue panel: similar-document lookup. **Never loads the AI models.**                                                               |
| `searchResolver`     | `index.handlerSearch`       | Global page: embeddings + OCR of the query.                                                                                        |
| `agentFindSimilar`   | `index.handlerAgentSimilar` | Rovo action: similar issues of an issue (reads the index, no models).                                                              |
| `agentSearch`        | `index.handlerAgentSearch`  | Rovo action: search by words (embeds the query and reranks, so the models are loaded).                                             |
| `adminResolver`      | `index.handlerAdmin`        | Admin / configure page: reads and saves the settings.                                                                              |
| `onIssueEvent`       | `index.handlerIssueEvent`   | Light trigger, only enqueues the issue.                                                                                            |
| `indexConsumer`      | `index.handlerIndexQueue`   | OCR + embeddings, writes the index (300 s timeout).                                                                                |
| `onSchedule`         | `index.handlerSchedule`     | Hourly scheduled trigger: puts a scan on the `discover-queue`.                                                                     |
| `discoverConsumer`   | `index.handlerDiscover`     | Finds the images that are not indexed and marks them as `index_task` rows.                                                         |
| `indexBatchConsumer` | `index.handlerIndexBatch`   | Indexes one batch of tasks, then queues the next batch after a pause.                                                              |
| `runSchemaMigration` | `index.handlerMigration`    | Applies migrations on app install/upgrade, and every hour (a scheduled trigger), so a migration that failed is repeated by itself. |
| `runSlowQueryReport` | `index.runSlowQuery`        | Daily scheduled trigger: prints the slow SQL queries of the last day to the logs (see Observability).                              |

**Schema migrations and the first start.** The event `avi:forge:installed:app` can come with a delay, so a page opened right after the installation may find no tables. The version of the applied schema is kept in KVS (`schema_version`, compared with `MIGRATION_VERSION`, the number of steps in `src/database/migration/index.ts`, which rises by itself when a step is added). `SchemaService` makes sure the schema is the latest before the database is used: every resolver (`ActualResolver`), the Rovo actions and the queue consumers check it first, and if KVS says the schema is old, the migrations are applied right there (they only do what is missing, and calls at the same time apply them once). The same function runs on install and upgrade and in an hourly scheduled trigger, so a migration that failed is repeated. While the migration cannot be applied yet, a resolver answers `{ installing: true }`, and `call()` (`static/ui/src/api.ts`) waits 4 seconds and asks again, up to about two minutes; the pages show the note "The app is being installed" with a spinner (`InstallingNote`) and then the result. A Rovo action answers that the app is still being installed. This wait exists only while the app is not ready: afterwards every call is one request.

**Observability (slow queries).** The vector search is the most expensive SQL of the app, so it is timed with `forge-sql-orm` (`executeWithMetadata`, wrapped by `withDbMetrics` in `src/database/DbObserver.ts`). It wraps exactly the code that runs vector queries: the text search, the image search, the similar-issues search (panel and Rovo action) and the notification of the panels after an indexing. If the SQL of one run takes more than **2 s** in total, the log gets a warning with the database time and the response size, and the **execution plan of every query** (`EXPLAIN ANALYZE`); between **1 and 2 s** it gets a short debug line. Nothing is stored, and the page never sees it. In addition a **daily scheduled trigger** (`runSlowQueryReport`, `SlowQueryTrigger`) prints the slow queries of the last 24 hours that TiDB recorded (`slowQuerySchedulerTrigger`, queries over 3 s). Both are read in the Forge logs of the app (`forge logs`).

Other details:

- **AI sidecar (`ai-lib/`)** – the native ONNX runtime, the Tesseract worker script and the models cannot go through the Forge bundler. They are built separately with Vite/esbuild and shipped via `app.package.extraFiles` (`models/**`, `ocr-data/**`, `ai-lib/dist/**`). `AiService` (`src/services/AiService.ts`) loads the sidecar lazily with a dynamic `import()`.
- The OCR worker lives only for one `recognizeTexts` call, so its memory is freed before the next step.
- Runtime is `nodejs24.x` on `arm64`.

## Data model

![Data model](docs/uml/data-model.svg)

Defined with Drizzle in `src/database/entities/schema.ts`, migrations in `src/database/migration/`. The queries are in the repositories (`src/database/*Repository.ts`) and `VectorQueries.ts`.

| Table         | Columns                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image_index` | `id` (random UUID), `attachment_id` (unique), `issue_key`, `filename`, `tokens`, `error_tokens`, `full_text` (nullable), `embedding VECTOR(384)`, `created_at` (indexed)        |
| `index_task`  | `id` (random UUID), `attachment_id` (unique), `issue_key`, `filename`, `attempts`, `created_at` (indexed)                                                                       |
| `image_chunk` | `id` (random UUID), `attachment_id`, `issue_key`, `part` (0 = whole text, 1–4 = quarters), `embedding VECTOR(384)`, `created_at` (indexed); unique on (`attachment_id`, `part`) |

There is a single migration, `v1`, that creates the three tables with their indexes. The primary keys are random UUIDs (`VARBINARY(16)`), not `AUTO_INCREMENT`, so there are no write hotspots in TiDB; `created_at` is the date of the attachment in Jira.

## Resolvers

| Function         | Resolver           | Description                                                                                      |
| ---------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| `resolver`       | `findSimilar`      | Similar images of the current issue's PNG, JPEG and PDF attachments                              |
| `resolver`       | `getRealtimeToken` | Subscribe-only token for the channel of the current issue; only for a user who can see the issue |
| `resolver`       | `scanIssue`        | Queue the current issue for (re)indexing                                                         |
| `searchResolver` | `searchText`       | `{ query }` (max 200 chars)                                                                      |
| `searchResolver` | `searchImage`      | `{ imageBase64 }` (max 6 MB)                                                                     |
| `adminResolver`  | `getSettings`      | `{ windowMonths, windowOptions }`                                                                |
| `adminResolver`  | `getProgress`      | Progress snapshot from `image_index` / `index_task`; Jira administrators only                    |
| `adminResolver`  | `startIndexing`    | Starts the scan now, like the hourly trigger; Jira administrators only                           |
| `adminResolver`  | `getRealtimeToken` | Subscribe-only token for the progress channel; Jira administrators only                          |
| `adminResolver`  | `saveSettings`     | `{ windowMonths }` (3, 6 or 9); Jira administrators only                                         |

## Project structure

```
manifest.yml            Forge modules, functions, SQL, extraFiles
src/                    layers, like Forge-Secure-Notes-for-Jira: controllers -> services -> database / jira / storage
  index.ts              only wires: the handlers of manifest.yml (resolvers, triggers, queue consumers, Rovo actions)
  bindings.ts           the list of classes the dependency injection (inversify) can give
  constants/            injection tokens, resolver and queue names, limits
  core/                 decorators (@resolver, @trigger, @exceptionHandler, withContainer), text matching (textDiff), error text, attachment filters
  controllers/          one class per resolver function (issue/, global/, admin/) and per trigger or queue consumer (triggers/)
  resolvers/            registers the controllers of a page (panel, search page, admin page)
  services/             the logic: Search, Similar, Indexer, Sync (hourly scan, batches), Candidate, Related, Progress, Settings, Schema, IssueEvents, Ai, Rovo
  database/             Drizzle schema (entities/), SQL migrations (migration/), repositories, vector queries, query-time observer (DbObserver)
  jira/                 JiraService: every call to the Jira REST API
  storage/              Forge KVS: settings, progress of the jobs, version of the schema
ai-lib/                 sidecar bundle: transformers.js (ONNX) + tesseract.js + PDFium (WebAssembly)
models/                 all-MiniLM-L6-v2 (embeddings) and ms-marco-MiniLM-L6-v2 (rerank), local, no network access at runtime
ocr-data/               eng.traineddata
skills/                 Rovo skills (SKILL.md): how to use the actions, the app help
docs/uml/               PlantUML diagrams (see Diagrams)
static/ui/               Custom UI (React + Atlaskit + Vite); public/ holds the app icon
```

## Prerequisites

- Node.js 24 and the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/) (`forge login`)
- A Jira Cloud site for development
- The model files in `models/all-MiniLM-L6-v2/` (including `onnx/model_quantized.onnx`) and `models/ms-marco-MiniLM-L6-v2/` (including `onnx/model_quantized.onnx`, 8-bit, about 23 MB), and `ocr-data/eng.traineddata`. PDF needs no file: the PDFium engine (`@hyzyla/pdfium`) is WebAssembly inside the sidecar bundle. All are committed to the repository. The models come from [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2) and [Xenova/ms-marco-MiniLM-L-6-v2](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2) if you need to re-download them.

## Setup and deploy

```bash
npm install

# register your own copy of the app (replaces app.id in manifest.yml)
forge register

# build the AI sidecar (arm64) + the Custom UI, then deploy
npm run deploy:dev
forge install -e development -p Jira
```

Separate steps if you need them:

```bash
npm run build:sidecar   # ai-lib: Vite bundle + OCR worker + onnxruntime arm64 binary
npm run build:ui        # static/ui
```

The schema migration runs automatically on install/upgrade. After installing, existing issues are indexed when they are created/updated, or click **Scan** in the issue panel.

## Local development

```bash
npm --prefix ai-lib install && npm --prefix ai-lib run build:tunnel   # sidecar for forge tunnel
npm --prefix static/ui install
npm --prefix static/ui run start                       # Custom UI on port 3099
forge tunnel
```

A **husky** pre-commit hook formats the staged files (oxfmt), then runs `oxlint` and `knip`; it is installed by `npm install`.

Tests (vitest): `npm test` runs all of them, `npm run test:coverage` also writes the coverage reports used by SonarCloud (`coverage/lcov.info`, `static/ui/coverage/lcov.info`). They need no Jira, Forge or network.

- **Backend** (`test/`): the Forge packages (`@forge/api`, `@forge/events`, `@forge/kvs`, `@forge/realtime`) and Forge SQL are replaced by test doubles (`test/helpers/db.ts` is a recording stand-in for `FORGE_SQL_ORM`). They cover the matching heuristics, settings, Jira calls, indexing, the hourly scan and batches, progress and realtime, search, and every controller, trigger and service (the layers are tested one by one, with hand-written fakes for what they depend on; `test/src/` mirrors `src/`), including the administrator checks. The vector search is checked against the SQL a real Drizzle builder generates (filter by `created_at` first, then `VEC_COSINE_DISTANCE`).
- **AI sidecar** (`test/ai.test.ts`, `test/aiLib*.test.ts`): the loader (`AiService`) runs against a fake sidecar bundle in a temporary directory, and `ai-lib/src/index.ts` against replaced `@huggingface/transformers` and `tesseract.js` (see `test/stubs/`, wired through `resolve.alias` and `paths`, so the sidecar's own `node_modules` are not needed). The sidecar's Vite configuration, including the onnxruntime inlining plugin, is tested too. The real models, the native ONNX runtime and the OCR worker are not run: that is only possible in a deployed function.
- **Documents with the real OCR** (`test/documents.ocr.test.ts`): a clean page (PNG, JPEG and PDF), a rough scan of it (skewed, blurred, noisy, also as the only content of a PDF page), a two-page and a seven-page PDF (only 5 pages are read) and an unrelated document (`test/fixtures/documents/`, rendered by `scripts/make-test-documents.sh`) go through the real Tesseract, MiniLM and the cross-encoder and then through the same match rules as the app (the rerank scores of the invoice and the contract for six queries must stay on the right side of the −8 floor). They check that the words are read, that search by words and by meaning finds the page (and not the other document), and that a scan is taken for the same page as the clean one. The sidecar is native, so a global setup (`test/helpers/buildSidecar.ts`) builds a copy for the machine in a temporary folder in tunnel mode (the Forge build in `ai-lib/dist` is for arm64 and is not touched), and the test uses it in a plain Node process (`test/helpers/sidecar.mjs`). It always runs, and needs `npm --prefix ai-lib install` first (CI does that before the tests).
- **A corpus of 20 documents through the whole search** (`test/corpus.search.test.ts`): 20 pages in `test/fixtures/corpus` (invoices, contracts, an NDA, a job offer, a CV, a lab report, a prescription, a boarding pass, a hotel booking, a bank statement, a utility bill, an insurance policy, a receipt, meeting minutes, three error screenshots; four of them rough scans, three of them PDF files), rendered by `scripts/make-test-corpus.py` and listed in `corpus.json`. The real `indexFiles` indexes them with the real Tesseract and MiniLM, and the real `searchByText` searches them with the real cross-encoder; only SQL (the `LIKE` and the vector distance, computed over the vectors the indexer produced), Jira and the sidecar process boundary (`test/helpers/realAi.ts`) are replaced. They check that the pages are read (recall of the words), that a query by words finds the page first as a text match, that a query with other words finds it by meaning, that the rerank leaves exactly the right page (a contract no longer shows up for a hosting invoice, nonsense finds nothing), that without the cross-encoder the same query shows more noise, and that an issue the user cannot open never appears.
- **Custom UI** (`static/ui/test/`): React Testing Library on jsdom with `@forge/bridge` replaced: the issue panel, the search page (text, paste, drop, file), the admin page, the progress (the first snapshot, and the state read again on every realtime event) and the entry point that picks the page of each Forge module.

Other scripts: `npm run format` / `format:check` (oxfmt), `npm run lint` / `lint:fix` (oxlint), `npm run knip` (unused code), `npm run check` (format, lint, type-check, knip and tests), `npm run forge:debug`.

## Tuning

The similarity logic is heuristic, not a calibrated classifier. Thresholds live in `src/core/utils/textDiff.ts` (`judge`, `SAME_ERROR_OVERLAP`, `CROP_*`), `src/services/SimilarService.ts` (`MAX_MATCHES`) and `src/services/SearchService.ts` (`MIN_SEMANTIC`, `MIN_IMAGE_SIMILARITY`). Diff defaults: `threshold = 30`, `tolerance = 2` px (max 10).

## Admin page

**Jira settings → Apps → Similar Issue Finder** (`jira:adminPage`, also the app's _Configure_ page) sets how far back documents and screenshots are looked at: **3 months (default)**, 6 or 9 months. Only attachments created within that period are indexed, and every search (similar documents, text and image search) looks only at rows whose `created_at` is inside it: the rows are filtered first (a CTE over `created_at`, which is indexed), and only then ranked with `VEC_COSINE_DISTANCE`. The text `LIKE` search uses the same filter. The setting is stored in Forge KVS (`@forge/kvs`, scope `storage:app`) and only Jira administrators can save it. Rows that fall out of the window are not deleted yet (a cleanup of older rows is planned), they are only ignored.

### Indexing progress (admin page)

![Realtime events](docs/uml/realtime.svg)

**Errors are shown, not only logged.** The scan and the batches run in the background, so a failure used to be visible only in `forge logs`. Now `discover` and `indexBatch` catch an exception, store it in KVS (`index_last_error_scan` / `index_last_error_batch`: job, time, message), notify the admin page and rethrow it, so Forge still marks the run as failed. The page shows it in red as **Last error** until a later run of the same job succeeds. A failed batch also ends the chain's heartbeat, so the status turns to **Stalled** at once.

**Stalled.** When tasks are waiting but no batch has reported for 10 minutes (it stopped or failed), the status is **Stalled** with a hint to press **Index now**, instead of a forever "Indexing".

**No SQL on the page.** When the failure is a failed SQL query, the page shows only "An SQL query failed": neither the query nor the database's answer is stored in KVS or returned by `getProgress`. Other failures (a Jira search, OCR, ...) show their message.

**Logs show the real reason.** Forge SQL errors only say "Unknown SQL execution error" and keep the cause in `cause.context.debug`, which a log prints as `[Object]`. `describeError` (`src/core/utils/errorUtils.ts`) adds the error code, the debug field and the query to the log (never to the page); it is used for the logs of the batches, the scan and the issue indexing.

The **Index now** button starts the same scan as the hourly trigger (`startIndexing`, administrators only), so nobody has to wait for the next hour; the progress below then updates with the events of the job.

The admin page shows the progress of the catch-up job: **indexed** (images of the window in `image_index`), **waiting** and **failed** (`index_task`), as a progress bar and a status (Scanning / Indexing / Up to date).

- The page loads a **snapshot from the tables** at once (`getProgress`), so it is right even when no event arrives.
- The jobs (`discoverConsumer`, `indexBatchConsumer`) send a `{ type: "admin" }` event with **`@forge/realtime`** (`publishGlobal`, in `ProgressService`) when a scan starts and ends and after every batch. The event carries **no data**, it only says that the state changed; the page subscribes with `realtime.subscribeGlobal`, and on the event it asks `getProgress` for the state again.
- **Signed channel, administrators only.** Subscribing needs a token, and `getRealtimeToken` issues one (subscribe-only, short-lived, renewed by the page before it expires) only to a caller with the Jira `ADMINISTER` permission. The jobs publish with a publish-only token. Forge delivers an event only when the claims of the publisher's token and of the subscriber's token match exactly, so both are signed with the same claims (`{ scope: "admin" }`, one constant in `ProgressService`). The event holds nothing anyway, and the state itself comes from `getProgress`, which is for administrators only.
- There is **no polling**: the page reads the state at first and again on every event. The jobs send an event when a scan starts and ends and after every batch, so it arrives during the progress. The label next to the status says whether it is _Live_ (an event has arrived), _Connected_ (subscribed, nothing yet) or _Not connected_ (no token or no subscription; reload the page). In the job logs, `Notified the admin page: nobody was listening` means no page was subscribed at that moment (Forge gives no event id then): normal while the page is closed.

## Permissions (scopes)

What is processed and stored, and for how long, is described in the [Privacy Policy](PRIVACY.md).

Declared in `manifest.yml` under `permissions.scopes`. The app only **reads** Jira (it has no write scope and never changes an issue, adds a link or a comment). It asks for nothing else, and no data leaves Atlassian (no `external` egress).

| Scope                  | Why it is needed                                                                                                                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read:jira-work`       | Reads the issue data through the Jira REST API: the list of attachments (`fields=attachment`) to index and show, the summary and status of a matched issue (loaded as the viewing user, so issues they cannot see are dropped) and the `mypermissions` check that only Jira administrators can save settings. |
| `read:attachment:jira` | Downloads the content of image and PDF attachments (PNG, JPEG, PDF) (`/attachment/content/{id}`): as the app for background OCR indexing, and as the user for anything shown in the panel, so Jira enforces permissions.                                                                                      |
| `storage:app`          | Forge key-value storage (`@forge/kvs`) for the admin setting (look-back window). The OCR text and vectors are stored in Forge SQL, which needs no scope.                                                                                                                                                      |

## Limitations

- Only PNG, JPEG and PDF attachments up to 8 MB are indexed (scans of documents, screenshots and PDF files, 5 pages of a PDF at most); OCR is English only, and works best on clean, straight text.
- OCR and the embedding model are CPU-only, so indexing is slow for many large images (hence the queue).
- Search quality depends on how much readable text a scan or screenshot has; purely graphical images and handwriting are not matched.
- The search page hides a page found only by meaning when the cross-encoder scores it under −8 (`low`). A very short, loosely worded question can score just under that ("have we paid for hosting" scored −8.2 against the invoice), and is then not shown there; adding a word of the page ("hosting bill") finds it. Rovo and MCP get such a page, labelled `low`.

## Built with

[forge-sql-orm](https://github.com/forge-sql-orm/forge-sql-orm) (Drizzle + Forge SQL, `vecCosineDistance`, `applySchemaMigrations`).

## License

APACHE 2.0
