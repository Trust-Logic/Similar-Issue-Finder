import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

interface Manifest {
  modules: Record<string, Record<string, unknown>[]>;
  app: { rovo: { tag: string; description: string; keywords: string[] } };
}
const manifest = parse(read("manifest.yml")) as Manifest;
const keys = (module: string) => (manifest.modules[module] ?? []).map((m) => m.key);
const functions = keys("function");

describe("the icons of the modules", () => {
  const withIcon = ["jira:issuePanel", "jira:globalPage", "jira:adminPage"].flatMap((module) =>
    (manifest.modules[module] ?? []).map((m) => ({ module, key: m.key, icon: String(m.icon) })),
  );

  it.each(withIcon)("$module $key uses a file of the Custom UI", ({ icon }) => {
    const [, resource, file] = /^resource:([\w-]+);(.+)$/.exec(icon) ?? [];
    expect(resource).toBe("main");
    // the Custom UI serves static/ui/public (copied to its build by Vite)
    expect(existsSync(path.join(root, "static/ui/public", file))).toBe(true);
  });
});

describe("the Rovo modules of the manifest", () => {
  const agent = manifest.modules["rovo:agent"][0] as {
    name: string;
    actions: string[];
    skills: string[];
  };
  const skills = manifest.modules["rovo:skill"] as {
    key: string;
    source: { dir: string };
    dependencies?: { tools: string[] };
  }[];
  const mcp = manifest.modules["rovo:mcp"][0] as { name: string; tools: string[] };

  it("has an agent whose actions and skills exist", () => {
    expect(agent.name.length).toBeLessThanOrEqual(30);
    for (const action of agent.actions) expect(keys("action")).toContain(action);
    for (const key of agent.skills) expect(keys("rovo:skill")).toContain(key);
  });

  it("has actions that run existing functions, with a description and inputs", () => {
    for (const action of manifest.modules.action as {
      key: string;
      function: string;
      actionVerb: string;
      description: string;
      inputs: Record<string, { title: string; type: string }>;
    }[]) {
      expect(functions).toContain(action.function);
      expect(action.key.length).toBeLessThan(64);
      expect(action.actionVerb).toBe("GET"); // the actions only read
      expect(action.description.length).toBeGreaterThan(20);
      expect(Object.keys(action.inputs).length).toBeGreaterThan(0);
    }
  });

  it("exposes the same actions as MCP tools, with a short name", () => {
    expect(mcp.name.length).toBeLessThanOrEqual(30);
    expect([...mcp.tools].sort()).toEqual([...agent.actions].sort());
    expect(manifest.modules["rovo:mcp"]).toHaveLength(1);
  });

  it("describes the app for Rovo within the limits", () => {
    const { tag, description, keywords } = manifest.app.rovo;
    expect(tag.length).toBeLessThanOrEqual(8);
    expect(description.length).toBeLessThanOrEqual(100);
    expect(keywords.join("").length).toBeLessThanOrEqual(50);
  });

  describe.each(skills)("the skill $key", (skill) => {
    const text = read(path.join(skill.source.dir, "SKILL.md"));
    const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
    const meta = parse(front) as { name: string; description: string; "allowed-tools"?: string };

    it("is in a directory named like the skill", () => {
      expect(meta.name).toBe(path.basename(skill.source.dir));
      expect(meta.name.length).toBeLessThanOrEqual(55);
      expect(skill.key).toBe(meta.name);
    });

    it("has a description the agent can choose it by", () => {
      expect(meta.description.length).toBeGreaterThanOrEqual(50);
      expect(meta.description.length).toBeLessThanOrEqual(1024);
    });

    it("is short enough", () => {
      expect(body.split("\n").length).toBeLessThanOrEqual(500);
    });

    it("allows exactly the actions it depends on, and the agent has them", () => {
      const tools = skill.dependencies?.tools ?? [];
      const allowed = (meta["allowed-tools"] ?? "").split(/\s+/).filter(Boolean);
      expect([...allowed].sort()).toEqual([...tools].sort());
      for (const tool of tools) {
        expect(agent.actions).toContain(tool);
        expect(body).toContain(`\`${tool}\``);
      }
    });

    it("is used by the agent", () => {
      expect(agent.skills).toContain(skill.key);
    });
  });
});

describe("the memory of the functions", () => {
  const modules = (manifest.modules.function ?? []) as {
    key: string;
    runtime?: { memoryMB?: number };
  }[];
  // the functions that load the OCR or the models: embeddings, rerank, OCR, PDF pages
  const heavy = ["searchResolver", "agentSearch", "indexConsumer", "indexBatchConsumer"];

  it.each(heavy)("gives %s the most memory Forge allows (1024 MB)", (key) => {
    expect(modules.find((m) => m.key === key)?.runtime?.memoryMB).toBe(1024);
  });

  it("keeps every set value inside the range of Forge (128 to 1024 MB)", () => {
    for (const { key, runtime } of modules) {
      if (runtime?.memoryMB === undefined) continue;
      expect(runtime.memoryMB, key).toBeGreaterThanOrEqual(128);
      expect(runtime.memoryMB, key).toBeLessThanOrEqual(1024);
    }
  });

  it("does not give the panel and the light functions more than they need", () => {
    for (const key of ["resolver", "adminResolver", "onIssueEvent", "onSchedule"]) {
      expect(modules.find((m) => m.key === key)?.runtime, key).toBeUndefined();
    }
  });
});

describe("the triggers that apply the schema migrations", () => {
  const scheduled = (manifest.modules.scheduledTrigger ?? []) as {
    key: string;
    function: string;
    interval: string;
  }[];
  const events = (manifest.modules.trigger ?? []) as { function: string; events: string[] }[];

  it("applies them every hour, with a scheduled trigger", () => {
    const trigger = scheduled.find((t) => t.function === "runSchemaMigration");
    expect(trigger?.interval).toBe("hour");
  });

  it("still applies them when the app is installed or upgraded", () => {
    const trigger = events.find((t) => t.function === "runSchemaMigration");
    expect(trigger?.events).toEqual(["avi:forge:installed:app", "avi:forge:upgraded:app"]);
  });

  it("only runs functions that exist", () => {
    for (const trigger of scheduled) expect(functions).toContain(trigger.function);
  });

  it("has web triggers with a static response that apply and (TEMPORARY) drop the schema", () => {
    const web = (manifest.modules.webtrigger ?? []) as {
      key: string;
      function: string;
      response: { type: string };
    }[];
    expect(web.map((w) => w.key).sort()).toEqual([
      "apply-schema-migration",
      "drop-schema-migration",
    ]);
    for (const w of web) {
      expect(functions).toContain(w.function);
      expect(w.response.type).toBe("static");
    }
    expect(web.find((w) => w.key === "apply-schema-migration")?.function).toBe(
      "runSchemaMigration",
    );
  });

  it("keeps the hourly scan of the images", () => {
    expect(scheduled.find((t) => t.function === "onSchedule")?.interval).toBe("hour");
  });
});

describe("the slow query report", () => {
  const scheduled = (manifest.modules.scheduledTrigger ?? []) as {
    function: string;
    interval: string;
  }[];
  it("runs once a day and its function exists", () => {
    const report = scheduled.find((t) => t.function === "runSlowQueryReport");
    expect(report?.interval).toBe("day");
    expect(keys("function")).toContain("runSlowQueryReport");
  });
});
