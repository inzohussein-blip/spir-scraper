/**
 * Looks for the same username on other platforms, the way Sherlock does
 * (https://github.com/sherlock-project/sherlock, MIT License, Copyright (c)
 * 2019 Sherlock Project). The site rules below are adapted from Sherlock's
 * data.json and cover only the platforms the platform links accounts for.
 *
 * Same username is not the same person: every hit is a suggestion the owner
 * confirms, unless the page links back to the lead's Instagram account.
 */
import type { UsernameHit, UsernameProbe } from "@scrapers/core";
import { parseHtml } from "./html.js";
import { type SafeFetchOptions, safeFetch } from "./safe-fetch.js";

export interface ProbeSite {
  platform: string;
  /** Profile address; {} is the username. */
  url: string;
  /** Sherlock's errorType: status_code (404 means absent) or message (any errorMsg means absent). */
  errorType: "status_code" | "message";
  errorMsg?: string[];
  /** Usernames this site cannot have are skipped (Sherlock's regexCheck). */
  regexCheck?: RegExp;
}

/** From Sherlock's data.json. X, Facebook and LinkedIn are left out: they refuse readers without a login. */
export const PROBE_SITES: ProbeSite[] = [
  {
    platform: "telegram",
    url: "https://t.me/{}",
    errorType: "message",
    errorMsg: [
      "<title>Telegram Messenger</title>",
      'If you have <strong>Telegram</strong>, you can contact <a class="tgme_username_link" href="tg://resolve?domain=',
    ],
    regexCheck: /^[a-zA-Z0-9_]{3,32}[^_]$/,
  },
  {
    platform: "tiktok",
    url: "https://www.tiktok.com/@{}",
    errorType: "message",
    errorMsg: ['"statusCode":10221', "Govt. of India decided to block 59 apps"],
  },
  { platform: "youtube", url: "https://www.youtube.com/@{}", errorType: "status_code" },
  {
    platform: "threads",
    url: "https://www.threads.net/@{}",
    errorType: "message",
    errorMsg: ["<title>Threads • Log in</title>"],
  },
  {
    platform: "snapchat",
    url: "https://www.snapchat.com/add/{}",
    errorType: "status_code",
    regexCheck: /^[a-z][a-z-_.]{3,15}/,
  },
];

export interface ProbeOptions extends SafeFetchOptions {
  sites?: ProbeSite[];
}

/** found / absent / unknown for one site's answer. */
export function judge(site: ProbeSite, status: number, body: string): UsernameHit["state"] {
  if (status === 429 || status >= 500) return "unknown";
  if (site.errorType === "status_code") {
    if (status === 404 || status === 410) return "absent";
    return status >= 200 && status < 300 ? "found" : "unknown";
  }
  if (status !== 404 && (status < 200 || status >= 300)) return "unknown";
  if ((site.errorMsg ?? []).some((m) => body.includes(m))) return "absent";
  return status === 404 ? "absent" : "found";
}

function linksTo(html: string, instagram: string): boolean {
  const u = instagram.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`instagram\\.com/${u}(?![a-z0-9._])`, "i").test(html);
}

export function usernameProbe(o: ProbeOptions = {}): UsernameProbe {
  const sites = o.sites ?? PROBE_SITES;
  return async (raw, opts = {}) => {
    const username = raw.replace(/^@/, "").trim();
    const instagram = (opts.instagram ?? username).replace(/^@/, "");
    const checks = sites
      .filter((s) => !s.regexCheck || s.regexCheck.test(username))
      .map(async (site): Promise<UsernameHit> => {
        const url = site.url.replace("{}", encodeURIComponent(username));
        const hit: UsernameHit = {
          platform: site.platform,
          handle: username,
          url,
          state: "unknown",
        };
        try {
          const page = await safeFetch(url, {
            ...o,
            timeoutMs: o.timeoutMs ?? 8_000,
            maxBytes: o.maxBytes ?? 600_000,
            userAgent:
              o.userAgent ??
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          });
          hit.state = judge(site, page.status, page.body);
          if (hit.state === "found") {
            const parsed = parseHtml(page.body, page.url);
            hit.displayName = parsed.title?.slice(0, 120) ?? null;
            hit.bio = parsed.description?.slice(0, 300) ?? null;
            hit.linksBack = linksTo(page.body, instagram);
          }
        } catch {
          // Timeouts, refused addresses and non-HTML answers stay "unknown".
        }
        return hit;
      });
    return Promise.all(checks);
  };
}
