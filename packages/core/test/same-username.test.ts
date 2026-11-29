import { describe, expect, it } from "vitest";
import { uploadSource } from "../src/source.js";
import type { UsernameHit, UsernameProbe } from "../src/types.js";
import { FakeProvider, fakeProfile, setup } from "./helpers.js";

type T = Awaited<ReturnType<typeof setup>>;
const settle = async (t: T) => {
  for (let i = 0; i < 50; i++)
    if ((await t.scrapers.drain({ budgetMs: 5_000 })).activeJobs === 0) return;
};

describe("same username on other platforms", () => {
  it("links pages that point back, suggests the rest, and keeps the owner's answers", async () => {
    let calls = 0;
    const probe: UsernameProbe = async (username) => {
      calls++;
      const hit = (platform: string, extra: Partial<UsernameHit>): UsernameHit => ({
        platform,
        handle: username,
        url:
          platform === "telegram"
            ? `https://t.me/${username}`
            : platform === "tiktok"
              ? `https://www.tiktok.com/@${username}`
              : `https://www.youtube.com/@${username}`,
        state: "found",
        ...extra,
      });
      return [
        hit("telegram", { displayName: "Telegram: Contact @user1", linksBack: true }),
        hit("tiktok", { displayName: "User 1 (@user1) | TikTok" }),
        hit("youtube", { displayName: "someone else" }),
        { platform: "threads", handle: username, url: "", state: "unknown" },
        { platform: "snapchat", handle: username, url: "", state: "absent" },
      ];
    };
    const t = await setup(
      [new FakeProvider("worker", ["profile"], { profile: fakeProfile })],
      undefined,
      { usernameProbe: probe },
    );
    try {
      const p = await t.scrapers.createProject({ name: "p", owner: "o" });
      await t.scrapers.startJob({ projectId: p.id, source: uploadSource(["user1"]), limit: 5 });
      await settle(t);

      const r = await t.scrapers.findSameUsername("@user1");
      expect(r).toMatchObject({
        ok: true,
        checked: true,
        found: 3,
        linked: 1,
        unknown: ["threads"],
      });
      const byPlatform = Object.fromEntries((r.ok ? r.candidates : []).map((c) => [c.platform, c]));
      expect(byPlatform.telegram).toMatchObject({ status: "confirmed", evidence: "links_back" });
      expect(byPlatform.tiktok).toMatchObject({ status: "possible", evidence: "name" });
      expect(byPlatform.youtube).toMatchObject({ status: "possible", evidence: "username" });
      expect(byPlatform.snapchat).toBeUndefined();
      expect((await t.scrapers.personAccounts("user1")).map((a) => a.platform)).toEqual([
        "telegram",
      ]);

      // The owner answers; a later check keeps the answers.
      expect(await t.scrapers.answerCandidate(byPlatform.tiktok?.id as string, "confirm")).toEqual({
        ok: true,
      });
      await t.scrapers.answerCandidate(byPlatform.youtube?.id as string, "reject");
      expect((await t.scrapers.personAccounts("user1")).map((a) => a.platform).sort()).toEqual([
        "telegram",
        "tiktok",
      ]);
      const again = await t.scrapers.findSameUsername("user1");
      expect(again).toMatchObject({ ok: true, checked: false });
      expect(calls).toBe(1);
      const forced = await t.scrapers.findSameUsername("user1", { force: true });
      const status = Object.fromEntries(
        (forced.ok ? forced.candidates : []).map((c) => [c.platform, c.status]),
      );
      expect(status).toEqual({ telegram: "confirmed", tiktok: "confirmed", youtube: "rejected" });

      expect(await t.scrapers.findSameUsername("nobody")).toEqual({ ok: false, reason: "no_lead" });
    } finally {
      await t.close();
    }
  });

  it("checks a project's best leads once in 30 days, and is off without a probe", async () => {
    const probe: UsernameProbe = async (username) => [
      { platform: "telegram", handle: username, url: `https://t.me/${username}`, state: "absent" },
    ];
    const t = await setup(
      [new FakeProvider("worker", ["profile"], { profile: fakeProfile })],
      undefined,
      { usernameProbe: probe },
    );
    const off = await setup([]);
    try {
      const p = await t.scrapers.createProject({ name: "p", owner: "o" });
      await t.scrapers.startJob({
        projectId: p.id,
        source: uploadSource(["user1", "user2", "user3"]),
        limit: 5,
      });
      await settle(t);
      expect(await t.scrapers.findSameUsernameForProject(p.id, { limit: 2 })).toMatchObject({
        ok: true,
        checked: 2,
        found: 0,
      });
      expect(await t.scrapers.findSameUsernameForProject(p.id)).toMatchObject({ checked: 1 });
      expect(await t.scrapers.findSameUsernameForProject(p.id)).toMatchObject({ checked: 0 });
      expect(off.scrapers.usernameProbeEnabled()).toBe(false);
      expect(await off.scrapers.findSameUsername("user1")).toEqual({
        ok: false,
        reason: "disabled",
      });
    } finally {
      await t.close();
      await off.close();
    }
  });
});
