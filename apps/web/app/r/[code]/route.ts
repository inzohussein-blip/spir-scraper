import { createHash } from "node:crypto";
import { clientIp } from "@/lib/audit";
import { meter } from "@/lib/meter";
import { getRuntime } from "@/lib/runtime";

export const runtime = "nodejs";

/**
 * A partner's tracking link: counts the click and sends the visitor to the
 * broker's sign-up page with the partner's code as the sub id, so the
 * broker's reports say who brought each client.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ code: string }> }) {
  const { code } = await ctx.params;
  meter("public");
  const rt = await getRuntime();
  // The link is public: cap requests per address, and count one click per
  // address per partner per day so repeated hits cannot inflate the numbers.
  const ip = (await clientIp()) ?? "unknown";
  const who = createHash("sha256")
    .update(`${process.env.AUTH_SECRET ?? ""}:${ip}`)
    .digest("hex")
    .slice(0, 24);
  if ((await rt.scrapers.hitCounter(`r:${who}`, 60_000)) > 30)
    return new Response("طلبات كثيرة، حاول بعد دقيقة", { status: 429 });
  const partner = await rt.scrapers.partnerByCode(code);
  const settings = await rt.scrapers.getValue<{ signupUrl?: string; subParam?: string }>(
    "broker:settings",
  );
  if (!partner?.active || !settings?.signupUrl)
    return new Response("الرابط غير متاح", { status: 404 });
  if (await rt.scrapers.claimOnce(`click:${partner.id}:${who}`, 86_400_000))
    await rt.scrapers.recordClick(partner.id);
  const target = new URL(settings.signupUrl);
  target.searchParams.set(settings.subParam || "sub", partner.code);
  return Response.redirect(target.toString(), 302);
}
