# AGENTS.md — اقرأ هذا أولاً

ملف الدخول لأي وكيل (Claude أو غيره) يعمل على المستودع. القواعد هنا محسومة؛ لا تغيّرها دون طلب صريح من صاحب المشروع.

## المشروع
Scrapers (Spir): منصة لجمع العملاء المحتملين (leads) من إنستقرام لصاحب شركة وساطة فوركس. الواجهة والتوثيق بالعربية.

## البنية
- `apps/web`: لوحة Next.js، وفيها REST API و MCP (`/api/mcp`). تُنشر على Vercel.
- `apps/cli` و `apps/extension` (إضافة Chrome).
- `packages/`: `core` (المنطق، والميزات في `pipeline/features/`)، `db` (Drizzle + migrations)، `providers`، `runtime`، `mcp`، `ai`، `api`، `exporters`.
- `services/ig-worker`: عامل Python (uv) يعمل على جهاز في البيت عبر Cloudflare Tunnel.

## الأوامر
- `pnpm install`، `pnpm build`، `pnpm typecheck`، `pnpm test`، `pnpm lint` (Biome).
- العامل: `cd services/ig-worker && uv run pytest && uv run ruff check .`
- migration جديدة: `pnpm db:generate`.

## قرارات محسومة
1. **Vercel:** Root Directory هو `apps/web` وحده. لا تنشر «الخدمات المتعددة» التي يقترحها Vercel.
2. **العامل لا يُنشر على Vercel ولا على أي سحابة:** إنستقرام يحجب عناوين مراكز البيانات. مكانه جهاز في البيت ([docs/HOME-WORKER.md](docs/HOME-WORKER.md)).
3. **فرع `main` فقط يُبنى على Vercel** (`ignoreCommand` في `apps/web/vercel.json`).
4. **الـ migrations تُطبّق تلقائياً** مع كل بناء إنتاج. لا تطلب من المالك تشغيلها يدوياً.
5. **قاعدة البيانات:** Neon أو Supabase. الروابط تُقرأ عبر `databaseUrl` و `directDatabaseUrl` في `packages/db/src/urls.ts`، لا من `process.env` مباشرة.
6. **كل جدول جديد عليه RLS:** أضف SQL التفعيل يدوياً لملف الـ migration، وحدّث قائمة الجداول في `packages/db/test/schema.test.ts`.
7. **لا نخمّن حسابات الشخص من الاسم وحده.** الربط التلقائي فقط بدليل (رابط يعود لإنستقرام). غير ذلك «حساب محتمل» ينتظر تأكيد المالك.
8. **البيانات العامة فقط:** لا تسجيل دخول لإنستقرام، ولا جمع ما ليس ظاهراً للعموم. الإرسال الوحيد `send_dm`: رد داخل محادثة بدأها الشخص، وبنص وافق عليه المالك.
9. **MCP:** أداة القراءة تحمل `readOnlyHint`. صلاحية `read` لا ترى أدوات الكتابة.
10. **الجلب من الويب** عبر `safeFetch`/`readPage` في `packages/providers/src/web/` (حماية SSRF)، لا `fetch` مباشرة.

## طريقة العمل
- اعمل على فرع، وافتح Pull Request إلى `main`، وادمج بعد نجاح CI (check, extension, migrations, e2e, ig-worker, windows).
- أضف اختباراً مع كل إصلاح أو ميزة.
- سجّل ما تغيّر في نهاية [docs/WORKLOG.md](docs/WORKLOG.md).
- قرار جديد يتعارض مع هذا الملف؟ اسأل المالك، ثم حدّث الملف في نفس الـ PR.

## أين تجد التفاصيل
| الموضوع | الملف |
|---|---|
| النشر ومتغيرات البيئة | [docs/DEPLOY-VERCEL.md](docs/DEPLOY-VERCEL.md) |
| العامل المنزلي | [docs/HOME-WORKER.md](docs/HOME-WORKER.md) |
| الخطة والمتطلبات | [docs/PLAN.md](docs/PLAN.md)، [docs/PROJECT_NOTES.md](docs/PROJECT_NOTES.md) |
| ما تم وما تبقى | [docs/WORKLOG.md](docs/WORKLOG.md)، [docs/ROADMAP.md](docs/ROADMAP.md) |
| إضافة Chrome | [docs/EXTENSION.md](docs/EXTENSION.md) |
| الربط مع claude.ai | [docs/REVERSE-API.md](docs/REVERSE-API.md) |
| الخطة المجانية | [docs/FREE-TIER.md](docs/FREE-TIER.md) |
