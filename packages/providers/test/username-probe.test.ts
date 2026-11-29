import { describe, expect, it } from "vitest";
import { judge, PROBE_SITES, usernameProbe } from "../src/web/username-probe.js";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
const site = (p: string) => PROBE_SITES.find((s) => s.platform === p) as (typeof PROBE_SITES)[0];

describe("same-username probe (Sherlock rules)", () => {
  it("reads status codes and error messages as found, absent or unknown", () => {
    expect(judge(site("youtube"), 200, "")).toBe("found");
    expect(judge(site("youtube"), 404, "")).toBe("absent");
    expect(judge(site("youtube"), 429, "")).toBe("unknown");
    expect(judge(site("youtube"), 403, "")).toBe("unknown");
    expect(judge(site("telegram"), 200, "<title>Telegram Messenger</title>")).toBe("absent");
    expect(judge(site("telegram"), 200, "<title>Telegram: Contact @abc</title>")).toBe("found");
    expect(judge(site("tiktok"), 200, '{"statusCode":10221}')).toBe("absent");
    expect(judge(site("tiktok"), 503, "")).toBe("unknown");
  });

  it("checks each site, skips usernames a site cannot have, and spots links back", async () => {
    const seen: string[] = [];
    const fetch = async (url: string) => {
      seen.push(url);
      if (url.startsWith("https://t.me/"))
        return new Response(
          '<html><head><title>Telegram: Contact @fx_coach</title><meta property="og:description" content="Signals"></head><body><a href="https://instagram.com/fx_coach">ig</a></body></html>',
          { status: 200, headers: { "content-type": "text/html" } },
        );
      if (url.includes("youtube.com"))
        return new Response("", { status: 404, headers: { "content-type": "text/html" } });
      throw new Error("timeout");
    };
    const probe = usernameProbe({ fetch, lookup: publicDns });
    const hits = await probe("fx_coach");
    const by = Object.fromEntries(hits.map((h) => [h.platform, h]));
    expect(by.telegram).toMatchObject({
      state: "found",
      url: "https://t.me/fx_coach",
      displayName: "Telegram: Contact @fx_coach",
      linksBack: true,
    });
    expect(by.youtube?.state).toBe("absent");
    expect(by.tiktok?.state).toBe("unknown");
    // Usernames a site cannot have are not requested there (Snapchat needs 4+ letters).
    expect((await probe("1x")).map((h) => h.platform)).not.toContain("snapchat");
    expect(seen.every((u) => u.startsWith("https://"))).toBe(true);
  });
});
