import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createTestRuntime, settle, type TestRuntime } from "@scrapers/runtime/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildMcpServer } from "../src/index.js";

let rt: TestRuntime;
let client: Client;
const started: string[] = [];

type Result = {
  content: { type: string; text: string }[];
  isError?: boolean;
  structuredContent?: any;
};
const call = async (name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as unknown as Result;

beforeAll(async () => {
  rt = await createTestRuntime();
  const handler = createMcpHandler(() =>
    buildMcpServer(rt, { onJobStarted: (id) => started.push(id), maxLimit: 500 }),
  );
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://mcp.test/api/mcp"), {
      fetch: (input: string | URL | Request, init?: RequestInit) =>
        handler.fetch(new Request(input, init)),
    }),
  );
});

afterAll(async () => {
  await client.close();
  await rt.close();
});

describe("MCP server over Streamable HTTP", () => {
  it("lists the planned tools, resources and prompts", async () => {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(
      [
        "add_account",
        "add_lead_note",
        "analyze_competitor",
        "analyze_places",
        "budget_plan",
        "build_personas",
        "bulk_update_leads",
        "cancel_job",
        "check_message",
        "export_leads",
        "get_job",
        "get_profile",
        "lead_detail",
        "link_accounts",
        "list_leads",
        "list_monitors",
        "list_places",
        "places_to_leads",
        "read_page",
        "score_leads",
        "search_places",
        "set_deal",
        "set_lead_status",
        "similar_leads",
        "source_performance",
        "suggest_sources",
        "train_model",
        "start_job",
        "suppress",
        "update_project",
        "watch_competitor",
        "watch_site",
        "broker_summary",
        "partners",
        "recruit_candidates",
        "weekly_plan",
        "own_posts",
        "inbox",
        "send_dm",
        "content_plan",
        "market_index",
        "spir_engine",
        "spir_engine_start",
        "store_tools",
        "run_store_tool",
        "deep_contacts",
        "rae_relay_capture",
        "rae_relay_engineer",
        "rae_relay_result",
      ].sort(),
    );
    // The store's catalog, with what each tool needs.
    const store = await client.callTool({ name: "store_tools", arguments: {} });
    const text = (store.content as { type: string; text: string }[])[0]?.text ?? "";
    expect(JSON.parse(text).tools.some((t: { id: string }) => t.id === "fb-ads")).toBe(true);
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name).sort();
    expect(prompts).toEqual(["audience_report", "find_partners"]);
  });

  it("starts a job from usernames, reports progress and lists leads", async () => {
    const r = await call("start_job", {
      usernames: ["@User2", "user3", "user4"],
      project: "عبر Claude",
      limit: 10,
    });
    expect(r.isError).toBeFalsy();
    const jobId = r.structuredContent.job_id as string;
    expect(started).toContain(jobId);
    await settle(rt);
    const job = await call("get_job", { job_id: jobId });
    expect(job.structuredContent).toMatchObject({
      status: "done",
      progress: 1,
      counts: { discovered: 3, enriched: 3 },
    });

    const leads = await call("list_leads", { project: "عبر Claude", has_phone: true });
    expect(leads.structuredContent.count).toBe(2);
    expect(leads.structuredContent.leads[0].phone).toMatch(/^\+964/);

    const prof = await call("get_profile", { username: "user2" });
    expect(prof.structuredContent.sources[0].sourceUrl).toBe("mcp:usernames");
    expect((await call("get_profile", { username: "nobody" })).isError).toBe(true);

    const res = await client.readResource({
      uri: `leads://${encodeURIComponent("عبر Claude")}/latest`,
    });
    expect(JSON.parse((res.contents[0] as { text: string }).text)).toHaveLength(3);
    const summary = await client.readResource({ uri: `jobs://${jobId}/summary` });
    expect(JSON.parse((summary.contents[0] as { text: string }).text).status).toBe("done");
  });

  it("changes many leads, keeps notes and shows a lead's history", async () => {
    const bulk = await call("bulk_update_leads", {
      project: "عبر Claude",
      usernames: ["user2", "user3"],
      status: "interested",
      follow_up_at: "2030-01-02",
    });
    expect(bulk.structuredContent).toEqual({ updated: 2 });
    expect(
      (await call("add_lead_note", { project: "عبر Claude", username: "user2", text: "اتصلت" }))
        .structuredContent,
    ).toEqual({ added: true });
    const d = await call("lead_detail", { project: "عبر Claude", username: "@user2" });
    expect(d.structuredContent.lead.status).toBe("interested");
    expect(d.structuredContent.events.map((e: { kind: string }) => e.kind)).toEqual([
      "note",
      "status",
    ]);
    expect((await call("lead_detail", { project: "عبر Claude", username: "nobody" })).isError).toBe(
      true,
    );
    const interested = await call("list_leads", { project: "عبر Claude", status: "interested" });
    expect(interested.structuredContent.count).toBe(2);
    expect(
      (await call("set_deal", { project: "عبر Claude", username: "user3", value: 400 }))
        .structuredContent,
    ).toEqual({ recorded: true });
    const perf = await call("source_performance", { project: "عبر Claude" });
    expect(perf.structuredContent.totals).toMatchObject({ revenue: 400, customers: 1 });
  });

  it("reports bad input as tool errors, not crashes", async () => {
    expect(
      (await call("start_job", { source: "https://evil.com/x", project: "p" })).content[0]?.text,
    ).toMatch(/instagram\.com/);
    expect((await call("start_job", { project: "p" })).isError).toBe(true);
    expect(
      (await call("score_leads", { job_id: started[0], criteria: "partners" })).content[0]?.text,
    ).toMatch(/score the leads yourself/);
    expect((await call("export_leads", { project: "p" })).content[0]?.text).toMatch(
      /GOOGLE_SERVICE_ACCOUNT_JSON/,
    );
  });

  it("suppresses and cancels", async () => {
    await call("suppress", { kind: "username", value: "user4" });
    const leads = await call("list_leads", { project: "عبر Claude" });
    expect(
      leads.structuredContent.leads.map((l: { username: string }) => l.username),
    ).not.toContain("user4");
    const r = await call("start_job", { usernames: ["user9"], project: "x" });
    const c = await call("cancel_job", { job_id: r.structuredContent.job_id });
    expect(c.structuredContent.status).toBe("cancelled");
  });

  it("fills the find_partners prompt", async () => {
    const p = await client.getPrompt({
      name: "find_partners",
      arguments: { source: "@comp", project: "x", criteria: "agents" },
    });
    expect((p.messages[0]?.content as { text: string } | undefined)?.text).toContain(
      'start_job with source "@comp"',
    );
  });

  it("sets lead status, searches, updates projects and watches competitors", async () => {
    await call("start_job", { usernames: ["user6", "user8"], project: "crm", limit: 5 });
    await settle(rt);
    expect(
      (
        await call("set_lead_status", {
          project: "crm",
          username: "user6",
          status: "customer",
          note: "دفع",
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (await call("set_lead_status", { project: "crm", username: "nobody", status: "customer" }))
        .isError,
    ).toBe(true);
    const customers = await call("list_leads", { project: "crm", status: "customer" });
    expect(customers.structuredContent.leads).toEqual([
      expect.objectContaining({ username: "user6", status: "customer", statusNote: "دفع" }),
    ]);
    const page = await call("list_leads", { project: "crm", limit: 1 });
    expect(page.structuredContent.next_cursor).toEqual(expect.any(String));
    const next = await call("list_leads", {
      project: "crm",
      limit: 1,
      cursor: page.structuredContent.next_cursor,
    });
    expect(next.structuredContent.leads[0].username).not.toBe(
      page.structuredContent.leads[0].username,
    );
    expect(
      (await call("list_leads", { project: "crm", search: "user8" })).structuredContent.count,
    ).toBe(1);
    const p = await call("update_project", {
      project: "crm",
      auto_export: true,
      watch_keywords: ["coach"],
    });
    expect(p.structuredContent).toMatchObject({ autoExport: true, watchKeywords: ["coach"] });
    const m = await call("watch_competitor", { project: "crm", source: "#forex", every_days: 3 });
    expect(m.structuredContent.every_days).toBe(3);
    expect(
      (await call("list_monitors", { project: "crm" })).structuredContent.monitors,
    ).toHaveLength(1);
  });
});

describe("MCP scopes", () => {
  it("offers only read-only tools to a read key, and never creates projects for it", async () => {
    const handler = createMcpHandler((ctx) =>
      buildMcpServer(rt, { scopes: ctx.authInfo?.scopes ?? ["read"] }),
    );
    const reader = new Client({ name: "reader", version: "1.0.0" });
    await reader.connect(
      new StreamableHTTPClientTransport(new URL("http://mcp.test/api/mcp"), {
        fetch: (input: string | URL | Request, init?: RequestInit) =>
          handler.fetch(new Request(input, init), {
            authInfo: { token: "", clientId: "key:r", scopes: ["read"] },
          }),
      }),
    );
    try {
      const tools = (await reader.listTools()).tools;
      const names = tools.map((t) => t.name);
      expect(names).toContain("list_leads");
      expect(names).toContain("lead_detail");
      for (const w of ["send_dm", "start_job", "suppress", "rae_relay_capture", "run_store_tool"])
        expect(names).not.toContain(w);
      expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);

      const before = (await rt.scrapers.listProjects()).length;
      const r = (await reader.callTool({
        name: "list_leads",
        arguments: { project: "no-such-project" },
      })) as unknown as Result;
      expect(r.isError).toBe(true);
      expect((await rt.scrapers.listProjects()).length).toBe(before);
    } finally {
      await reader.close();
    }
  });
});
