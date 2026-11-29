import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import {
  checkMessage,
  parseSource,
  type Source,
  SourceError,
  STORE_TOOLS,
  uploadSource,
} from "@scrapers/core";
import type { Runtime } from "@scrapers/runtime";
import { z } from "zod";

export interface McpOptions {
  /** Called after a job is queued, e.g. to process it on a serverless host. */
  onJobStarted?: (jobId: string) => void;
  /** Hard cap on accounts per job requested over MCP. */
  maxLimit?: number;
  /**
   * What the caller may do: without "write" only read-only tools are offered
   * (an API key made with the read scope). Defaults to read and write.
   */
  scopes?: readonly string[];
  /** Longest a tool may work in one call (deep contact search); keep it under the host's request limit. */
  budgetMs?: number;
}

const STATUSES = ["new", "contacted", "interested", "customer", "rejected"] as const;

const COMPLIANCE =
  "Collects public Instagram data only. Contact details are kept for business, verified and influencer accounts. " +
  "Unsolicited outreach about financial products may break regulator rules and broker terms. The only tool that sends " +
  "anything is send_dm, a reply inside a conversation the person started, and only with text the owner approved.";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const json = (value: object): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  structuredContent: value as Record<string, unknown>,
});

const fail = (message: string): ToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

async function projectIdFor(rt: Runtime, ref: string, create = true): Promise<string> {
  const all = await rt.scrapers.listProjects();
  const p = all.find((x) => x.id === ref) ?? all.find((x) => x.name === ref);
  if (p) return p.id;
  if (!create) throw new Error(`No project named ${ref}`);
  // Creating projects by name keeps Claude-driven work to one step.
  return (await rt.scrapers.createProject({ name: ref, owner: rt.owner })).id;
}

/** Builds one MCP server instance over a runtime. Register once, serve over stdio or HTTP. */
export function buildMcpServer(rt: Runtime, opts: McpOptions = {}): McpServer {
  const maxLimit = opts.maxLimit ?? 10_000;
  const server = new McpServer(
    { name: "scrapers", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: COMPLIANCE },
  );

  const canWrite = (opts.scopes ?? ["read", "write"]).includes("write");
  const budgetMs = opts.budgetMs ?? 200_000;
  // A read-only caller gets only the tools marked readOnlyHint, and never creates projects by name.
  const register = server.registerTool.bind(server);
  const tool = ((
    name: string,
    config: { annotations?: { readOnlyHint?: boolean } },
    cb: unknown,
  ) => {
    if (canWrite || config.annotations?.readOnlyHint) register(name, config as never, cb as never);
  }) as unknown as typeof server.registerTool;
  const projectFor = (rt0: Runtime, ref: string) => projectIdFor(rt0, ref, canWrite);

  const guard =
    <A>(fn: (args: A) => Promise<ToolResult>) =>
    async (args: A): Promise<ToolResult> => {
      try {
        return await fn(args);
      } catch (err) {
        return fail(err instanceof SourceError ? err.message : `Error: ${(err as Error).message}`);
      }
    };

  tool(
    "start_job",
    {
      title: "Start a collection job",
      description:
        "Queue a job that collects public accounts related to an Instagram profile, post or hashtag, " +
        "or a list of usernames. Returns immediately with a job_id; follow progress with get_job. " +
        "source_type 'profile' collects people who comment on the account's recent posts; " +
        "'followers' collects the account's followers list (Instagram may expose only part of it); " +
        "'search' takes words (e.g. «مدرب تداول») and collects matching accounts; 'location' takes an " +
        "instagram.com/explore/locations/<id>/ link; 'similar' collects accounts Instagram suggests next to one. " +
        "Large followers, hashtag and location lists run in the background and finish later. " +
        `Profile/followers/post/hashtag sources need the Apify provider; a usernames list always works. ${COMPLIANCE}`,
      inputSchema: z.object({
        source: z.string().optional().describe("Instagram URL, @username or #hashtag"),
        usernames: z
          .array(z.string())
          .optional()
          .describe("Explicit usernames to look up instead of a source"),
        source_type: z
          .enum(["profile", "followers", "post", "hashtag", "search", "location", "similar"])
          .optional(),
        limit: z.number().int().min(1).max(maxLimit).default(100),
        project: z.string().describe("Project name or id; created if it does not exist"),
      }),
    },
    guard(async (a) => {
      let source: Source;
      if (a.usernames?.length) {
        source = uploadSource(
          a.usernames.map((u) => u.trim().replace(/^@/, "").toLowerCase()).filter(Boolean),
          "mcp:usernames",
        );
      } else if (a.source) {
        source = parseSource(a.source, a.source_type);
      } else {
        return fail("Give either source or usernames");
      }
      const projectId = await projectFor(rt, a.project);
      const { job, estimatedCostUsd } = await rt.scrapers.startJob({
        projectId,
        source,
        limit: a.limit,
      });
      opts.onJobStarted?.(job.id);
      return json({
        job_id: job.id,
        project_id: projectId,
        status: job.status,
        limit: job.limit,
        estimated_cost_usd: estimatedCostUsd,
      });
    }),
  );

  tool(
    "get_job",
    {
      title: "Job status",
      description: "Status, counts and progress (0-1) of a job.",
      inputSchema: z.object({ job_id: z.string().uuid() }),
      annotations: { readOnlyHint: true },
    },
    guard(async ({ job_id }) => {
      const j = await rt.scrapers.getJob(job_id);
      return json({
        job_id: j.id,
        status: j.status,
        progress: j.progress,
        counts: j.counts,
        provider: j.provider,
        error: j.error,
        source: j.sourceUrl,
      });
    }),
  );

  tool(
    "cancel_job",
    {
      title: "Cancel a job",
      description: "Stop a queued or running job.",
      inputSchema: z.object({ job_id: z.string().uuid() }),
    },
    guard(async ({ job_id }) => {
      const j = await rt.scrapers.cancelJob(job_id);
      return json({ job_id: j.id, status: j.status });
    }),
  );

  tool(
    "list_leads",
    {
      title: "List leads",
      description:
        "Page through collected leads, best AI score first. Each lead has username, followers, category, city, country, language, " +
        "sources (the competitors or posts it was found in; several means stronger interest), " +
        "email/phone when public, contact_source, AI score/tags, CRM status, engagement rate and quality flags. " +
        "Pass next_cursor back as cursor for the next page. Use this to classify leads yourself when the server has no AI key.",
      inputSchema: z.object({
        project: z.string(),
        job_id: z.string().uuid().optional(),
        business_only: z.boolean().optional(),
        has_email: z.boolean().optional(),
        has_phone: z.boolean().optional(),
        min_score: z.number().int().min(0).max(100).optional(),
        status: z.enum(STATUSES).optional(),
        search: z.string().max(100).optional().describe("Text in username, name or bio"),
        country: z.string().length(2).optional().describe("ISO 3166-1 alpha-2, e.g. KW"),
        language: z.string().length(2).optional().describe("ISO 639-1 of the bio, e.g. ar"),
        min_sources: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Found in at least this many competitors' audiences or posts"),
        min_followers: z.number().int().min(0).optional(),
        max_followers: z.number().int().min(0).optional(),
        min_win_prob: z
          .number()
          .int()
          .min(0)
          .max(100)
          .optional()
          .describe(
            "Only leads the project's own model gives at least this chance (see train_model)",
          ),
        persona: z.string().optional().describe("Audience segment name (see build_personas)"),
        signal: z
          .enum(["rising", "became_business"])
          .optional()
          .describe("rising: grew 20%+ over 2+ weeks while 1k-200k followers"),
        platform: z
          .enum([
            "tiktok",
            "youtube",
            "telegram",
            "x",
            "facebook",
            "linkedin",
            "snapchat",
            "threads",
            "website",
          ])
          .optional()
          .describe("Only leads with an account on this other platform"),
        terms: z
          .array(z.string())
          .max(20)
          .optional()
          .describe(
            "Words with one meaning, in Arabic and English; a lead matches any (search by meaning)",
          ),
        limit: z.number().int().min(1).max(200).default(50),
        cursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const page = await rt.scrapers.listLeadsPage({
        projectId,
        ...(a.job_id ? { jobId: a.job_id } : {}),
        ...(a.business_only ? { business: true } : {}),
        ...(a.has_email ? { hasEmail: true } : {}),
        ...(a.has_phone ? { hasPhone: true } : {}),
        ...(a.min_score !== undefined ? { minScore: a.min_score } : {}),
        ...(a.status ? { status: a.status } : {}),
        ...(a.search ? { q: a.search } : {}),
        ...(a.country ? { country: a.country } : {}),
        ...(a.language ? { language: a.language } : {}),
        ...(a.min_sources ? { minSources: a.min_sources } : {}),
        ...(a.min_followers !== undefined ? { minFollowers: a.min_followers } : {}),
        ...(a.max_followers !== undefined ? { maxFollowers: a.max_followers } : {}),
        ...(a.min_win_prob !== undefined ? { minWinProb: a.min_win_prob } : {}),
        ...(a.persona ? { persona: a.persona } : {}),
        ...(a.signal ? { signal: a.signal } : {}),
        ...(a.terms?.length ? { terms: a.terms } : {}),
        ...(a.platform ? { platform: a.platform } : {}),
        ...(a.cursor ? { cursor: a.cursor } : {}),
        limit: a.limit,
      });
      return json({ count: page.leads.length, next_cursor: page.nextCursor, leads: page.leads });
    }),
  );

  tool(
    "get_profile",
    {
      title: "Stored profile",
      description: "One stored public profile with the jobs it was collected from.",
      inputSchema: z.object({ username: z.string() }),
      annotations: { readOnlyHint: true },
    },
    guard(async ({ username }) => {
      const p = await rt.scrapers.getStoredProfile(username);
      return p ? json(p) : fail(`@${username} has not been collected`);
    }),
  );

  tool(
    "score_leads",
    {
      title: "Score leads with AI",
      description:
        "Classify and score a job's leads 0-100 against free-text criteria using the server's AI key. " +
        "Large jobs are scored as a batch and finish later. Without a server AI key, read list_leads and score them yourself.",
      inputSchema: z.object({
        job_id: z.string().uuid(),
        criteria: z.string().min(3).describe("What a good lead looks like, in any language"),
        rescore: z.boolean().optional(),
      }),
    },
    guard(async ({ job_id, criteria, rescore }) => {
      if (!rt.scrapers.scoringAvailable) {
        return fail(
          "This server has no ANTHROPIC_API_KEY. Use list_leads and score the leads yourself.",
        );
      }
      return json(await rt.scrapers.scoreLeads(job_id, criteria, rescore ? { rescore } : {}));
    }),
  );

  tool(
    "export_leads",
    {
      title: "Export leads",
      description:
        "Export leads to Google Sheets (a new spreadsheet, a new tab, or appended to the project's sheet). " +
        "For CSV/XLSX files use the dashboard or CLI.",
      inputSchema: z.object({
        project: z.string(),
        job_id: z.string().uuid().optional(),
        mode: z.enum(["new-file", "new-tab", "append"]).optional(),
        spreadsheet_id: z.string().optional(),
        business_only: z.boolean().optional(),
        has_phone: z.boolean().optional(),
        has_email: z.boolean().optional(),
        min_score: z.number().int().min(0).max(100).optional(),
      }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const r = await rt.exportLeads({
        projectId,
        format: "sheet",
        ...(a.job_id ? { jobId: a.job_id } : {}),
        ...(a.mode ? { sheetMode: a.mode } : {}),
        ...(a.spreadsheet_id ? { spreadsheetId: a.spreadsheet_id } : {}),
        filters: {
          ...(a.business_only ? { business: true } : {}),
          ...(a.has_phone ? { hasPhone: true } : {}),
          ...(a.has_email ? { hasEmail: true } : {}),
          ...(a.min_score !== undefined ? { minScore: a.min_score } : {}),
        },
      });
      return json(r);
    }),
  );

  tool(
    "suppress",
    {
      title: "Suppress a person",
      description:
        "Never collect this username, email or phone again, and delete existing data for it.",
      inputSchema: z.object({
        kind: z.enum(["username", "email", "phone"]),
        value: z.string().min(1),
        reason: z.string().optional(),
      }),
      annotations: { destructiveHint: true },
    },
    guard(async ({ kind, value, reason }) => {
      await rt.scrapers.suppress(kind, value, reason);
      return json({ suppressed: kind });
    }),
  );

  tool(
    "set_lead_status",
    {
      title: "Set a lead's status",
      description:
        "Record where the owner is with a lead: new, contacted, interested, customer or rejected, with an optional note. " +
        "follow_up_at (ISO date) sets a reminder the owner receives on that day; null clears it. " +
        "Kept when the account is collected again.",
      inputSchema: z.object({
        project: z.string(),
        username: z.string(),
        status: z.enum(STATUSES),
        note: z.string().max(500).optional(),
        follow_up_at: z.iso.datetime({ offset: true }).or(z.iso.date()).nullable().optional(),
      }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const updated = await rt.scrapers.setLeadStatus({
        projectId,
        username: a.username,
        status: a.status,
        ...(a.note !== undefined ? { note: a.note } : {}),
      });
      if (updated && a.follow_up_at !== undefined)
        await rt.scrapers.setFollowUp({
          projectId,
          username: a.username,
          at: a.follow_up_at === null ? null : new Date(a.follow_up_at),
        });
      return updated
        ? json({ updated: true })
        : fail(`@${a.username} is not a lead in this project`);
    }),
  );

  tool(
    "update_project",
    {
      title: "Project settings",
      description:
        "Change a project's settings: auto_export appends every lead (with score and status) to the project's Google Sheet " +
        "when a job finishes; ai_criteria makes finished jobs get scored automatically; watch_keywords alerts the owner " +
        "when a collected name or bio contains one of them.",
      inputSchema: z.object({
        project: z.string(),
        auto_export: z.boolean().optional(),
        ai_criteria: z.string().max(2000).nullable().optional(),
        watch_keywords: z.array(z.string().max(50)).max(50).nullable().optional(),
        sheet_id: z.string().nullable().optional(),
        skip_fake: z
          .boolean()
          .optional()
          .describe("Do not keep accounts with two or more fake signals and no contact"),
        message_template: z.string().max(1000).nullable().optional(),
      }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const p = await rt.scrapers.updateProject(projectId, {
        autoExport: a.auto_export,
        aiCriteria: a.ai_criteria,
        watchKeywords: a.watch_keywords,
        sheetId: a.sheet_id,
        skipFake: a.skip_fake,
        messageTemplate: a.message_template,
      });
      return p ? json(p) : fail("Project not found");
    }),
  );

  tool(
    "watch_competitor",
    {
      title: "Watch a competitor",
      description:
        "Create a recurring job for a competitor profile, post or hashtag that collects only accounts the project does not " +
        "have yet. It runs with the daily background task.",
      inputSchema: z.object({
        project: z.string(),
        source: z.string(),
        every_days: z.number().int().min(1).max(90).default(7),
        limit: z.number().int().min(1).max(maxLimit).default(100),
      }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const m = await rt.scrapers.createMonitor({
        projectId,
        source: parseSource(a.source),
        everyDays: a.every_days,
        limit: a.limit,
      });
      return json({ monitor_id: m.id, source: m.sourceUrl, every_days: m.everyDays });
    }),
  );

  tool(
    "lead_detail",
    {
      title: "A lead with its history",
      description:
        "One lead with its bio, contacts, score, the sources it was found in, and its history: the owner's notes, " +
        "status changes, follow-up dates and profile changes (new email, new number, became a business).",
      inputSchema: z.object({ project: z.string(), username: z.string() }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) => {
      const d = await rt.scrapers.leadDetail(await projectFor(rt, a.project), a.username);
      if (!d) return fail(`@${a.username} is not a lead in this project`);
      // Same-username accounts the owner has not answered yet (unconfirmed: not the same person by itself).
      const possible = (await rt.scrapers.sameUsernameCandidates(a.username)).filter(
        (c) => c.status === "possible",
      );
      return json({ ...d, possible_accounts: possible });
    }),
  );

  tool(
    "add_lead_note",
    {
      title: "Add a note to a lead",
      description:
        "Add a note to a lead's history, e.g. what was said on a call and the next step.",
      inputSchema: z.object({
        project: z.string(),
        username: z.string(),
        text: z.string().min(1).max(2000),
      }),
    },
    guard(async (a) => {
      const ok = await rt.scrapers.addLeadNote({
        projectId: await projectFor(rt, a.project),
        username: a.username,
        text: a.text,
      });
      return ok ? json({ added: true }) : fail(`@${a.username} is not a lead in this project`);
    }),
  );

  tool(
    "bulk_update_leads",
    {
      title: "Change many leads",
      description:
        "Set the status and/or a follow-up date (ISO date, null clears it) for up to 500 leads at once.",
      inputSchema: z.object({
        project: z.string(),
        usernames: z.array(z.string()).min(1).max(500),
        status: z.enum(STATUSES).optional(),
        follow_up_at: z.iso.datetime({ offset: true }).or(z.iso.date()).nullable().optional(),
      }),
    },
    guard(async (a) => {
      const n = await rt.scrapers.bulkUpdateLeads({
        projectId: await projectFor(rt, a.project),
        usernames: a.usernames,
        ...(a.status ? { status: a.status } : {}),
        ...(a.follow_up_at !== undefined
          ? { followUpAt: a.follow_up_at === null ? null : new Date(a.follow_up_at) }
          : {}),
      });
      return json({ updated: n });
    }),
  );

  tool(
    "analyze_competitor",
    {
      title: "Analyse a competitor",
      description:
        "Read a competitor's public profile and recent posts (one provider call): engagement, which content type works " +
        "best, best posting days and hours, top hashtags and posts, follower growth since the last look, and (with a server " +
        "AI key) a short Arabic brief with content ideas. Without the brief, write your own from the numbers.",
      inputSchema: z.object({
        username: z.string(),
        project: z.string().optional().describe("Its AI criteria set the goal of the brief"),
      }),
    },
    guard(async (a) => {
      const projectId = a.project ? await projectFor(rt, a.project) : undefined;
      return json(
        await rt.scrapers.analyzeCompetitor({
          username: a.username,
          ...(projectId ? { projectId } : {}),
        }),
      );
    }),
  );

  tool(
    "set_deal",
    {
      title: "Record a closed deal",
      description:
        "Record what a closed deal was worth (deposit, commission... in USD). The lead becomes a customer and the value " +
        "is credited to the sources that found it (see source_performance). value null clears the deal.",
      inputSchema: z.object({
        project: z.string(),
        username: z.string(),
        value: z.number().min(0).nullable(),
      }),
    },
    guard(async (a) => {
      const ok = await rt.scrapers.setDeal({
        projectId: await projectFor(rt, a.project),
        username: a.username,
        value: a.value,
      });
      return ok ? json({ recorded: true }) : fail(`@${a.username} is not a lead in this project`);
    }),
  );

  tool(
    "similar_leads",
    {
      title: "Find look-alikes",
      description:
        "Accounts in the project whose name, category and bio read most like the given one (trigram similarity). " +
        "Use it on the owner's best customers to find more like them.",
      inputSchema: z.object({
        project: z.string(),
        username: z.string(),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) =>
      json({
        similar: await rt.scrapers.similarLeads(
          await projectFor(rt, a.project),
          a.username,
          a.limit,
        ),
      }),
    ),
  );

  tool(
    "build_personas",
    {
      title: "Find audience segments",
      description:
        "With the server's AI key: read a sample of the project's bios, find 3-8 audience segments with the words " +
        "that mark them, save them, and assign every lead. Then list_leads(persona=...) and persona revenue in " +
        "source_performance's sibling report on the dashboard.",
      inputSchema: z.object({ project: z.string() }),
    },
    guard(async (a) => {
      if (!rt.scrapers.scoringAvailable)
        return fail(
          "This server has no ANTHROPIC_API_KEY. Read list_leads and segment them yourself.",
        );
      return json(await rt.scrapers.buildPersonas(await projectFor(rt, a.project)));
    }),
  );

  tool(
    "search_places",
    {
      title: "Find businesses on Google Maps",
      description:
        "Search Google Maps (through Apify, about $4 per 1000 places) for businesses such as exchange offices, " +
        "brokers or trading academies in a place, and keep them in the project. Then analyze_places reads their " +
        "websites for Instagram accounts and emails, and places_to_leads turns those accounts into leads.",
      inputSchema: z.object({
        project: z.string(),
        query: z.string().min(2).max(100),
        location: z.string().min(2).max(100),
        limit: z.number().int().min(1).max(200).default(30),
      }),
    },
    guard(async (a) =>
      json(
        await rt.scrapers.searchPlaces({
          projectId: await projectFor(rt, a.project),
          query: a.query,
          location: a.location,
          limit: a.limit,
        }),
      ),
    ),
  );

  tool(
    "list_places",
    {
      title: "Businesses found",
      description:
        "The project's Google Maps businesses with phone, website, rating, Instagram and emails found.",
      inputSchema: z.object({
        project: z.string(),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) =>
      json({
        places: await rt.scrapers.listPlaces(await projectFor(rt, a.project), { limit: a.limit }),
      }),
    ),
  );

  tool(
    "analyze_places",
    {
      title: "Read businesses' websites",
      description:
        "Read up to 20 businesses' websites (not read yet) for their Instagram account and emails.",
      inputSchema: z.object({ project: z.string() }),
    },
    guard(async (a) => json(await rt.scrapers.analyzePlaces(await projectFor(rt, a.project), 20))),
  );

  tool(
    "places_to_leads",
    {
      title: "Turn businesses into leads",
      description:
        "Start a job for the Instagram accounts found on businesses' websites, so they become leads.",
      inputSchema: z.object({ project: z.string() }),
    },
    guard(async (a) => {
      const r = await rt.scrapers.placesToLeads(await projectFor(rt, a.project));
      if (r.jobId) opts.onJobStarted?.(r.jobId);
      return json(r);
    }),
  );

  tool(
    "watch_site",
    {
      title: "Watch a competitor's page",
      description:
        "Watch a competitor's web page (prices, commissions, offers). It is read daily; when its text changes the " +
        "owner is alerted with the lines added and removed. Pass remove_id to stop watching. Lists all watches.",
      inputSchema: z.object({
        url: z.string().min(4).max(500).optional(),
        label: z.string().max(100).optional(),
        remove_id: z.string().uuid().optional(),
      }),
    },
    guard(async (a) => {
      if (a.remove_id) await rt.scrapers.removeSiteWatch(a.remove_id);
      if (a.url) {
        await rt.scrapers.addSiteWatch({ url: a.url, label: a.label ?? null });
        await rt.scrapers.checkSiteWatches();
      }
      const watches = await rt.scrapers.listSiteWatches();
      return json({
        watches: watches.map((w) => ({
          id: w.id,
          url: w.url,
          label: w.label,
          lastCheckedAt: w.lastCheckedAt,
          lastChangedAt: w.lastChangedAt,
          lastDiff: w.lastDiff,
          error: w.error,
        })),
      });
    }),
  );

  tool(
    "broker_summary",
    {
      title: "What the broker reported",
      description:
        "Totals of the broker's events (registrations, first deposits, deposits, commissions) and how many matched a " +
        "lead. Matched deposits and commissions set the lead's deal value automatically.",
      inputSchema: z.object({ days: z.number().int().min(1).max(3650).optional() }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) =>
      json(
        await rt.scrapers.brokerSummary(
          a.days ? { since: new Date(Date.now() - a.days * 86_400_000) } : {},
        ),
      ),
    ),
  );

  tool(
    "partners",
    {
      title: "Partner network",
      description:
        "List partners with clicks, registrations, first deposits, deposits, commission and their share; or add one " +
        "(name, optional instagram, share_percent, code). Their tracking link is APP_URL/r/<code>.",
      inputSchema: z.object({
        add: z
          .object({
            name: z.string().min(1).max(100),
            instagram: z.string().optional(),
            share_percent: z.number().min(0).max(100).default(0),
            code: z
              .string()
              .regex(/^[A-Za-z0-9_-]{3,24}$/)
              .optional(),
          })
          .optional(),
      }),
    },
    guard(async (a) => {
      if (a.add)
        await rt.scrapers.createPartner({
          name: a.add.name,
          instagram: a.add.instagram ?? null,
          sharePercent: a.add.share_percent,
          ...(a.add.code ? { code: a.add.code } : {}),
        });
      const list = await rt.scrapers.partnerStats();
      return json({ partners: list.map(({ portalToken: _t, ...p }) => p) });
    }),
  );

  tool(
    "recruit_candidates",
    {
      title: "Who to invite as a partner",
      description:
        "Leads with an engaged audience (5k+ followers), ranked by growth, the project's model and AI score, who are " +
        "not partners yet. The owner contacts them.",
      inputSchema: z.object({
        project: z.string(),
        limit: z.number().int().min(1).max(50).default(15),
      }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) =>
      json({
        candidates: await rt.scrapers.recruitCandidates(await projectFor(rt, a.project), a.limit),
      }),
    ),
  );

  tool(
    "own_posts",
    {
      title: "The owner's own posts",
      description:
        "The owner's Instagram posts (connected through the Graph API) with likes, comments, comments showing buying " +
        "interest, and the leads, customers and revenue each brought; plus the latest interested comments. " +
        "sync=true reads new posts and comments first and adds interested commenters to the project as leads.",
      inputSchema: z.object({ project: z.string(), sync: z.boolean().default(false) }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const synced = a.sync ? await rt.scrapers.syncOwnAccount(projectId) : null;
      return json({
        connected: rt.scrapers.ownAccountAvailable,
        synced,
        posts: await rt.scrapers.ownPostPerformance(projectId),
        hot_comments: await rt.scrapers.hotComments(20),
      });
    }),
  );

  tool(
    "inbox",
    {
      title: "Direct messages",
      description:
        "The owner's Instagram direct messages: without thread, the conversations with unread counts; with thread, " +
        "its messages (marks them read) and, with draft=true, a suggested reply for the owner to review.",
      inputSchema: z.object({
        thread: z.string().optional(),
        draft: z.boolean().default(false),
        offer: z.string().optional().describe("What the owner offers, to shape the draft"),
      }),
    },
    guard(async (a) => {
      if (!a.thread) return json({ threads: await rt.scrapers.listThreads(50) });
      const messages = await rt.scrapers.threadMessages(a.thread);
      const draft = a.draft ? await rt.scrapers.draftReply(a.thread, a.offer ?? "") : null;
      return json({ messages, draft });
    }),
  );

  tool(
    "send_dm",
    {
      title: "Send a reply to a direct message",
      description:
        "Sends a reply in an existing conversation. Only call this when the owner has explicitly asked to send this " +
        "exact text. Meta allows it within 24 hours of the person's last message; texts promising profits or no risk are refused.",
      inputSchema: z.object({ thread: z.string(), text: z.string().min(1).max(1000) }),
      // A sent message cannot be taken back.
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    guard(async (a) => json({ sent: await rt.scrapers.sendReply(a.thread, a.text) })),
  );

  tool(
    "content_plan",
    {
      title: "Weekly content plan",
      description:
        "A week of content and three reel scripts built from what brings money: the owner's best posts, rising topics, " +
        "fast-growing competitors and the project's segments. new=false returns the last saved plan.",
      inputSchema: z.object({ project: z.string(), new: z.boolean().default(true) }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      return json({
        plan: a.new
          ? await rt.scrapers.contentPlan(projectId)
          : await rt.scrapers.savedContentPlan(projectId),
      });
    }),
  );

  tool(
    "market_index",
    {
      title: "Market index",
      description:
        "Competitor follower growth over 30 days, the fastest-rising accounts in the owner's data, and the share of new " +
        "leads mentioning gold, crypto, stocks, forex, education or signals, month by month.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    guard(async () => json(await rt.scrapers.marketIndex())),
  );

  tool(
    "spir_engine",
    {
      title: "Spir engine status and runs",
      description:
        "The Spir engine reads public accounts slowly from the owner's home connection, free: a crawl from seed " +
        "accounts that follows the accounts they mention while they stay on topic, or a slow read of a list. " +
        "Returns its state (running, resting, quiet hours, daily cap, no worker), speed settings and recent runs; " +
        "with run, that run's counts and the accounts it read.",
      inputSchema: z.object({ run: z.string().optional().describe("Run id for its details") }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) => {
      if (a.run) {
        const detail = await rt.scrapers.engineRun(a.run);
        if (!detail) return fail("Run not found");
        return json({ ...detail, dataset: await rt.scrapers.engineDataset(a.run, { limit: 100 }) });
      }
      return json({
        status: await rt.scrapers.engineStatus(),
        runs: await rt.scrapers.listEngineRuns(20),
      });
    }),
  );

  tool(
    "spir_engine_start",
    {
      title: "Start a Spir engine run",
      description:
        "Starts a slow, free run on the owner's home connection. depth 0 reads the seeds only; 1 also the " +
        "accounts they mention; 2 one step further. keywords keep the crawl on topic (an account is accepted and " +
        "followed only if a keyword is in its name, bio, category or captions). Accepted accounts go to the project " +
        `as leads. ${COMPLIANCE}`,
      inputSchema: z.object({
        project: z.string().describe("Project name or id; created if it does not exist"),
        name: z.string().max(80),
        seeds: z.array(z.string()).min(1).max(5000),
        keywords: z.array(z.string()).max(30).optional(),
        depth: z.number().int().min(0).max(5).default(2),
        max_accounts: z.number().int().min(1).max(50_000).default(500),
        min_followers: z.number().int().min(0).default(0),
      }),
    },
    guard(async (a) => {
      const run = await rt.scrapers.createEngineRun({
        name: a.name,
        projectId: await projectFor(rt, a.project),
        seeds: a.seeds,
        ...(a.keywords ? { keywords: a.keywords } : {}),
        maxDepth: a.depth,
        maxAccounts: a.max_accounts,
        minFollowers: a.min_followers,
      });
      return json({ run_id: run.id, status: await rt.scrapers.engineStatus() });
    }),
  );

  tool(
    "train_model",
    {
      title: "Train the project's own model",
      description:
        "Train the project's prediction model on the owner's decisions (customers and interested vs rejected) and give " +
        "every lead a win probability (list_leads min_win_prob). Says how many more decisions it needs when there are too few. " +
        "Also returns how well the AI score and the model rank real outcomes (AUC).",
      inputSchema: z.object({ project: z.string() }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const trained = await rt.scrapers.trainProjectModel(projectId);
      return json({ trained, evaluation: await rt.scrapers.evaluateScoring(projectId) });
    }),
  );

  tool(
    "budget_plan",
    {
      title: "Plan the collection budget",
      description:
        "Split the remaining Apify budget across the project's sources by the customers they brought (Bayesian close " +
        "rate, 80% exploit, 20% explore). apply=true applies it to the competitor monitors: losers are paused, the others " +
        "collect what their share buys. Only apply when the owner agreed.",
      inputSchema: z.object({
        project: z.string(),
        budget_usd: z.number().min(0).max(10_000).optional(),
        apply: z.boolean().default(false),
      }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      const usage = await rt.apifyUsage().catch(() => null);
      const budget = a.budget_usd ?? (usage ? Math.max(0, usage.allowedUsd - usage.usedUsd) : 5);
      const plan = await rt.scrapers.budgetPlan(projectId, budget);
      const applied = a.apply ? await rt.scrapers.applyBudgetPlan(projectId, plan.lines) : null;
      return json({ plan, applied });
    }),
  );

  tool(
    "suggest_sources",
    {
      title: "Find new sources from customers' follows",
      description:
        "Read who the project's best leads follow (Apify, about $2.5 per 1000 accounts read; dry_run=true gives the cost " +
        "only) and return accounts followed by two or more of them that are not watched yet. Then watch_competitor them.",
      inputSchema: z.object({ project: z.string(), dry_run: z.boolean().default(true) }),
    },
    guard(async (a) => {
      const projectId = await projectFor(rt, a.project);
      if (a.dry_run)
        return json({
          estimatedCostUsd: rt.scrapers.suggestCost(),
          last: await rt.scrapers.lastSuggestions(projectId),
        });
      return json(await rt.scrapers.suggestSources(projectId));
    }),
  );

  tool(
    "weekly_plan",
    {
      title: "The weekly plan",
      description:
        "Write this week's plan for a project (model retrained, revenue by source, budget changes, competitors, who to " +
        "contact first), or approve a plan by id when the owner says so. Budget changes apply only on approval.",
      inputSchema: z.object({
        project: z.string(),
        approve_id: z
          .string()
          .regex(/^[a-f0-9]{12}$/)
          .optional(),
      }),
    },
    guard(async (a) => {
      if (a.approve_id) return json(await rt.scrapers.approvePlan(a.approve_id));
      const projectId = await projectFor(rt, a.project);
      const usage = await rt.apifyUsage().catch(() => null);
      return json(
        await rt.scrapers.weeklyPlan(
          projectId,
          usage ? Math.max(0, usage.allowedUsd - usage.usedUsd) : 5,
        ),
      );
    }),
  );

  tool(
    "check_message",
    {
      title: "Check a message for financial-promotion red flags",
      description:
        "Before the owner sends a message about trading: flags promised or guaranteed returns, 'risk-free', 100% " +
        "success claims, time pressure, license claims and a missing risk warning (Arabic and English). " +
        "ok=false means do not send it as written. A check, not legal advice. Run it on every message you draft.",
      inputSchema: z.object({ text: z.string().min(1).max(4000) }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) => json(checkMessage(a.text))),
  );

  tool(
    "read_page",
    {
      title: "Read a web page",
      description:
        "Read any public web page: title, description, language, readable text (up to 15k characters), links, " +
        "emails, phone numbers and the social accounts it links to. robots.txt is honored and internal addresses " +
        "are refused. Use it to look at a lead's website, a competitor's offer or any link the owner sends.",
      inputSchema: z.object({ url: z.string().min(4).max(2000) }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async (a) => json(await rt.readPage(a.url))),
  );

  tool(
    "store_tools",
    {
      title: "List the store's tools",
      description:
        "Every collection tool of the platform («المتجر»): id, name, platform, what it gives, price and how it runs " +
        "(job: leads into a project, use start_job; tool: a dataset, use run_store_tool; page: a dashboard window).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    guard(async () =>
      json({
        tools: STORE_TOOLS.map((t) => ({
          id: t.id,
          name: t.name,
          category: t.category,
          summary: t.summary,
          output: t.output,
          pricing: t.pricing,
          run: t.run,
        })),
        available: rt.scrapers.toolAvailability(),
      }),
    ),
  );

  tool(
    "run_store_tool",
    {
      title: "Run a store tool (ads, YouTube or TikTok comments)",
      description:
        "Runs fb-ads (Meta Ad Library: who advertises trading in a country; query = keywords or a Facebook page URL), " +
        "youtube-comments (free; query = video URL) or tiktok-comments (Apify; query = video URL). Waits for the " +
        "results and returns the run with its first results, the ones showing interest (or ads still running) first. " +
        "Paid tools spend the Apify credit: say the estimated cost before running. Nothing is sent to anyone.",
      inputSchema: z.object({
        tool: z.enum(["fb-ads", "youtube-comments", "tiktok-comments"]),
        query: z.string().min(1).max(500),
        country: z.string().max(3).optional().describe("fb-ads: 2-letter country code or ALL"),
        limit: z.number().int().min(1).max(1000).default(100),
      }),
      annotations: { openWorldHint: true },
    },
    guard(async (a) => {
      const run = await rt.scrapers.runTool({
        tool: a.tool,
        query: a.query,
        limit: a.limit,
        ...(a.country ? { country: a.country } : {}),
      });
      const items = await rt.scrapers.toolRunItems(run.id, { limit: 50 });
      return json({ run, items: items.map((i) => ({ flagged: i.flagged, ...i.data })) });
    }),
  );

  tool(
    "rae_relay_capture",
    {
      title: "Turn a website into an API client (on the owner's computer)",
      description:
        "Sends a sealed request to the owner's reverse-api-engineer bridge through ntfy: a browser on their " +
        "computer captures the public site's traffic and the AI model they chose writes a typed API client. " +
        "Takes several minutes; returns a job_id at once: call rae_relay_result with it after 2-3 minutes. " +
        "Instagram, TikTok and Meta sites are refused. Needs RAE_RELAY_SECRET on the platform and the bridge " +
        "running with --relay. Write the goal as the data wanted, not the clicks.",
      inputSchema: z.object({
        url: z.string().min(8).max(2000),
        prompt: z.string().min(3).max(2000),
        headless: z.boolean().default(true),
        model: z.string().max(120).optional(),
      }),
      annotations: { openWorldHint: true },
    },
    guard(async (a) =>
      json(
        await rt.scrapers.raeRelayStart({
          url: a.url,
          prompt: a.prompt,
          headless: a.headless,
          ...(a.model ? { model: a.model } : {}),
        }),
      ),
    ),
  );

  tool(
    "rae_relay_engineer",
    {
      title: "Improve a generated API client from its saved capture",
      description:
        "Asks the owner's bridge to rewrite a past run's client from the same capture, without browsing again " +
        "(fresh=true starts over from the capture). Returns a job_id for rae_relay_result.",
      inputSchema: z.object({
        run_id: z.string().max(80),
        prompt: z.string().max(2000).default(""),
        fresh: z.boolean().default(false),
      }),
      annotations: { openWorldHint: true },
    },
    guard(async (a) => json(await rt.scrapers.raeRelayEngineer(a))),
  );

  tool(
    "rae_relay_result",
    {
      title: "Result of a reverse-api-engineer run",
      description:
        "State of a relayed run (sent, accepted, done, failed) and, once done, the generated client's files " +
        "(code and README). Generated code is model-written: show it to the owner and let them review it.",
      inputSchema: z.object({ job_id: z.string().uuid() }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) =>
      json(
        (await rt.scrapers.raeRelayResult(a.job_id)) ?? {
          error: "تشغيل غير معروف أو انتهت مدته (يوم).",
        },
      ),
    ),
  );

  tool(
    "deep_contacts",
    {
      title: "Search deeper for leads' email and phone",
      description:
        "For leads with no email and no phone (business, verified or 10k+ accounts only): reads their own website " +
        "(home, contact and about pages) and their other accounts' descriptions, and with reread=true first reads " +
        "the profiles again through Apify (≈ $1.60 per 1,000, say the cost first). Public information only; the " +
        "do-not-contact list is respected; each account is searched once per 30 days. Run again while remaining > 0.",
      inputSchema: z.object({
        project_id: z.string().uuid().optional(),
        job_id: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(300).default(60),
        reread: z.boolean().default(false),
      }),
      annotations: { openWorldHint: true },
    },
    guard(async (a) =>
      json(
        await rt.scrapers.deepContactSearch({
          ...(a.project_id ? { projectId: a.project_id } : {}),
          ...(a.job_id ? { jobId: a.job_id } : {}),
          limit: a.limit,
          reread: a.reread,
          budgetMs,
        }),
      ),
    ),
  );

  tool(
    "add_account",
    {
      title: "Add a lead's account on another platform",
      description:
        "Attach a lead's TikTok, YouTube, Telegram, X, Facebook, LinkedIn or website by its address. YouTube channels " +
        "and public Telegram channels are then read through their official APIs (name, description, subscribers or members). " +
        "lead_detail lists every account a lead has.",
      inputSchema: z.object({ username: z.string(), url: z.string().max(500) }),
    },
    guard(async (a) => {
      const r = await rt.scrapers.addAccount({ username: a.username, url: a.url });
      if (r.ok) return json({ account: r.account });
      return fail(
        r.reason === "taken"
          ? "That account is already linked to another lead"
          : r.reason === "no_lead"
            ? `@${a.username} is not a collected account`
            : "Not an account address on a known platform",
      );
    }),
  );

  tool(
    "link_accounts",
    {
      title: "Link leads' other platforms",
      description:
        "Scan the bios and links of a project's leads for their accounts on other platforms (no network), link them, " +
        "and read up to `read` of them through the official connectors. New leads are linked automatically. " +
        "same_username=true instead looks for the same username on Telegram, TikTok, YouTube, Threads and Snapchat " +
        "(one lead with `username`, or the project's 20 best leads): a page that links back to the lead's Instagram is " +
        "linked; the rest come back as possible_accounts in lead_detail. Same username is not the same person: tell the " +
        "owner, and link one with add_account only after they confirm.",
      inputSchema: z.object({
        project: z.string(),
        read: z.number().int().min(0).max(200).default(30),
        same_username: z.boolean().default(false),
        username: z.string().optional().describe("One lead, for same_username"),
      }),
    },
    guard(async (a) => {
      if (a.same_username) {
        const r = a.username
          ? await rt.scrapers.findSameUsername(a.username, { force: true })
          : await rt.scrapers.findSameUsernameForProject(await projectFor(rt, a.project), {
              limit: 20,
            });
        if (!r.ok)
          return fail(
            r.reason === "disabled"
              ? "The same-username check is off (USERNAME_PROBE=off)"
              : `@${a.username} is not a collected account`,
          );
        return json(r);
      }
      return json(
        await rt.scrapers.linkProjectAccounts(await projectFor(rt, a.project), { read: a.read }),
      );
    }),
  );

  tool(
    "source_performance",
    {
      title: "Revenue by source",
      description:
        "For each source of a project (a competitor's followers, a post, a hashtag, an upload): accounts found, with " +
        "contact, reached, interested, customers, revenue (split evenly when an account came from several sources), " +
        "estimated collection cost, return per dollar, close rate, cost per customer and days to close. Use it to decide " +
        "which competitors to mine more and which to stop.",
      inputSchema: z.object({
        project: z.string(),
        days: z
          .number()
          .int()
          .min(1)
          .max(3650)
          .optional()
          .describe("Only leads collected in the last N days"),
      }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) =>
      json(
        await rt.scrapers.sourcePerformance(await projectFor(rt, a.project), {
          ...(a.days ? { since: new Date(Date.now() - a.days * 86_400_000) } : {}),
        }),
      ),
    ),
  );

  tool(
    "list_monitors",
    {
      title: "Competitor monitors",
      description: "List competitor monitors with their schedule and last run.",
      inputSchema: z.object({ project: z.string().optional() }),
      annotations: { readOnlyHint: true },
    },
    guard(async (a) => {
      const projectId = a.project ? await projectFor(rt, a.project) : undefined;
      return json({ monitors: await rt.scrapers.listMonitors(projectId) });
    }),
  );

  server.registerResource(
    "projects",
    "projects://list",
    { title: "Projects", mimeType: "application/json" },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(await rt.scrapers.listProjects()),
        },
      ],
    }),
  );

  server.registerResource(
    "latest-leads",
    new ResourceTemplate("leads://{project}/latest", { list: undefined }),
    { title: "Latest leads of a project", mimeType: "application/json" },
    async (uri, vars) => {
      const projectId = await projectFor(rt, decodeURIComponent(String(vars.project)));
      const leads = await rt.scrapers.listLeads({ projectId, limit: 100 });
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(leads) }],
      };
    },
  );

  server.registerResource(
    "job-summary",
    new ResourceTemplate("jobs://{id}/summary", { list: undefined }),
    { title: "Job summary", mimeType: "application/json" },
    async (uri, vars) => {
      const job = await rt.scrapers.getJob(String(vars.id));
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(job) }],
      };
    },
  );

  server.registerPrompt(
    "find_partners",
    {
      title: "Find partner accounts",
      description:
        "Collect accounts around a competitor, rank them for a partnership and put the best in a sheet.",
      argsSchema: z.object({
        source: z.string().describe("Competitor profile, post or hashtag"),
        project: z.string(),
        criteria: z.string().describe("What a good partner looks like"),
        top: z.string().optional().describe("How many to export (default 50)"),
      }),
    },
    ({ source, project, criteria, top }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Use the scrapers tools. 1) start_job with source "${source}" in project "${project}". ` +
              "2) Poll get_job every few seconds until it is done. " +
              `3) Score the leads against: "${criteria}" — with score_leads if available, otherwise read list_leads and judge them yourself. ` +
              `4) export_leads the best ${top ?? "50"} business accounts to Google Sheets and give me the link with a short summary.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "audience_report",
    {
      title: "Audience report",
      description:
        "Summarise who a job collected: segments, languages, countries and the strongest accounts.",
      argsSchema: z.object({ project: z.string(), job_id: z.string() }),
    },
    ({ project, job_id }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Read list_leads for project "${project}" and job ${job_id} (page through all of it). ` +
              "Write a short Arabic report: segment split, languages and countries, the 10 strongest accounts and why, and three content ideas. Use only the data.",
          },
        },
      ],
    }),
  );

  return server;
}
