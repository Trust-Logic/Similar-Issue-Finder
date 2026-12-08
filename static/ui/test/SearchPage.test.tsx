import React from "react";
import { createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  router: { navigate: vi.fn() },
  rovo: { isEnabled: vi.fn(), open: vi.fn() },
}));
vi.mock("@forge/bridge", () => bridge);

import { SearchPage } from "../src/SearchPage";

const hit = (over: Record<string, unknown> = {}) => ({
  attachmentId: "a1",
  issueKey: "KEY-1",
  summary: "Dashboard fails to load",
  status: "Open",
  filename: "error.png",
  similarity: null,
  textMatch: true,
  issueTextMatch: false,
  snippet: "Failed to load dashboard: invalid JQL",
  ...over,
});

let response: () => unknown;
const calls = (name: string) => bridge.invoke.mock.calls.filter((c) => c[0] === name);
const image = (type = "image/png") => new File(["x"], "shot.png", { type });
const toDataURL = vi.fn();
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const fileInput = () => document.querySelector('input[type="file"]') as HTMLInputElement;

beforeEach(() => {
  response = () => ({ results: [hit()] });
  bridge.router.navigate.mockReset();
  bridge.rovo.isEnabled.mockReset().mockResolvedValue(false);
  bridge.rovo.open.mockReset().mockResolvedValue(undefined);
  bridge.invoke.mockReset().mockImplementation(async () => response());

  // jsdom has no image decoding or canvas: a 4000 x 1000 screenshot on a canvas that records itself
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 4000, height: 1000, close: vi.fn() })),
  );
  toDataURL.mockReset().mockImplementation(function (this: HTMLCanvasElement) {
    return `data:image/jpeg;base64,${this.width}x${this.height}`;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(toDataURL);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        fillRect: vi.fn(),
        drawImage: vi.fn(),
        fillStyle: "",
      }) as unknown as CanvasRenderingContext2D,
  );
  URL.createObjectURL = vi.fn(() => "blob:preview");
  URL.revokeObjectURL = vi.fn();
});

describe("SearchPage: search by words", () => {
  it("searches the trimmed words and shows the results", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "  invalid JQL  ");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(bridge.invoke).toHaveBeenCalledWith("searchText", { query: "invalid JQL" });
    expect(await screen.findByText("KEY-1 · Dashboard fails to load")).toBeInTheDocument();
    expect(screen.getByText("error.png")).toBeInTheDocument();
    expect(screen.getByText("Open")).toBeInTheDocument();
    expect(screen.getByText("text match")).toBeInTheDocument();
  });

  it("searches when Enter is pressed", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    expect(calls("searchText")).toHaveLength(1);
  });

  it("does not search for an empty query", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "   ");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("marks the searched words in the text of the screenshot", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard jql{Enter}");
    await screen.findByText("KEY-1 · Dashboard fails to load");
    const marked = [...document.querySelectorAll("mark")].map((m) => m.textContent?.toLowerCase());
    expect(marked).toEqual(["dashboard", "jql"]);
  });

  it("does not choke on regular-expression characters in the query", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "a.b (c+) [x]{Enter}");
    expect(await screen.findByText("KEY-1 · Dashboard fails to load")).toBeInTheDocument();
  });

  it("shows how close a semantic match is, and the same-screen label", async () => {
    const user = userEvent.setup();
    response = () => ({
      results: [hit({ similarity: 0.8, textMatch: false, verdict: "same", status: "" })],
    });
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    expect(await screen.findByText("80% semantic")).toBeInTheDocument();
    expect(screen.getByText("same page")).toBeInTheDocument();
    expect(screen.queryByText("text match")).not.toBeInTheDocument();
  });

  it("labels how well each document fits the query", async () => {
    const user = userEvent.setup();
    response = () => ({
      results: [
        hit({ attachmentId: "a1", issueKey: "KEY-1", match: "strong" }),
        hit({ attachmentId: "a2", issueKey: "KEY-2", match: "possible", textMatch: false }),
        hit({ attachmentId: "a3", issueKey: "KEY-3", match: "low", textMatch: false }),
      ],
      confidence: "clear",
    });
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    expect(await screen.findByText("strong match")).toBeInTheDocument();
    expect(screen.getByText("possible match")).toBeInTheDocument();
    expect(screen.getByText("weak match")).toBeInTheDocument();
    expect(screen.queryByText("Several documents fit about equally")).not.toBeInTheDocument();
  });

  it("warns when the top documents are close to each other", async () => {
    const user = userEvent.setup();
    response = () => ({
      results: [
        hit({ attachmentId: "a1", issueKey: "KEY-1", match: "possible" }),
        hit({ attachmentId: "a2", issueKey: "KEY-2", match: "possible" }),
      ],
      confidence: "contested",
    });
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    expect(await screen.findByText("Several documents fit about equally")).toBeInTheDocument();
  });

  it("shows no label for a result without a match level", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    await screen.findByText("KEY-1 · Dashboard fails to load");
    expect(screen.queryByText(/strong match|possible match|weak match/)).not.toBeInTheDocument();
  });

  it("shows an issue found by its summary or description, which has no screenshot", async () => {
    const user = userEvent.setup();
    response = () => ({
      results: [
        hit({
          attachmentId: "",
          filename: "",
          textMatch: false,
          issueTextMatch: true,
          snippet: "",
        }),
      ],
    });
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    expect(await screen.findByText("in summary or description")).toBeInTheDocument();
    expect(screen.queryByText("error.png")).not.toBeInTheDocument();
    expect(screen.queryByText("text match")).not.toBeInTheDocument();
  });

  it("opens the issue of a result", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    await user.click(await screen.findByRole("button", { name: "Open KEY-1" }));
    expect(bridge.router.navigate).toHaveBeenCalledWith("/browse/KEY-1");
  });

  it("says so when nothing is found", async () => {
    const user = userEvent.setup();
    response = () => ({ results: [] });
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "nothing{Enter}");
    expect(await screen.findByText("Nothing found")).toBeInTheDocument();
  });

  it("shows a progress note while searching", async () => {
    const user = userEvent.setup();
    bridge.invoke.mockImplementation(() => new Promise(() => undefined));
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    expect(
      await screen.findByText("Searching documents, screenshots and issues…"),
    ).toBeInTheDocument();
  });

  it("shows an error and no results when the search fails", async () => {
    const user = userEvent.setup();
    bridge.invoke.mockImplementation(async () => {
      throw new Error("search failed");
    });
    render(<SearchPage />);
    await user.type(screen.getByPlaceholderText(/total amount due/), "dashboard{Enter}");
    expect(await screen.findByText("Something went wrong")).toBeInTheDocument();
    expect(screen.getByText("search failed")).toBeInTheDocument();
    expect(screen.queryByText("Nothing found")).not.toBeInTheDocument();
  });
});

describe("SearchPage: search by a screenshot", () => {
  it("scales a large screenshot down, sends it as JPEG and shows a preview", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    // 4000 x 1000 -> the long side is cut to 2000
    expect(bridge.invoke).toHaveBeenCalledWith("searchImage", { imageBase64: "2000x500" });
    expect(await screen.findByText("KEY-1 · Dashboard fails to load")).toBeInTheDocument();
    expect(screen.getByAltText("Query image")).toHaveAttribute("src", "blob:preview");
  });

  it("releases the preview when another search replaces it", async () => {
    const user = userEvent.setup();
    URL.createObjectURL = vi.fn().mockReturnValueOnce("blob:first").mockReturnValue("blob:second");
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    await screen.findByText("KEY-1 · Dashboard fails to load");
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await user.upload(fileInput(), image());
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:first"));
    expect(screen.getByAltText("Query image")).toHaveAttribute("src", "blob:second");
  });

  it("releases the preview when the page is closed", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<SearchPage />);
    await user.upload(fileInput(), image());
    await screen.findByAltText("Query image");
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("never puts an address that is not a blob into the page", async () => {
    const user = userEvent.setup();
    URL.createObjectURL = vi.fn(() => 'javascript:alert(1)" onerror="x');
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    await screen.findByText("KEY-1 · Dashboard fails to load");
    expect(screen.queryByAltText("Query image")).not.toBeInTheDocument();
  });

  it("does not scale up a small screenshot", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() })),
    );
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    expect(bridge.invoke).toHaveBeenCalledWith("searchImage", { imageBase64: "800x600" });
  });

  it("opens the file chooser from the button", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    const click = vi.spyOn(fileInput(), "click").mockImplementation(() => undefined);
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(click).toHaveBeenCalled();
  });

  it("warns when almost no text could be read", async () => {
    const user = userEvent.setup();
    response = () => ({ results: [], recognizedWords: 1 });
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    expect(await screen.findByText("Little text recognized")).toBeInTheDocument();
    expect(screen.queryByText("Nothing found")).not.toBeInTheDocument();
  });

  it("says nothing was found when the text was read but nothing matches", async () => {
    const user = userEvent.setup();
    response = () => ({ results: [], recognizedWords: 12 });
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    expect(await screen.findByText("Nothing found")).toBeInTheDocument();
    expect(screen.queryByText("Little text recognized")).not.toBeInTheDocument();
  });

  it("shows an error when the screenshot cannot be drawn", async () => {
    const user = userEvent.setup();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    expect(await screen.findByText("Canvas is not available")).toBeInTheDocument();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("searches by a screenshot pasted anywhere on the page", async () => {
    render(<SearchPage />);
    const event = createEvent.paste(document.body, {
      clipboardData: { files: [image()] },
    });
    fireEvent(document.body, event);
    expect(event.defaultPrevented).toBe(true);
    await waitFor(() => expect(calls("searchImage")).toHaveLength(1));
  });

  it("ignores a paste that is not an image", async () => {
    render(<SearchPage />);
    const event = createEvent.paste(document.body, {
      clipboardData: { files: [new File(["x"], "a.txt", { type: "text/plain" })] },
    });
    fireEvent(document.body, event);
    expect(event.defaultPrevented).toBe(false);
    await settle();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("searches by a screenshot dropped on the page", async () => {
    render(<SearchPage />);
    const zone = screen.getByText(/Search by a scan or screenshot/).closest("div[class]")!
      .parentElement!.parentElement!;
    fireEvent.drop(zone, { dataTransfer: { files: [image()] } });
    await waitFor(() => expect(calls("searchImage")).toHaveLength(1));
  });

  it("ignores a dropped file that is not an image", async () => {
    render(<SearchPage />);
    const zone = screen.getByText(/Search by a scan or screenshot/).closest("div[class]")!
      .parentElement!.parentElement!;
    fireEvent.drop(zone, {
      dataTransfer: { files: [new File(["x"], "a.pdf", { type: "application/pdf" })] },
    });
    await settle();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("does not mark words in the results of a screenshot search", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.upload(fileInput(), image());
    await screen.findByText("KEY-1 · Dashboard fails to load");
    expect(document.querySelectorAll("mark")).toHaveLength(0);
  });
});

describe("SearchPage: Ask Rovo", () => {
  const input = () => screen.getByPlaceholderText(/total amount due/);
  const opened = {
    type: "forge",
    agentKey: "finder-agent",
    agentName: "Similar Issue Finder",
  };

  it("opens the chat with an empty prompt, also after a search", async () => {
    bridge.rovo.isEnabled.mockResolvedValue(true);
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.click(await screen.findByRole("button", { name: "Ask Rovo" }));
    expect(bridge.rovo.open).toHaveBeenLastCalledWith(opened);
    await user.type(input(), "invalid JQL{Enter}");
    await screen.findByText("KEY-1 · Dashboard fails to load");
    await user.click(screen.getByRole("button", { name: "Ask Rovo" }));
    expect(bridge.rovo.open).toHaveBeenLastCalledWith(opened);
  });

  it("is not there when Rovo is not enabled", async () => {
    const user = userEvent.setup();
    render(<SearchPage />);
    await user.type(input(), "dashboard{Enter}");
    await screen.findByText("KEY-1 · Dashboard fails to load");
    expect(screen.queryByRole("button", { name: "Ask Rovo" })).not.toBeInTheDocument();
  });
});
