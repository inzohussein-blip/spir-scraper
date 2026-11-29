import { accountCandidates, accounts, leads, people, profiles } from "@scrapers/db";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { linkedAccounts, parseAccountUrl } from "../../extract/index.js";
import type { Core } from "../core.js";

import type { CoreSelf } from "./context.js";

/** A lead's accounts on other platforms. */
export function accountsMethods(core: Core, api: () => CoreSelf) {
  const { db, connectors, linkAccounts, refreshAccount } = core;
  const probe = core.deps.usernameProbe;

  /** Lower case letters and digits only, for comparing display names. */
  const norm = (s: string | null | undefined) =>
    (s ?? "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}]+/gu, "");

  async function personFor(igUserId: string, personId: string | null) {
    if (personId) return personId;
    const [person] = await db.insert(people).values({}).returning({ id: people.id });
    if (!person) return null;
    await db.update(profiles).set({ personId: person.id }).where(eq(profiles.igUserId, igUserId));
    return person.id;
  }

  /** Links a candidate to the lead's person; false when the account belongs to someone else. */
  async function linkCandidate(c: {
    profileId: string;
    platform: string;
    handle: string;
    url: string;
  }): Promise<boolean> {
    const [p] = await db
      .select({ personId: profiles.personId })
      .from(profiles)
      .where(eq(profiles.igUserId, c.profileId));
    if (!p) return false;
    const personId = await personFor(c.profileId, p.personId);
    if (!personId) return false;
    const ref = parseAccountUrl(c.url);
    if (!ref || ref.platform === "instagram") return false;
    const [existing] = await db
      .select({ personId: accounts.personId })
      .from(accounts)
      .where(and(eq(accounts.platform, ref.platform), eq(accounts.handle, ref.handle)));
    if (existing) return existing.personId === personId;
    const added = await linkAccounts(personId, [ref], "username_match");
    for (const a of added) if (connectors.has(a.platform)) await refreshAccount(a.id);
    return true;
  }

  return {
    /** A lead's person's accounts on other platforms. */
    async personAccounts(username: string) {
      const [p] = await db
        .select({ personId: profiles.personId })
        .from(profiles)
        .where(eq(profiles.username, username.replace(/^@/, "").toLowerCase()));
      if (!p?.personId) return [];
      return db
        .select()
        .from(accounts)
        .where(eq(accounts.personId, p.personId))
        .orderBy(accounts.platform, accounts.handle);
    },

    /**
     * Adds an account on another platform to a lead (pasted by the owner),
     * then reads it if a connector exists. Returns null for an address that
     * is not an account, or the account when it already belongs to someone else.
     */
    async addAccount(input: { username: string; url: string }) {
      const ref = parseAccountUrl(input.url);
      if (!ref || ref.platform === "instagram")
        return { ok: false as const, reason: "not_account" };
      const [p] = await db
        .select({ igUserId: profiles.igUserId, personId: profiles.personId })
        .from(profiles)
        .where(eq(profiles.username, input.username.replace(/^@/, "").toLowerCase()));
      if (!p) return { ok: false as const, reason: "no_lead" };
      let personId = p.personId;
      if (!personId) {
        const [person] = await db.insert(people).values({}).returning({ id: people.id });
        personId = person?.id ?? null;
        await db.update(profiles).set({ personId }).where(eq(profiles.igUserId, p.igUserId));
      }
      if (!personId) return { ok: false as const, reason: "no_lead" };
      const [existing] = await db
        .select()
        .from(accounts)
        .where(and(eq(accounts.platform, ref.platform), eq(accounts.handle, ref.handle)));
      if (existing && existing.personId !== personId)
        return { ok: false as const, reason: "taken", account: existing };
      const [added] = existing ? [existing] : await linkAccounts(personId, [ref], "manual");
      if (!added) return { ok: false as const, reason: "not_account" };
      return { ok: true as const, account: await refreshAccount(added.id) };
    },

    /**
     * Reads accounts found in bios that were never read, for the platforms with
     * a connector (the daily task). YouTube's free quota covers about 10,000 a day.
     */
    async refreshPendingAccounts(limit = 200) {
      // Paid connectors (TikTok through Apify) are read only when the owner asks.
      const platforms = [...connectors.values()].filter((c) => !c.paid).map((c) => c.platform);
      if (platforms.length === 0) return 0;
      const pending = await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(isNull(accounts.fetchedAt), inArray(accounts.platform, platforms)))
        .orderBy(accounts.createdAt)
        .limit(limit);
      for (const a of pending) await refreshAccount(a.id);
      return pending.length;
    },

    /** Whether the same-username check is available (it needs the web reader). */
    usernameProbeEnabled() {
      return !!probe;
    },

    /**
     * Looks for the lead's Instagram username on other platforms (Telegram,
     * TikTok, YouTube, Threads, Snapchat). A page that links back to the lead's
     * Instagram is linked at once; the rest wait for the owner as suggestions.
     * A lead is checked at most once in 30 days unless `force`.
     */
    async findSameUsername(username: string, opts: { force?: boolean; now?: Date } = {}) {
      if (!probe) return { ok: false as const, reason: "disabled" as const };
      const u = username.replace(/^@/, "").toLowerCase();
      const [p] = await db
        .select({
          igUserId: profiles.igUserId,
          fullName: profiles.fullName,
        })
        .from(profiles)
        .where(eq(profiles.username, u));
      if (!p) return { ok: false as const, reason: "no_lead" as const };
      const now = opts.now ?? new Date();
      if (!opts.force) {
        const [recent] = await db
          .select({ id: accountCandidates.id })
          .from(accountCandidates)
          .where(
            and(
              eq(accountCandidates.profileId, p.igUserId),
              gte(accountCandidates.checkedAt, new Date(now.getTime() - 30 * 86_400_000)),
            ),
          )
          .limit(1);
        if (recent)
          return {
            ok: true as const,
            checked: false,
            candidates: await this.sameUsernameCandidates(u),
          };
      }
      const hits = await probe(u, { instagram: u });
      let linked = 0;
      for (const h of hits) {
        if (h.state !== "found") continue;
        const sameName =
          !!p.fullName &&
          norm(p.fullName).length >= 4 &&
          norm(h.displayName).includes(norm(p.fullName));
        const evidence = h.linksBack ? "links_back" : sameName ? "name" : "username";
        const [prev] = await db
          .select({ status: accountCandidates.status })
          .from(accountCandidates)
          .where(
            and(
              eq(accountCandidates.profileId, p.igUserId),
              eq(accountCandidates.platform, h.platform),
              eq(accountCandidates.handle, h.handle),
            ),
          );
        // The owner's answer stands; a page that links back confirms itself.
        let status = prev?.status ?? "possible";
        if (status === "possible" && evidence === "links_back") {
          if (await linkCandidate({ profileId: p.igUserId, ...h })) {
            status = "confirmed";
            linked++;
          }
        }
        await db
          .insert(accountCandidates)
          .values({
            profileId: p.igUserId,
            platform: h.platform,
            handle: h.handle,
            url: h.url,
            displayName: h.displayName ?? null,
            bio: h.bio ?? null,
            evidence,
            status,
            checkedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              accountCandidates.profileId,
              accountCandidates.platform,
              accountCandidates.handle,
            ],
            set: {
              url: h.url,
              displayName: h.displayName ?? null,
              bio: h.bio ?? null,
              evidence,
              status,
              checkedAt: now,
            },
          });
      }
      if (!hits.some((h) => h.state === "found")) {
        // Remembers the check so the 30-day pause also covers leads with nothing found.
        await db
          .insert(accountCandidates)
          .values({
            profileId: p.igUserId,
            platform: "none",
            handle: u,
            url: "",
            evidence: "username",
            status: "rejected",
            checkedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              accountCandidates.profileId,
              accountCandidates.platform,
              accountCandidates.handle,
            ],
            set: { checkedAt: now },
          });
      }
      await api().audit({
        actor: "owner",
        action: "accounts.same_username",
        detail: {
          username: u,
          found: hits.filter((h) => h.state === "found").length,
          unknown: hits.filter((h) => h.state === "unknown").length,
          linked,
        },
      });
      return {
        ok: true as const,
        checked: true,
        found: hits.filter((h) => h.state === "found").length,
        unknown: hits.filter((h) => h.state === "unknown").map((h) => h.platform),
        linked,
        candidates: await this.sameUsernameCandidates(u),
      };
    },

    /** The suggestions waiting for the owner, and the ones they answered. */
    async sameUsernameCandidates(username: string) {
      return db
        .select({
          id: accountCandidates.id,
          platform: accountCandidates.platform,
          handle: accountCandidates.handle,
          url: accountCandidates.url,
          displayName: accountCandidates.displayName,
          bio: accountCandidates.bio,
          evidence: accountCandidates.evidence,
          status: accountCandidates.status,
          checkedAt: accountCandidates.checkedAt,
        })
        .from(accountCandidates)
        .innerJoin(profiles, eq(profiles.igUserId, accountCandidates.profileId))
        .where(
          and(
            eq(profiles.username, username.replace(/^@/, "").toLowerCase()),
            sql`${accountCandidates.platform} <> 'none'`,
          ),
        )
        .orderBy(desc(accountCandidates.checkedAt), accountCandidates.platform);
    },

    /** The owner's answer to a suggestion: confirm links the account to the lead. */
    async answerCandidate(id: string, answer: "confirm" | "reject") {
      const [c] = await db.select().from(accountCandidates).where(eq(accountCandidates.id, id));
      if (!c) return { ok: false as const, reason: "not_found" as const };
      if (answer === "confirm" && !(await linkCandidate(c)))
        return { ok: false as const, reason: "taken" as const };
      await db
        .update(accountCandidates)
        .set({ status: answer === "confirm" ? "confirmed" : "rejected" })
        .where(eq(accountCandidates.id, id));
      await api().audit({
        actor: "owner",
        action: `accounts.candidate.${answer}`,
        detail: { platform: c.platform, handle: c.handle },
      });
      return { ok: true as const };
    },

    /**
     * Runs the same-username check for a project's best leads (highest AI
     * score first) that were not checked in 30 days. Owner-started, small batches.
     */
    async findSameUsernameForProject(
      projectId: string,
      opts: { limit?: number; minScore?: number } = {},
    ) {
      if (!probe) return { ok: false as const, reason: "disabled" as const };
      const since = new Date(Date.now() - 30 * 86_400_000);
      const rows = await db
        .select({ username: profiles.username })
        .from(leads)
        .innerJoin(profiles, eq(profiles.igUserId, leads.profileId))
        .where(
          and(
            eq(leads.projectId, projectId),
            or(isNull(leads.aiScore), gte(leads.aiScore, opts.minScore ?? 60)),
            sql`not exists (select 1 from ${accountCandidates} c where c.profile_id = ${profiles.igUserId} and c.checked_at >= ${since.toISOString()}::timestamptz)`,
          ),
        )
        .orderBy(sql`${leads.aiScore} desc nulls last`)
        .limit(Math.min(opts.limit ?? 20, 50));
      let found = 0;
      let linked = 0;
      for (const r of rows) {
        const res = await this.findSameUsername(r.username);
        if (res.ok && res.checked) {
          found += res.found ?? 0;
          linked += res.linked ?? 0;
        }
      }
      return { ok: true as const, checked: rows.length, found, linked };
    },

    async removeAccount(id: string) {
      await db.delete(accounts).where(eq(accounts.id, id));
    },

    /**
     * Finds other-platform accounts in the bios and links of a project's leads
     * (no network: only what is already stored), then reads up to `read` of
     * them through the connectors. For leads collected before this existed.
     */
    async linkProjectAccounts(projectId: string, opts: { read?: number } = {}) {
      const rows = await db
        .select({
          igUserId: profiles.igUserId,
          personId: profiles.personId,
          bio: profiles.bio,
          externalUrl: profiles.externalUrl,
        })
        .from(leads)
        .innerJoin(profiles, eq(profiles.igUserId, leads.profileId))
        .where(eq(leads.projectId, projectId))
        .limit(20_000);
      let found = 0;
      const toRead: string[] = [];
      for (const r of rows) {
        const refs = linkedAccounts(r.bio, r.externalUrl);
        if (refs.length === 0) continue;
        let personId = r.personId;
        if (!personId) {
          const [person] = await db.insert(people).values({}).returning({ id: people.id });
          personId = person?.id ?? null;
          await db.update(profiles).set({ personId }).where(eq(profiles.igUserId, r.igUserId));
        }
        if (!personId) continue;
        const added = await linkAccounts(personId, refs, "bio_link");
        found += added.length;
        for (const a of added) if (connectors.has(a.platform)) toRead.push(a.id);
      }
      let read = 0;
      for (const id of toRead.slice(0, opts.read ?? 50)) {
        await refreshAccount(id);
        read++;
      }
      return { leads: rows.length, found, read };
    },

    /** How many of a project's leads have an account on each platform. */
    async platformCounts(projectId: string) {
      const rows = await db
        .select({ platform: accounts.platform, n: sql<number>`count(distinct ${leads.id})::int` })
        .from(leads)
        .innerJoin(profiles, eq(profiles.igUserId, leads.profileId))
        .innerJoin(accounts, eq(accounts.personId, profiles.personId))
        .where(eq(leads.projectId, projectId))
        .groupBy(accounts.platform);
      return Object.fromEntries(rows.map((r) => [r.platform, Number(r.n)])) as Record<
        string,
        number
      >;
    },
  };
}
