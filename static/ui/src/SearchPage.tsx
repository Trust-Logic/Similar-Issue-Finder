// SPDX-FileCopyrightText: 2026 Vasyl Zakharchenko
// SPDX-License-Identifier: APACHE 2.0

import React, { useEffect, useRef, useState } from "react";
import Button from "@atlaskit/button/new";
import Textfield from "@atlaskit/textfield";
import Lozenge from "@atlaskit/lozenge";
import { Box, Inline, Stack } from "@atlaskit/primitives/compiled";
import { router } from "@forge/bridge";
import { call } from "./api";
import Heading from "@atlaskit/heading";
import { token } from "@atlaskit/tokens";
import { AskRovo } from "./AskRovo";
import { InstallingNote, Muted, Note, ResultBox } from "./ui";

interface SearchResult {
  attachmentId: string;
  issueKey: string;
  summary: string;
  status: string;
  filename: string;
  similarity: number | null;
  textMatch: boolean;
  issueTextMatch: boolean;
  snippet: string;
  verdict?: "same" | "similar" | "different";
  /** How well the document fits the query (cross-encoder); not set for an image search. */
  match?: "strong" | "possible" | "low";
}

interface SearchResponse {
  results: SearchResult[];
  /** `contested`: the top documents are close to each other. */
  confidence?: "clear" | "contested";
  recognizedWords?: number;
}

const MATCH_LABEL = {
  strong: { text: "strong match", appearance: "success" },
  possible: { text: "possible match", appearance: "moved" },
  low: { text: "weak match", appearance: "default" },
} as const;

const MAX_SIDE = 2000;
const percent = (v: number) => `${Math.round(v * 100)}%`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Downscales the scan or screenshot and re-encodes it as JPEG so it fits into a resolver call. */
async function toJpegBase64(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is not available");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.88).split(",")[1];
}

/**
 * The preview is a `blob:` address that the browser made for the file the user chose. Anything
 * else (a text that is not such an address) is never put into the page.
 */
const previewSource = (url: string | undefined): string | undefined =>
  url !== undefined && /^blob:[\w.:/-]+$/i.test(url) ? url : undefined;

const Snippet = ({ text, words }: { text: string; words: string[] }) => {
  const valid = words.filter((w) => w.length > 1);
  if (valid.length === 0) return <>{text}</>;
  const escaped = valid.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const parts = text.split(new RegExp(`(${escaped.join("|")})`, "gi"));
  return (
    <>
      {parts.map((part, i) =>
        valid.some((w) => w.toLowerCase() === part.toLowerCase()) ? (
          <mark
            key={i}
            style={{
              backgroundColor: token("color.background.accent.yellow.subtler"),
              color: "inherit",
            }}
          >
            {part}
          </mark>
        ) : (
          <React.Fragment key={i}>{part}</React.Fragment>
        ),
      )}
    </>
  );
};

const ResultCard = ({ result, words }: { result: SearchResult; words: string[] }) => (
  <ResultBox
    good={result.verdict === "same" || result.textMatch}
    title={`${result.issueKey} · ${result.summary}`}
  >
    <Stack space="space.075">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        {result.filename && <Muted>{result.filename}</Muted>}
        {result.status && <Lozenge>{result.status}</Lozenge>}
        {result.match && (
          <Lozenge appearance={MATCH_LABEL[result.match].appearance}>
            {MATCH_LABEL[result.match].text}
          </Lozenge>
        )}
        {result.textMatch && <Lozenge appearance="success">text match</Lozenge>}
        {result.issueTextMatch && <Lozenge appearance="success">in summary or description</Lozenge>}
        {result.similarity !== null && (
          <Lozenge appearance="inprogress">{percent(result.similarity)} semantic</Lozenge>
        )}
        {result.verdict === "same" && <Lozenge appearance="success">same page</Lozenge>}
      </Inline>
      {result.snippet && (
        <span style={{ fontSize: 13 }}>
          <Snippet text={result.snippet} words={words} />
        </span>
      )}
      <Inline>
        <Button appearance="subtle" onClick={() => router.navigate(`/browse/${result.issueKey}`)}>
          Open {result.issueKey}
        </Button>
      </Inline>
    </Stack>
  </ResultBox>
);

export const SearchPage = () => {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [response, setResponse] = useState<SearchResponse>();
  const [mode, setMode] = useState<"text" | "image">();
  const [preview, setPreview] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);

  // the browser keeps a file for every address it made: release it when the preview changes
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );

  const run = async (kind: "text" | "image", request: () => Promise<SearchResponse>) => {
    setBusy(true);
    setError(undefined);
    setMode(kind);
    try {
      setResponse(await request());
    } catch (e) {
      setError(message(e));
      setResponse(undefined);
    } finally {
      setBusy(false);
    }
  };

  const searchText = () => {
    const text = query.trim();
    if (!text) return;
    setPreview(undefined);
    void run("text", () => call<SearchResponse>("searchText", { query: text }));
  };

  const searchImage = (file: Blob) => {
    setPreview(URL.createObjectURL(file));
    void run("image", async () =>
      call<SearchResponse>("searchImage", {
        imageBase64: await toJpegBase64(file),
      }),
    );
  };

  // Ctrl+V of a scan or screenshot anywhere on the page searches by it.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const file = [...(event.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
      if (file) {
        event.preventDefault();
        searchImage(file);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  });

  const words = mode === "text" ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];

  return (
    <Box padding="space.200">
      <Stack space="space.200">
        <Stack space="space.050">
          <Inline spread="space-between" alignBlock="center">
            <Heading size="large">Similar Issue Finder</Heading>
            <AskRovo />
          </Inline>
          <Muted>
            Search the text of documents and screenshots (read with OCR) and of issues: by words and
            by meaning, or by another scan or screenshot.
          </Muted>
        </Stack>
        <form
          onSubmit={(e: React.FormEvent) => {
            e.preventDefault();
            searchText();
          }}
        >
          <Inline space="space.100" alignBlock="center">
            <Box style={{ flexGrow: 1 }}>
              <Textfield
                value={query}
                placeholder="e.g. total amount due, cloud hosting, 502 Bad Gateway"
                onChange={(e) => setQuery((e.target as HTMLInputElement).value)}
              />
            </Box>
            <Button appearance="primary" type="submit" isLoading={busy && mode === "text"}>
              Search
            </Button>
          </Inline>
        </form>
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const file = e.dataTransfer.files[0];
            if (file?.type.startsWith("image/")) searchImage(file);
          }}
        >
          <Box
            padding="space.200"
            style={{
              border: `2px dashed ${token("color.border.bold")}`,
              borderRadius: 8,
            }}
          >
            <Inline space="space.150" alignBlock="center">
              <span>Search by a scan or screenshot: paste (Ctrl+V), drop an image here or</span>
              <Button
                isLoading={busy && mode === "image"}
                onClick={() => fileInput.current?.click()}
              >
                Choose file
              </Button>
              <input
                ref={fileInput}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) searchImage(file);
                  e.target.value = "";
                }}
              />
            </Inline>
            {previewSource(preview) && (
              <Box paddingBlockStart="space.100">
                <img alt="Query image" src={previewSource(preview)} style={{ maxHeight: 120 }} />
              </Box>
            )}
          </Box>
        </div>
        <InstallingNote />
        {busy && (
          <Note loading title="Searching documents, screenshots and issues…">
            The first search after a pause can take a few seconds.
          </Note>
        )}
        {error && (
          <Note tone="error" title="Something went wrong">
            {error}
          </Note>
        )}
        {response && !busy && (
          <Stack space="space.100">
            {mode === "image" && (response.recognizedWords ?? 0) < 3 && (
              <Note tone="warning" title="Little text recognized">
                Almost no text could be read from this image.
              </Note>
            )}
            {response.results.length === 0 && (response.recognizedWords ?? 3) >= 3 && (
              <Note title="Nothing found">
                No documents, screenshots or issues match your search.
              </Note>
            )}
            {mode === "text" &&
              response.confidence === "contested" &&
              response.results.length > 1 && (
                <Note title="Several documents fit about equally">
                  The top results are close to each other: check them all before choosing one.
                </Note>
              )}
            {response.results.map((r) => (
              <ResultCard key={r.attachmentId || r.issueKey} result={r} words={words} />
            ))}
          </Stack>
        )}
      </Stack>
    </Box>
  );
};
