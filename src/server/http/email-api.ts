import { z } from "zod";
import type { AuthUser } from "../auth/service";
import { googleSettings } from "../auth/mode";
import type { Db } from "../db/types";
import { createDraft, emailContext, EmailError, emailPreview, type EmailDeps } from "../email/drafts";
import { createGmailClient, GmailError } from "../email/gmail";
import { PROFILES } from "../email/profiles";
import { FormError } from "../email/render";
import { csrfProblem, readBodyLimited } from "./guards";

/**
 * v1.6: levél sablonból, Gmail-piszkozatként - /api/email/*. Mindegyik végpont bejelentkezést (api.ts) és a `crm.email.draft` jogot
 * igényli (a kérés tranzakciójában frissen ellenőrizve); a módosító kérés azonos eredetű, JSON, korlátozott méretű. A válasz nem
 * gyorsítótárazható; a Gmail-token sehol nem jelenik meg (sem naplóban, sem hibaüzenetben).
 *
 *   GET  /api/email/context?customerId=…  a levélmodál adatai (elérhetőség, feladó, sablonok, nyilvántartott címzettek)
 *   POST /api/email/preview               előnézet (ugyanaz a levél, mint a piszkozat; Google-hívás nélkül)
 *   POST /api/email/draft                 Gmail-piszkozat a munkatárs saját postafiókjában (a CRM nem küld levelet)
 */
const NO_STORE = { "Cache-Control": "no-store, private, max-age=0", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE } });
const MAX_BODY = 16 * 1024;
const id = z.string().min(1).max(120);

const previewBody = z.object({ templateKey: z.string().max(60), recipientName: z.string().max(400), subject: z.string().max(800).optional() }).strict();
const draftBody = z.object({
  requestId: z.string().uuid(), customerId: id, recipient: id, templateKey: z.string().max(60), recipientName: z.string().max(400),
  subject: z.string().max(800).optional(), gmailAccessToken: z.string().max(4096),
}).strict();

/** Az éles függőségek a környezetből: a Google OAuth-kliens (ugyanaz, mint a belépésé) és a jóváhagyott névjegy-regiszter. */
export function defaultEmailDeps(): EmailDeps {
  const google = googleSettings();
  return { gmail: google ? createGmailClient({ clientId: google.clientId }) : null, clientId: google?.clientId ?? null, profiles: PROFILES };
}

const logError = (where: string, e: unknown) => {
  const x = e as { code?: string; name?: string };
  console.error(`[jg-os] ${where}:`, x?.code ?? x?.name ?? "hiba");
};

export async function handleEmail(req: Request, path: string, db: Db, user: AuthUser, deps: EmailDeps): Promise<Response> {
  try {
    if (path === "email/context") {
      if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);
      const customerId = new URL(req.url).searchParams.get("customerId") ?? "";
      if (!id.safeParse(customerId).success) return json({ error: "bad_request", message: "Érvénytelen kérés." }, 400);
      return json(await emailContext(db, user, deps, customerId));
    }
    if (path !== "email/preview" && path !== "email/draft") return json({ error: "not_found" }, 404);
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const bad = csrfProblem(req);
    if (bad) return json({ error: bad }, 403);
    const buf = await readBodyLimited(req, MAX_BODY);
    let raw: unknown;
    try {
      raw = buf ? JSON.parse(buf.toString("utf8")) : undefined;
    } catch {
      raw = undefined;
    }
    if (path === "email/preview") {
      const body = previewBody.safeParse(raw);
      if (!body.success) return json({ error: "bad_request", message: "Érvénytelen kérés." }, 400);
      return json(await emailPreview(db, user, deps, body.data));
    }
    const body = draftBody.safeParse(raw);
    if (!body.success) return json({ error: "bad_request", message: "Érvénytelen kérés." }, 400);
    const draft = await createDraft(db, user, deps, body.data);
    return json({ draft, message: "A piszkozat elkészült a Gmailben. Nézd át, és onnan küldd el." }, draft.replayed ? 200 : 201);
  } catch (e) {
    if (e instanceof EmailError) return json({ error: e.code, message: e.message, ...(e.field ? { field: e.field } : {}) }, e.status);
    if (e instanceof FormError) return json({ error: "invalid", message: e.message, field: e.field }, 400);
    if (e instanceof GmailError) {
      // TOKEN/SCOPE/AUDIENCE: a felület újra elkéri az engedélyt; MAILBOX: rossz fiók; REJECTED/UPSTREAM: Gmail-oldali hiba.
      const status = e.code === "UPSTREAM" ? 502 : e.code === "REJECTED" ? 422 : e.code === "MAILBOX" ? 403 : 401;
      return json({ error: `gmail_${e.code.toLowerCase()}`, message: e.message }, status);
    }
    logError(path, e);
    const pg = (e as { message?: string }).message ?? "";
    if (/^jg:email_/.test(pg)) return json({ error: "blocked", message: "Ennek az ügyfélnek ezen a címen most nem készíthető levél." }, 409);
    return json({ error: "server_error", message: "A művelet nem sikerült. Próbáld újra; ha ismétlődik, jelezd az üzemeltetőnek." }, 500);
  }
}
