import { randomBytes } from "node:crypto";
import { contactName, customerName } from "@/domain/logic";
import type { AuthUser } from "../auth/service";
import type { Db, Tx } from "../db/types";
import { hasPermission } from "../data/permissions";
import { contactFromRow, customerFromRow, type Row } from "../crm/rows";
import { suppressedKinds } from "../privacy/privacy";
import { GmailError, type GmailClient } from "./gmail";
import { normalizeAddress, type ProfileRegistry, type SenderProfile } from "./profiles";
import { buildDraftRaw, FormError, renderEmail, senderDisplayOf, toPreviewHtml, validateRecipient, validateRecipientName, validateSubject } from "./render";
import { templateByKey, templateSummaries, type EmailTemplate } from "./templates";

/**
 * v1.6: levél sablonból, Gmail-piszkozatként - a CRM üzleti szabályai. Minden adatbázis-művelet a kérés saját, RLS-es (`jg_app`)
 * tranzakciójában fut; a `crm.email.draft` jogot minden kérésnél frissen ellenőrizzük, és az adatbázis-trigger is kikényszeríti.
 *
 * Szabályok (szerveren, a felülettől függetlenül):
 *  - csak a bejelentkezett felhasználó saját névjegyével és saját Gmail-postafiókjában (a token postafiókja = a CRM-felhasználó címe =
 *    a névjegy authEmail-je); a feladó a névjegy jóváhagyott .hu címe;
 *  - csak aktív ügyfélnek, rögzített tiltakozás / megkeresési korlátozás és „tiltott” e-mailes megkereshetőség nélkül;
 *  - a címzett csak az ügyfél vagy a cég kapcsolattartójának NYILVÁNTARTOTT címe lehet (a kérés csak azt választja ki, melyik), és nem
 *    lehet a tiltólistán;
 *  - felhasználónként óránként legfeljebb DRAFTS_PER_HOUR piszkozat;
 *  - idempotens: ugyanaz a kérésazonosító nem hoz létre második piszkozatot.
 * A CRM nem küld levelet: a piszkozatot a munkatárs a Gmailben nézi át és küldi el.
 */
export const DRAFTS_PER_HOUR = 30;

export class EmailError extends Error {
  constructor(public status: number, public code: string, message: string, public field?: string) {
    super(message);
    this.name = "EmailError";
  }
}

export interface EmailDeps {
  /** null: a Google-integráció nincs beállítva (nincs OAuth-kliens). */
  gmail: GmailClient | null;
  clientId: string | null;
  profiles: ProfileRegistry;
  clock?: () => Date;
}

export interface Recipient {
  /** "customer" vagy a kapcsolattartó azonosítója. */
  id: string;
  label: string;
  email: string;
  /** Javasolt megszólítás (szerkeszthető). */
  name: string;
  contactId: string | null;
  blockedReason?: string;
}

const newId = (prefix: string) => `${prefix}-${randomBytes(8).toString("hex")}`;

function profileOf(deps: EmailDeps, user: AuthUser): SenderProfile {
  const email = normalizeAddress(user.email);
  const profile = email ? deps.profiles.resolve(email) : null;
  if (!profile || profile.authEmail !== email) {
    throw new EmailError(403, "no_profile", "A fiókodhoz még nincs jóváhagyott személyes névjegy, ezért nem készíthető levél. Fordulj a JG adminisztrátorához.");
  }
  return profile;
}

async function requirePermission(tx: Tx) {
  if (!(await hasPermission(tx, "crm.email.draft"))) throw new EmailError(403, "forbidden", "Levél készítéséhez nincs jogosultságod.");
}

function requireTemplate(key: unknown): EmailTemplate {
  const t = templateByKey(key);
  if (!t) throw new EmailError(400, "template", "Ismeretlen levélsablon.", "template");
  return t;
}

interface CustomerContext { customerId: string; name: string; blockedReason?: string; recipients: Recipient[] }

/** Az ügyfél levelezési helyzete: címzettek a nyilvántartott címekből, és ha van, a tiltó ok. */
async function customerContext(tx: Tx, customerId: string, lock = false): Promise<CustomerContext> {
  const [row] = await tx.query<Row>(`select * from customers where id = $1${lock ? " for update" : ""}`, [customerId]);
  if (!row || row.deleted_at !== null || row.erased_at !== null) throw new EmailError(404, "not_found", "Az ügyfél nem található.");
  const [restriction] = await tx.query<Row>("select * from customer_restrictions where customer_id = $1", [customerId]);
  const c = customerFromRow(row, restriction);
  const contacts = (await tx.query<Row>("select * from company_contacts where company_id = $1 order by created_at, id", [customerId])).map(contactFromRow);
  const prohibited = await tx.query<{ customer_id: string | null; company_contact_id: string | null }>(
    "select customer_id, company_contact_id from contactability where channel = 'email' and status = 'prohibited' and (customer_id = $1 or company_contact_id in (select id from company_contacts where company_id = $1))",
    [customerId],
  );
  const restricted = restriction ? "Tiltakozás vagy megkeresési korlátozás van rögzítve: kimenő megkeresés nem indítható." : undefined;
  const recipients: Recipient[] = [];
  const add = async (r: Omit<Recipient, "blockedReason">) => {
    const prohibitedHere = prohibited.some((p) => p.customer_id === customerId || (r.contactId && p.company_contact_id === r.contactId));
    const suppressed = (await suppressedKinds(tx, { emails: [r.email] })).length > 0;
    const blockedReason = restricted
      ?? (prohibitedHere ? "Az e-mailes megkeresés tiltottként van rögzítve." : undefined)
      ?? (suppressed ? "Ez a cím az adatvédelmi tiltólistán szerepel (korábbi törlési kérelem vagy tiltakozás)." : undefined);
    recipients.push(blockedReason ? { ...r, blockedReason } : r);
  };
  const own = normalizeAddress(c.email);
  if (own) await add({ id: "customer", label: c.type === "company" ? `${customerName(c)} (cég)` : customerName(c), email: own, name: customerName(c), contactId: null });
  for (const k of contacts) {
    const e = normalizeAddress(k.email);
    if (e) await add({ id: k.id, label: `${contactName(k)} (kapcsolattartó)`, email: e, name: contactName(k), contactId: k.id });
  }
  return { customerId, name: customerName(c), ...(restricted ? { blockedReason: restricted } : {}), recipients };
}

/** A levélmodál adatai: elérhetőség, feladó, sablonok, címzettek. Csak olvas. */
export async function emailContext(db: Db, user: AuthUser, deps: EmailDeps, customerId: string) {
  return db.asUser(user.id, async (tx) => {
    await requirePermission(tx);
    const ctx = await customerContext(tx, customerId);
    let sender: { displayName: string; from: string } | null = null;
    let unavailable: string | undefined;
    try {
      const p = profileOf(deps, user);
      sender = { displayName: p.displayName, from: p.contactEmail };
    } catch (e) {
      unavailable = (e as Error).message;
    }
    if (!deps.gmail || !deps.clientId) unavailable ??= "A Google-integráció nincs beállítva ezen a környezeten (OAuth-kliens), ezért Gmail-piszkozat nem készíthető.";
    return {
      available: !unavailable, ...(unavailable ? { unavailableReason: unavailable } : {}),
      clientId: deps.clientId, sessionEmail: normalizeAddress(user.email), sender, templates: templateSummaries(),
      customer: { id: ctx.customerId, name: ctx.name, ...(ctx.blockedReason ? { blockedReason: ctx.blockedReason } : {}) }, recipients: ctx.recipients,
    };
  });
}

/** Előnézet: pontosan az a levél, amely a piszkozatba kerülne (a képek data: URL-ként). Nem hív Google-t. */
export async function emailPreview(db: Db, user: AuthUser, deps: EmailDeps, body: { templateKey?: unknown; recipientName?: unknown; subject?: unknown }) {
  await db.asUser(user.id, requirePermission);
  const profile = profileOf(deps, user);
  const t = requireTemplate(body.templateKey);
  const recipientName = validateRecipientName(body.recipientName);
  const subject = validateSubject(body.subject, t.defaultSubject);
  return { template: t.key, subject, recipientName, sender: senderDisplayOf(t, profile), html: toPreviewHtml(t, renderEmail(t, recipientName, profile).html) };
}

export interface DraftRequest { requestId: string; customerId: string; recipient: string; templateKey: string; recipientName: string; subject?: string; gmailAccessToken: unknown }
export interface DraftResult { id: string; draftId: string; to: string; subject: string; template: string; templateLabel: string; from: string; replayed: boolean }

const ERROR_CODES: Record<GmailError["code"], string> = { TOKEN: "gmail_token", SCOPE: "gmail_scope", AUDIENCE: "gmail_audience", MAILBOX: "gmail_mailbox", REJECTED: "gmail_rejected", UPSTREAM: "gmail_upstream" };

interface Prepared { template: EmailTemplate; profile: SenderProfile; to: string; contactId: string | null; recipientName: string; subject: string }

async function prepare(tx: Tx, user: AuthUser, deps: EmailDeps, r: DraftRequest, lock: boolean): Promise<Prepared> {
  await requirePermission(tx);
  const profile = profileOf(deps, user);
  const template = requireTemplate(r.templateKey);
  const recipientName = validateRecipientName(r.recipientName);
  const subject = validateSubject(r.subject, template.defaultSubject);
  const ctx = await customerContext(tx, r.customerId, lock);
  const rec = ctx.recipients.find((x) => x.id === r.recipient);
  if (!rec) throw new EmailError(400, "recipient", "A címzett nem az ügyfél nyilvántartott e-mail-címe.", "to");
  if (rec.blockedReason) throw new EmailError(409, "blocked", rec.blockedReason, "to");
  return { template, profile, to: validateRecipient(rec.email), contactId: rec.contactId, recipientName, subject };
}

function storedResult(row: Row, replayed: boolean): DraftResult {
  const t = templateByKey(row.template_key);
  return {
    id: String(row.id), draftId: String(row.gmail_draft_id), to: String(row.to_email), subject: String(row.subject), template: String(row.template_key),
    templateLabel: t?.label ?? String(row.template_key), from: String(row.from_address), replayed,
  };
}

/**
 * Gmail-piszkozat készítése. Sorrend: idempotencia -> CRM-szabályok -> Google-token és postafiók ellenőrzése -> MIME -> a szabályok
 * ismételt ellenőrzése zárolt ügyfélen + napló (függőben) -> users.drafts.create -> napló lezárása + előzmény + audit.
 */
export async function createDraft(db: Db, user: AuthUser, deps: EmailDeps, r: DraftRequest): Promise<DraftResult> {
  const clock = deps.clock ?? (() => new Date());
  const prior = await db.asUser(user.id, (tx) => tx.query<Row>("select * from email_drafts where request_id = $1", [r.requestId]));
  if (prior[0]) {
    if (prior[0].sender_user_id !== user.id) throw new EmailError(409, "request_id", "Érvénytelen kérésazonosító.");
    if (prior[0].status === "created") return storedResult(prior[0], true);
    if (prior[0].status === "pending") throw new EmailError(409, "in_progress", "Ez a piszkozat már készül. Várj néhány másodpercet, és nézd meg a Gmailben.");
    throw new EmailError(409, "failed_before", "Ez a kísérlet korábban nem sikerült. Indíts új piszkozat-készítést.");
  }
  if (!deps.gmail || !deps.clientId) throw new EmailError(503, "not_configured", "A Google-integráció nincs beállítva ezen a környezeten, ezért Gmail-piszkozat nem készíthető.");
  const gmail = deps.gmail;

  await db.asUser(user.id, async (tx) => {
    await prepare(tx, user, deps, r, false);
    const [{ n }] = await tx.query<{ n: string }>("select count(*) as n from email_drafts where sender_user_id = $1 and created_at > now() - interval '1 hour'", [user.id]);
    if (Number(n) >= DRAFTS_PER_HOUR) throw new EmailError(429, "rate_limited", `Óránként legfeljebb ${DRAFTS_PER_HOUR} piszkozat készíthető. Próbáld újra később.`);
  });

  const token = r.gmailAccessToken;
  await gmail.inspectToken(token);
  const mailbox = await gmail.mailboxOf(token as string);
  if (mailbox !== normalizeAddress(user.email)) {
    throw new GmailError("MAILBOX", "A Gmail-engedély nem a CRM-be bejelentkezett Google-fiókhoz tartozik, ezért a piszkozat nem készült el. Add meg az engedélyt a saját fiókoddal.");
  }

  const id = newId("ed");
  const p = await db.asUser(user.id, async (tx) => {
    const prep = await prepare(tx, user, deps, r, true);
    try {
      await tx.query(
        `insert into email_drafts (id, request_id, customer_id, company_contact_id, template_key, sender_user_id, mailbox, from_address, to_email, recipient_name, subject)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, r.requestId, r.customerId, prep.contactId, prep.template.key, user.id, mailbox, prep.profile.contactEmail, prep.to, prep.recipientName, prep.subject],
      );
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new EmailError(409, "in_progress", "Ez a piszkozat már készül. Várj néhány másodpercet, és nézd meg a Gmailben.");
      throw e;
    }
    return prep;
  });
  const raw = buildDraftRaw(p.template, { to: p.to, recipientName: p.recipientName, subject: p.subject }, mailbox, p.profile);

  let created: { draftId: string; messageId: string };
  try {
    created = await gmail.createDraft(token as string, raw);
  } catch (e) {
    const code = e instanceof GmailError ? ERROR_CODES[e.code] : "gmail_upstream";
    await db.asUser(user.id, (tx) => tx.query("update email_drafts set status = 'failed', error_code = $2 where id = $1", [id, code]));
    throw e;
  }

  const from = `${p.template.senderName} <${p.profile.contactEmail}>`;
  return db.asUser(user.id, async (tx) => {
    const activityId = newId("act");
    const meta = { emailDraftId: id, emailTemplate: p.template.key, emailTemplateLabel: p.template.label, emailTo: p.to, emailSubject: p.subject, emailFrom: from };
    await tx.query(
      "insert into activities (id, customer_id, company_contact_id, type, occurred_at, summary, recorded_by, meta) values ($1,$2,$3,'email_draft_created',$4,$5,$6,$7::jsonb)",
      [activityId, r.customerId, p.contactId, clock().toISOString(), `Levél-piszkozat a Gmailben (${p.template.label}): ${p.subject}`, user.id, JSON.stringify(meta)],
    );
    const [row] = await tx.query<Row>(
      "update email_drafts set status = 'created', gmail_draft_id = $2, gmail_message_id = $3, activity_id = $4 where id = $1 returning *",
      [id, created.draftId, created.messageId || null, activityId],
    );
    // Az auditba csak azonosítók és a sablon kerülnek (a címzett és a tárgy személyes adat lehet - azok a naplótáblában vannak).
    await tx.query(
      "insert into audit_events (user_id, action, entity_type, entity_id, customer_id, detail) values ($1, 'email.draft_create', 'email_draft', $2, $3, $4::jsonb)",
      [user.id, id, r.customerId, JSON.stringify({ template: p.template.key, contact: p.contactId !== null })],
    );
    return storedResult(row, false);
  });
}

export { FormError, GmailError };
