import { LANGUAGE_LABELS, PLATFORM_LABELS, type Platform } from "@scrapers/core";
import Link from "next/link";
import {
  addAccount,
  addLeadNote,
  answerCandidate,
  findSameUsername,
  refreshAccount,
  removeAccount,
  saveDeal,
} from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { FollowUpInput } from "@/components/follow-up";
import { StatusSelect } from "@/components/status-select";
import { Badge, Card, fmtDate, fmtNum, Input, Notice, Textarea } from "@/components/ui";
import { getRuntime } from "@/lib/runtime";
import { fillTemplate, waLink } from "@/lib/whatsapp";

export const metadata = { title: "العميل" };

const KIND: Record<string, { label: string; tone: "info" | "accent" | "ok" | "warn" }> = {
  note: { label: "ملاحظة", tone: "accent" },
  status: { label: "حالة", tone: "info" },
  follow_up: { label: "متابعة", tone: "ok" },
  change: { label: "تغيّر الحساب", tone: "warn" },
};

export default async function LeadPage({
  params,
  searchParams,
}: {
  params: Promise<{ username: string }>;
  searchParams: Promise<{ project?: string }>;
}) {
  const { username } = await params;
  const { project: projectParam } = await searchParams;
  const rt = await getRuntime();
  const projects = await rt.scrapers.listProjects();
  const projectId = projectParam ?? projects[0]?.id;
  const project = projects.find((p) => p.id === projectId);
  if (!projectId || !project) return <Notice tone="info">لا توجد مشاريع بعد.</Notice>;
  const detail = await rt.scrapers.leadDetail(projectId, decodeURIComponent(username));
  if (!detail) return <Notice tone="warn">هذا الحساب غير موجود في المشروع {project.name}.</Notice>;
  const { lead: r, bio, events } = detail;
  const similar = await rt.scrapers.similarLeads(projectId, r.username, 8);
  const connected = new Set(rt.scrapers.connectedPlatforms());
  const probeOn = rt.scrapers.usernameProbeEnabled();
  const candidates = probeOn ? await rt.scrapers.sameUsernameCandidates(r.username) : [];
  const possible = candidates.filter((c) => c.status === "possible");
  const lastProbe = candidates[0]?.checkedAt;
  const COUNT_LABEL: Record<string, string> = { youtube: "مشترك", telegram: "عضو" };
  const wa = waLink(r.phone, r.phoneConfirmed, fillTemplate(project.messageTemplate, r));

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
      <div className="space-y-4">
        <Card
          title={`@${r.username}`}
          icon="users"
          description={[r.fullName, r.category, r.city].filter(Boolean).join(" · ") || undefined}
          actions={
            <a
              href={`https://www.instagram.com/${r.username}/`}
              target="_blank"
              rel="noreferrer"
              className="text-sm text-accent hover:underline"
            >
              فتح في إنستقرام
            </a>
          }
        >
          {bio && <p className="mb-3 whitespace-pre-line text-sm">{bio}</p>}
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted">المتابعون</dt>
              <dd className="tabular-nums">{fmtNum(r.followers)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">التفاعل</dt>
              <dd>{r.engagementRate !== null ? `${r.engagementRate.toFixed(1)}%` : "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">الدرجة</dt>
              <dd title={r.aiReason ?? undefined}>{r.aiScore ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">الدولة · اللغة</dt>
              <dd>
                {[r.country, r.language ? (LANGUAGE_LABELS[r.language] ?? r.language) : null]
                  .filter(Boolean)
                  .join(" · ") || "—"}
              </dd>
            </div>
            <div className="col-span-2">
              <dt className="text-xs text-muted">الإيميل</dt>
              <dd className="ltr">{r.email ?? "—"}</dd>
            </div>
            <div className="col-span-2">
              <dt className="text-xs text-muted">الهاتف</dt>
              <dd>
                <span className="ltr">{r.phone ?? "—"}</span>
                {wa && (
                  <a
                    href={wa}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ms-2 text-xs text-ok hover:underline"
                  >
                    واتساب ←
                  </a>
                )}
              </dd>
            </div>
          </dl>
          {r.aiReason && <p className="mt-3 text-xs text-muted">سبب الدرجة: {r.aiReason}</p>}
          <div className="mt-3 flex flex-wrap gap-1.5">
            {r.persona && (
              <Badge tone="accent" dot={false}>
                {r.persona}
              </Badge>
            )}
            {r.signals?.includes("rising") && (
              <Badge tone="ok" dot={false}>
                ينمو بسرعة
              </Badge>
            )}
          </div>
        </Card>

        <Card
          title="حساباته في المنصات الأخرى"
          icon="plug"
          description="من روابط البايو، أو ما تضيفه أنت. يوتيوب وتلكرام تُقرأ من واجهاتهما الرسمية."
        >
          {detail.accounts.length === 0 ? (
            <p className="mb-3 text-sm text-muted">لم يُذكر في البايو حساب على منصة أخرى.</p>
          ) : (
            <ul className="mb-4 divide-y divide-line text-sm">
              {detail.accounts.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-2 py-2.5">
                  <Badge tone="plain" dot={false}>
                    {PLATFORM_LABELS[a.platform as Platform] ?? a.platform}
                  </Badge>
                  <a
                    href={a.url}
                    target="_blank"
                    rel="noreferrer"
                    className="ltr font-medium text-accent hover:underline"
                  >
                    {a.platform === "website" ? a.handle : `@${a.handle}`}
                  </a>
                  {a.displayName && <span className="text-muted">{a.displayName}</span>}
                  {a.followers !== null && (
                    <span className="tabular-nums">
                      {fmtNum(a.followers)} {COUNT_LABEL[a.platform] ?? "متابع"}
                    </span>
                  )}
                  {typeof a.stats?.videos === "number" && (
                    <span className="text-xs text-muted">{fmtNum(a.stats.videos)} فيديو</span>
                  )}
                  {a.platform === "website" && a.stats && (
                    <span className="flex flex-wrap gap-1">
                      {a.stats.partnerProgram === true && (
                        <Badge tone="ok" dot={false}>
                          برنامج شراكة
                        </Badge>
                      )}
                      {Array.isArray(a.stats.regulators) &&
                        (a.stats.regulators as string[]).map((r) => (
                          <Badge key={r} tone="info" dot={false}>
                            {r}
                          </Badge>
                        ))}
                      {Array.isArray(a.stats.emails) &&
                        (a.stats.emails as string[]).slice(0, 2).map((e) => (
                          <span key={e} className="ltr text-xs text-muted">
                            {e}
                          </span>
                        ))}
                    </span>
                  )}
                  {a.error && <span className="text-xs text-warn">{a.error}</span>}
                  <span className="ms-auto flex gap-1">
                    {connected.has(a.platform) && (
                      <form action={refreshAccount.bind(null, a.id, r.username)}>
                        <button
                          type="submit"
                          className="rounded px-2 py-0.5 text-xs text-muted hover:bg-bg-2"
                        >
                          {a.fetchedAt ? "حدّث" : "اقرأ"}
                        </button>
                      </form>
                    )}
                    <form action={removeAccount.bind(null, a.id, r.username)}>
                      <button
                        type="submit"
                        className="rounded px-2 py-0.5 text-xs text-muted hover:bg-bad-soft hover:text-bad"
                        aria-label={`حذف ${a.handle}`}
                      >
                        ×
                      </button>
                    </form>
                  </span>
                  {a.bio && (
                    <p className="w-full whitespace-pre-line text-xs text-muted">
                      {a.bio.slice(0, 280)}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          <ActionForm action={addAccount} submit="أضف" className="flex items-start gap-2">
            <input type="hidden" name="username" value={r.username} />
            <Input
              name="url"
              required
              className="ltr"
              placeholder="https://t.me/channel أو youtube.com/@channel"
              aria-label="رابط حساب على منصة أخرى"
            />
          </ActionForm>
          {probeOn && (
            <div className="mt-4 border-t border-line pt-4">
              <h3 className="text-sm font-semibold">حسابات محتملة بنفس الاسم</h3>
              <p className="mb-2 text-xs text-muted">
                يبحث عن @{r.username} في تلكرام وتيك توك ويوتيوب وثريدز وسناب. نفس الاسم لا يعني نفس
                الشخص: الحساب الذي يشير لإنستقرامه يُربط وحده، والباقي ينتظر تأكيدك.
                {lastProbe && ` آخر بحث: ${lastProbe.toLocaleDateString("ar")}.`}
              </p>
              {possible.length > 0 && (
                <ul className="mb-3 divide-y divide-line text-sm">
                  {possible.map((c) => (
                    <li key={c.id} className="flex flex-wrap items-center gap-2 py-2">
                      <Badge tone="plain" dot={false}>
                        {PLATFORM_LABELS[c.platform as Platform] ?? c.platform}
                      </Badge>
                      <a
                        href={c.url}
                        target="_blank"
                        rel="noreferrer"
                        className="ltr text-accent hover:underline"
                      >
                        {c.handle}
                      </a>
                      <Badge tone={c.evidence === "name" ? "ok" : "warn"} dot={false}>
                        {c.evidence === "name" ? "نفس الاسم الكامل" : "نفس اسم المستخدم فقط"}
                      </Badge>
                      {c.displayName && (
                        <span className="truncate text-xs text-muted">{c.displayName}</span>
                      )}
                      <span className="ms-auto flex gap-1">
                        <form action={answerCandidate.bind(null, c.id, "confirm", r.username)}>
                          <button
                            type="submit"
                            className="rounded px-2 py-0.5 text-xs text-ok hover:bg-ok-soft"
                          >
                            تأكيد
                          </button>
                        </form>
                        <form action={answerCandidate.bind(null, c.id, "reject", r.username)}>
                          <button
                            type="submit"
                            className="rounded px-2 py-0.5 text-xs text-muted hover:bg-bad-soft hover:text-bad"
                          >
                            ليس هو
                          </button>
                        </form>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <ActionForm action={findSameUsername} submit="ابحث بنفس الاسم">
                <input type="hidden" name="username" value={r.username} />
              </ActionForm>
            </div>
          )}
        </Card>

        <Card title="السجل والملاحظات" icon="activity">
          <ActionForm action={addLeadNote} submit="أضف ملاحظة">
            <input type="hidden" name="project" value={projectId} />
            <input type="hidden" name="username" value={r.username} />
            <Textarea
              name="text"
              required
              rows={3}
              placeholder="مثال: اتصلت به، طلب عرض الأسعار يوم الأحد"
              aria-label="ملاحظة"
            />
          </ActionForm>
          {events.length === 0 ? (
            <p className="mt-4 text-sm text-muted">لا يوجد سجل بعد.</p>
          ) : (
            <ol className="mt-4 space-y-3 text-sm">
              {events.map((e) => (
                <li key={`${e.at.toISOString()}-${e.kind}`} className="flex gap-3">
                  <span className="w-28 shrink-0 text-xs text-muted">{fmtDate(e.at)}</span>
                  <span className="space-x-2">
                    <Badge tone={KIND[e.kind]?.tone ?? "plain"} dot={false}>
                      {KIND[e.kind]?.label ?? e.kind}
                    </Badge>
                    <span className="whitespace-pre-line">{e.text}</span>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </Card>
      </div>

      <div className="space-y-4">
        <Card title="المتابعة" icon="check">
          <div className="space-y-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <span>الحالة</span>
              <StatusSelect projectId={projectId} username={r.username} status={r.status} />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>تذكير</span>
              <FollowUpInput projectId={projectId} username={r.username} at={r.followUpAt} />
            </div>
          </div>
        </Card>
        <Card title="قيمة الصفقة" icon="chart">
          <ActionForm action={saveDeal} submit="حفظ" className="flex items-start gap-2">
            <input type="hidden" name="project" value={projectId} />
            <input type="hidden" name="username" value={r.username} />
            <Input
              name="value"
              inputMode="decimal"
              defaultValue={r.dealValue ?? ""}
              placeholder="مثال: 500"
              aria-label="قيمة الصفقة بالدولار"
              className="ltr"
            />
          </ActionForm>
          <p className="mt-2 text-xs text-muted">
            الإيداع أو العمولة بالدولار. يُحسب لمصادره في صفحة «العائد». اتركه فارغاً لإلغاء الصفقة.
          </p>
        </Card>
        <Card title="أين وُجد" icon="radar">
          <ul className="space-y-1.5 text-sm">
            {(r.sources ?? [r.sourceUrl]).map((s) => (
              <li key={s} className="ltr truncate text-xs">
                {s}
              </li>
            ))}
          </ul>
          {r.otherProjects > 0 && (
            <p className="mt-2 text-xs text-muted">موجود أيضاً في {r.otherProjects} مشروع آخر.</p>
          )}
        </Card>
        <Card title="حسابات تشبهه" icon="users">
          {similar.length === 0 ? (
            <p className="text-sm text-muted">لا يوجد حساب مشابه في هذا المشروع بعد.</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {similar.map((s) => (
                <li key={s.username} className="flex items-center justify-between gap-2">
                  <Link
                    href={`/leads/${s.username}?project=${projectId}`}
                    className="ltr truncate text-accent hover:underline"
                  >
                    @{s.username}
                  </Link>
                  <span className="text-xs text-muted">{Math.round(s.similarity * 100)}%</span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-muted">
            بالتشابه في الاسم والفئة والبايو. مفيد مع أفضل عملائك.
          </p>
        </Card>
        <Link
          href={`/leads?project=${projectId}`}
          className="block text-sm text-accent hover:underline"
        >
          ← كل العملاء
        </Link>
      </div>
    </div>
  );
}
