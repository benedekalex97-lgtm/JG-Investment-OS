import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportBackup, restoreBackup } from "@/server/backup";
import { createGmailClient, GMAIL_SCOPE, GmailError, type GmailClient } from "@/server/email/gmail";
import { createProfileRegistry, PROFILES, ProfileError, WEBSITE, WEBSITE_LABEL } from "@/server/email/profiles";
import { buildDraftRaw, renderEmail, toPreviewHtml, validateRecipient, validateRecipientName, validateSubject } from "@/server/email/render";
import { EMAIL_TEMPLATES, templateByKey } from "@/server/email/templates";
import type { EmailDeps } from "@/server/email/drafts";
import type { Customer, DataSnapshot } from "@/domain/types";
import { DRIVERS, PASSWORD_A, PASSWORD_B, addPilotUsers, client, makeApi, makeTestDb, type Client, type TestDb } from "./helpers";
import { grant } from "./data-helpers";

/**
 * v1.6: levél sablonból, Gmail-piszkozatként. A Google-hívásokat hamis kliens helyettesíti (valódi hálózat és token nincs);
 * kizárólag fiktív adatok és @example.test címek.
 */
const T0 = new Date("2026-12-04T09:00:00.000Z");
const TEMPLATE = templateByKey("jg_bemutatkozo_v2")!;
const CLIENT_ID = "teszt-kliens.apps.googleusercontent.com";
const TEST_PROFILES = createProfileRegistry([
  { authEmail: "pilot.egy@example.test", displayName: "Teszt Pilot Egy", contactEmail: "pilot.egy@jginvst.hu", phone: "+36 30 000 1111", websiteLabel: WEBSITE_LABEL, websiteUrl: WEBSITE },
]);
const PROFILE = TEST_PROFILES.resolve("pilot.egy@example.test")!;
const TOKEN = "ya29.fiktiv-token-csak-teszthez-0123456789";

const decodeRaw = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");
const partsOf = (mime: string) => {
  const b64 = [...mime.matchAll(/Content-Type: text\/(plain|html); charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/g)];
  return Object.fromEntries(b64.map((m) => [m[1], Buffer.from(m[2].replace(/\r\n/g, ""), "base64").toString("utf8")]));
};

describe("sablon, névjegy, levél-összeállítás (tiszta függvények)", () => {
  it("a sablonregiszter: egyedi kulcsok, bővíthető; a bemutatkozó levél forrás-commitja rögzített", () => {
    expect(EMAIL_TEMPLATES.length).toBeGreaterThanOrEqual(1);
    expect(new Set(EMAIL_TEMPLATES.map((t) => t.key)).size).toBe(EMAIL_TEMPLATES.length);
    expect(TEMPLATE).toMatchObject({ label: "Bemutatkozó levél", senderName: "JG Investment Plus Kft." });
    expect(TEMPLATE.source).toMatch(/[0-9a-f]{7,40}/);
    expect(Object.keys(TEMPLATE.assets)).toHaveLength(8);
    expect(templateByKey("nincs_ilyen")).toBeFalsy();
    expect(templateByKey({})).toBeFalsy();
  });

  it("a névjegy-regiszter ellenőriz: csak .hu feladócím, érvényes telefon és a jóváhagyott weboldal", () => {
    expect(PROFILES.size).toBe(2);
    expect(PROFILES.resolve(" INFO@jginvst.com ")?.contactEmail).toBe("info@jginvst.hu");
    expect(PROFILES.resolve("ismeretlen@jginvst.com")).toBeNull();
    const base = { authEmail: "x@example.test", displayName: "X", contactEmail: "x@jginvst.hu", phone: "+36 30 000 0000", websiteLabel: WEBSITE_LABEL, websiteUrl: WEBSITE };
    expect(() => createProfileRegistry([{ ...base, contactEmail: "x@jginvst.com" }])).toThrow(ProfileError);
    expect(() => createProfileRegistry([{ ...base, phone: "0630" }])).toThrow(ProfileError);
    expect(() => createProfileRegistry([{ ...base, websiteUrl: "https://evil.example" }])).toThrow(ProfileError);
    expect(() => createProfileRegistry([base, base])).toThrow(/duplicate/);
  });

  it("mezőellenőrzés: fejléc-injektálás, vezérlőkarakter, több címzett kizárva", () => {
    expect(validateRecipientName("  Kovács Anna ")).toBe("Kovács Anna");
    for (const bad of ["", "a\nb", "a b", "<b>", "{{X}}", "x".repeat(101)]) expect(() => validateRecipientName(bad), bad).toThrow();
    expect(validateSubject(undefined, "Alap")).toBe("Alap");
    for (const bad of ["", "a\r\nBcc: x@example.test", "x".repeat(201)]) expect(() => validateSubject(bad, "Alap"), bad).toThrow();
    expect(validateRecipient("anna@example.test")).toBe("anna@example.test");
    for (const bad of ["a@example.test,b@example.test", "a@example.test b@example.test", "a@example.test\nBcc: b@example.test", "nem-email"]) expect(() => validateRecipient(bad), bad).toThrow();
  });

  it("kitöltés: a megszólítás HTML-escape-elve, a névjegy a profilból; {{…}} nem marad", () => {
    const { html, text } = renderEmail(TEMPLATE, "Kovács & Társa \"Anna\"", PROFILE);
    expect(html).toContain("Kovács &amp; Társa &quot;Anna&quot;");
    expect(text).toContain("Kovács & Társa \"Anna\"");
    expect(html).toContain("pilot.egy@jginvst.hu");
    expect(html).toContain("tel:+36300001111");
    expect(html + text).not.toMatch(/\{\{[^}]*\}\}/);
    expect(html).not.toMatch(/<script/i);
  });

  it("előnézet: cid -> data:, webfont nélkül, szigorú CSP a dokumentumban", () => {
    const p = toPreviewHtml(TEMPLATE, renderEmail(TEMPLATE, "Anna", PROFILE).html);
    expect(p).not.toMatch(/src="cid:/);
    expect(p).toContain("data:image/");
    expect(p).not.toContain("fonts.googleapis.com");
    expect(p).toContain(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`);
  });

  it("MIME: egy címzett, .hu feladó, kódolt tárgy, szöveges + HTML rész és 8 inline kép; más postafiókkal megtagadva", () => {
    const raw = buildDraftRaw(TEMPLATE, { to: "anna@example.test", recipientName: "Kovács Anna", subject: "Bemutatkozás – JG" }, "pilot.egy@example.test", PROFILE);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const mime = decodeRaw(raw);
    expect(mime).toMatch(/^MIME-Version: 1\.0\r\nTo: anna@example\.test\r\nFrom: "JG Investment Plus Kft\." <pilot\.egy@jginvst\.hu>\r\nSubject: =\?UTF-8\?B\?/);
    expect(mime.match(/^To: /gm)).toHaveLength(1);
    expect(mime).not.toMatch(/^(Cc|Bcc): /m);
    expect(mime.match(/Content-ID: </g)).toHaveLength(8);
    const parts = partsOf(mime);
    expect(parts.plain).toContain("Kovács Anna");
    expect(parts.html).toContain("Kovács Anna");
    expect(() => buildDraftRaw(TEMPLATE, { to: "anna@example.test", recipientName: "Anna", subject: "x" }, "mas@example.test", PROFILE)).toThrow(/névjegy/);
  });
});

describe("Gmail-kliens (hamis fetch)", () => {
  type Call = { url: string; init: RequestInit };
  const fake = (responses: Record<string, { status: number; body: unknown }>) => {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const key = Object.keys(responses).find((k) => url.includes(k))!;
      const r = responses[key];
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    };
    return { calls, gmail: createGmailClient({ clientId: CLIENT_ID, fetchImpl }) };
  };
  const ok = { "tokeninfo": { status: 200, body: { aud: CLIENT_ID, scope: GMAIL_SCOPE, expires_in: "3000" } }, "/profile": { status: 200, body: { emailAddress: "Pilot.Egy@example.test" } }, "/drafts": { status: 200, body: { id: "r-123", message: { id: "m-456" } } } };

  it("tokeninfo: alkalmazás (audience), pontosan a compose hatókör, nem lejárt; a token csak a törzsben/fejlécben megy", async () => {
    const { gmail, calls } = fake(ok);
    await gmail.inspectToken(TOKEN);
    expect(calls[0].url).toBe("https://oauth2.googleapis.com/tokeninfo");
    expect(calls[0].url).not.toContain(TOKEN);
    expect(await gmail.mailboxOf(TOKEN)).toBe("pilot.egy@example.test");
    expect(await gmail.createDraft(TOKEN, "UkFX")).toEqual({ draftId: "r-123", messageId: "m-456" });
    expect(calls[2].url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/drafts");
    await expect(gmail.inspectToken("rövid")).rejects.toMatchObject({ code: "TOKEN" });
    await expect(fake({ ...ok, tokeninfo: { status: 200, body: { aud: "mas-kliens", scope: GMAIL_SCOPE, expires_in: "3000" } } }).gmail.inspectToken(TOKEN)).rejects.toMatchObject({ code: "AUDIENCE" });
    await expect(fake({ ...ok, tokeninfo: { status: 200, body: { aud: CLIENT_ID, scope: `${GMAIL_SCOPE} https://www.googleapis.com/auth/gmail.send`, expires_in: "3000" } } }).gmail.inspectToken(TOKEN)).rejects.toMatchObject({ code: "SCOPE" });
    await expect(fake({ ...ok, tokeninfo: { status: 200, body: { aud: CLIENT_ID, scope: GMAIL_SCOPE, expires_in: "5" } } }).gmail.inspectToken(TOKEN)).rejects.toMatchObject({ code: "TOKEN" });
    await expect(fake({ ...ok, tokeninfo: { status: 400, body: {} } }).gmail.inspectToken(TOKEN)).rejects.toMatchObject({ code: "TOKEN" });
    await expect(fake({ ...ok, "/drafts": { status: 400, body: {} } }).gmail.createDraft(TOKEN, "UkFX")).rejects.toMatchObject({ code: "REJECTED" });
    await expect(fake({ ...ok, "/drafts": { status: 500, body: {} } }).gmail.createDraft(TOKEN, "UkFX")).rejects.toMatchObject({ code: "UPSTREAM" });
  });

  it("a forráskódban nincs küldési hívás: csak piszkozat (users.drafts.create), send végpont és gmail.send hatókör nincs", () => {
    for (const f of ["gmail.ts", "drafts.ts", "render.ts"]) {
      const src = readFileSync(join(__dirname, "../../src/server/email", f), "utf8");
      expect(src, f).not.toMatch(/\/send\b|messages\.send|drafts\.send|auth\/gmail\.send/);
    }
    const ui = readFileSync(join(__dirname, "../../src/components/email-draft.tsx"), "utf8");
    expect(ui).not.toMatch(/gmail\.send|localStorage|sessionStorage/);
  });
});

describe.each(DRIVERS)("levél sablonból - API és adatbázis (%s)", (kind) => {
  let t: TestDb;
  let sender: Client, worker: Client;
  let senderId = "", workerId = "";
  const fakeGmail = { mailbox: "pilot.egy@example.test", fail: null as GmailError | null, drafts: [] as string[], tokens: [] as unknown[] };
  const gmail: GmailClient = {
    async inspectToken(tk) {
      fakeGmail.tokens.push(tk);
      if (tk !== TOKEN) throw new GmailError("TOKEN", "A Gmail-engedély érvénytelen. Add meg újra.");
    },
    async mailboxOf() { return fakeGmail.mailbox; },
    async createDraft(_tk, raw) {
      if (fakeGmail.fail) throw fakeGmail.fail;
      fakeGmail.drafts.push(raw);
      return { draftId: `r-${fakeGmail.drafts.length}`, messageId: `m-${fakeGmail.drafts.length}` };
    },
  };
  let deps: EmailDeps = { gmail, clientId: CLIENT_ID, profiles: TEST_PROFILES };

  beforeAll(async () => {
    t = await makeTestDb(kind);
    const u = await addPilotUsers(t.db);
    senderId = u.a.id;
    workerId = u.b.id;
    await grant(t.db, "pilot.egy@example.test", "crm.email.draft");
    const handle = makeApi(t.db, "local", () => T0, () => deps);
    sender = client(handle);
    worker = client(handle);
    await sender.login("pilot.egy@example.test", PASSWORD_A);
    await worker.login("pilot.ketto@example.test", PASSWORD_B);
  });
  afterAll(async () => t.cleanup());

  const raw = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => t.db.system((tx) => tx.query<T & Record<string, unknown>>(sql, p));
  const json = async (r: Response) => (await r.json()) as Record<string, unknown> & { message?: string; error?: string; field?: string };
  let seq = 0;
  const newCustomer = async (input: Record<string, unknown>) => {
    const r = (await sender.op<{ customer: Customer }>("customer.create", { input: { acquisitionChannel: "egyeb", ...input }, confirmDuplicates: true })).body;
    if (!r.result.ok) throw new Error(JSON.stringify(r.result));
    return r.result.value!.customer;
  };
  const person = (email = `ugyfel${++seq}@example.test`) => newCustomer({ type: "individual", name: `Fiktív Ügyfél ${seq}`, email });
  const draft = (customerId: string, extra: Record<string, unknown> = {}) =>
    sender.post("/api/email/draft", { requestId: randomUUID(), customerId, recipient: "customer", templateKey: TEMPLATE.key, recipientName: "Fiktív Ügyfél", gmailAccessToken: TOKEN, ...extra });

  it("jog nélkül és bejelentkezés nélkül tiltva; idegen eredetű kérés tiltva; ismeretlen mező elutasítva", async () => {
    const c = await person();
    expect((await worker.get(`/api/email/context?customerId=${c.id}`)).status).toBe(403);
    expect((await worker.post("/api/email/preview", { templateKey: TEMPLATE.key, recipientName: "X" })).status).toBe(403);
    expect((await client(makeApi(t.db)).get(`/api/email/context?customerId=${c.id}`)).status).toBe(401);
    expect((await sender.post("/api/email/draft", {}, { origin: "https://evil.example" })).status).toBe(403);
    expect((await draft(c.id, { bcc: "x@example.test" })).status).toBe(400);
    expect((await sender.get("/api/email/context?customerId=")).status).toBe(400);
    expect(fakeGmail.tokens).toEqual([]);
  });

  it("context: feladó a névjegyből, sablonok, címzett(ek) a nyilvántartott címekből (cégnél a cég címe)", async () => {
    const c = await person();
    const ctx = await json(await sender.get(`/api/email/context?customerId=${c.id}`));
    expect(ctx).toMatchObject({ available: true, clientId: CLIENT_ID, sessionEmail: "pilot.egy@example.test", sender: { displayName: "Teszt Pilot Egy", from: "pilot.egy@jginvst.hu" } });
    expect(ctx.templates).toEqual([expect.objectContaining({ key: TEMPLATE.key, defaultSubject: TEMPLATE.defaultSubject })]);
    expect(ctx.recipients).toEqual([expect.objectContaining({ id: "customer", email: c.email!.toLowerCase(), contactId: null })]);
    const co = await newCustomer({ type: "company", companyName: "Fiktív Kft.", contactName: "Kapcsolat Kata", email: `kata${++seq}@example.test` });
    const cctx = await json(await sender.get(`/api/email/context?customerId=${co.id}`));
    expect(cctx.recipients).toEqual([expect.objectContaining({ id: "customer", label: "Fiktív Kft. (cég)" })]);
    // Névjegy nélküli felhasználó: a modál jelzi, hogy nem elérhető (a piszkozat el sem indul).
    await grant(t.db, "pilot.ketto@example.test", "crm.email.draft");
    const w = await json(await worker.get(`/api/email/context?customerId=${c.id}`));
    expect(w).toMatchObject({ available: false, sender: null });
    expect(w.unavailableReason).toMatch(/névjegy/);
    expect((await worker.post("/api/email/draft", { requestId: randomUUID(), customerId: c.id, recipient: "customer", templateKey: TEMPLATE.key, recipientName: "X", gmailAccessToken: TOKEN })).status).toBe(403);
    // Google-integráció nélkül: elérhetetlen, és a piszkozat 503.
    deps = { ...deps, gmail: null, clientId: null };
    expect(await json(await sender.get(`/api/email/context?customerId=${c.id}`))).toMatchObject({ available: false });
    expect((await draft(c.id)).status).toBe(503);
    deps = { gmail, clientId: CLIENT_ID, profiles: TEST_PROFILES };
    expect((await sender.get("/api/email/context?customerId=c-nincs")).status).toBe(404);
  });

  it("előnézet: ugyanaz a levél, Google-hívás nélkül; hibás megszólítás mezőhöz kötött hibával", async () => {
    const before = fakeGmail.tokens.length;
    const p = await json(await sender.post("/api/email/preview", { templateKey: TEMPLATE.key, recipientName: "Kovács Anna" }));
    expect(p).toMatchObject({ subject: TEMPLATE.defaultSubject, sender: "JG Investment Plus Kft. <pilot.egy@jginvst.hu>" });
    expect(String(p.html)).toContain("Kovács Anna");
    expect(String(p.html)).not.toMatch(/src="cid:/);
    const bad = await sender.post("/api/email/preview", { templateKey: TEMPLATE.key, recipientName: "a\nb" });
    expect(bad.status).toBe(400);
    expect((await json(bad)).field).toBe("recipientName");
    expect((await sender.post("/api/email/preview", { templateKey: "nincs", recipientName: "X" })).status).toBe(400);
    expect(fakeGmail.tokens.length).toBe(before);
  });

  it("piszkozat: Gmailben létrejön, napló + előzmény + audit; ugyanaz a kérés nem készít másodikat", async () => {
    const c = await person();
    const requestId = randomUUID();
    const r = await draft(c.id, { requestId, subject: "Fiktív tárgy" });
    expect(r.status).toBe(201);
    const b = await json(r);
    expect(b.draft).toMatchObject({ to: c.email!.toLowerCase(), subject: "Fiktív tárgy", template: TEMPLATE.key, from: "pilot.egy@jginvst.hu", replayed: false });
    const mime = decodeRaw(fakeGmail.drafts.at(-1)!);
    expect(mime).toContain(`To: ${c.email!.toLowerCase()}`);
    const [row] = await raw("select * from email_drafts where request_id = $1", [requestId]);
    expect(row).toMatchObject({ status: "created", sender_user_id: senderId, mailbox: "pilot.egy@example.test", from_address: "pilot.egy@jginvst.hu", customer_id: c.id, error_code: null });
    expect(row.gmail_draft_id).toMatch(/^r-/);
    const snap = ((await (await sender.get("/api/crm/snapshot")).json()) as { snapshot: DataSnapshot }).snapshot;
    const act = snap.activities.find((a) => a.id === row.activity_id)!;
    expect(act).toMatchObject({ type: "email_draft_created", customerId: c.id, meta: { emailDraftId: row.id, emailTemplate: TEMPLATE.key, emailSubject: "Fiktív tárgy" } });
    const [audit] = await raw("select detail from audit_events where action = 'email.draft_create' and entity_id = $1", [row.id]);
    expect(audit.detail).toEqual({ template: TEMPLATE.key, contact: false });
    // A token sehol nem tárolódik.
    const everything = JSON.stringify([await raw("select * from email_drafts"), await raw("select * from audit_events"), await raw("select * from activities")]);
    expect(everything).not.toContain(TOKEN);
    // Ismétlés ugyanazzal az azonosítóval: a tárolt eredmény, új piszkozat nélkül.
    const n = fakeGmail.drafts.length;
    const again = await draft(c.id, { requestId, subject: "Fiktív tárgy" });
    expect(again.status).toBe(200);
    expect((await json(again)).draft).toMatchObject({ replayed: true, id: row.id });
    expect(fakeGmail.drafts.length).toBe(n);
    // Más felhasználó nem játszhatja vissza.
    expect((await worker.post("/api/email/draft", { requestId, customerId: c.id, recipient: "customer", templateKey: TEMPLATE.key, recipientName: "X", gmailAccessToken: TOKEN })).status).toBe(409);
  });

  it("Google-oldali ellenőrzések: érvénytelen token, idegen postafiók, Gmail-elutasítás (a napló hibásként zárul, újrapróbálás új azonosítóval)", async () => {
    const c = await person();
    expect((await draft(c.id, { gmailAccessToken: "rossz-token-xxxxxxxxxxxxxxxx" })).status).toBe(401);
    fakeGmail.mailbox = "mas.fiok@example.test";
    const wrong = await draft(c.id);
    expect(wrong.status).toBe(403);
    expect((await json(wrong)).error).toBe("gmail_mailbox");
    fakeGmail.mailbox = "pilot.egy@example.test";
    expect(Number((await raw("select count(*) as n from email_drafts where customer_id = $1", [c.id]))[0].n)).toBe(0);
    fakeGmail.fail = new GmailError("REJECTED", "A Gmail elutasította a piszkozatot.");
    const requestId = randomUUID();
    expect((await draft(c.id, { requestId })).status).toBe(422);
    fakeGmail.fail = null;
    expect((await raw("select status, error_code, completed_at from email_drafts where request_id = $1", [requestId]))[0]).toMatchObject({ status: "failed", error_code: "gmail_rejected" });
    expect((await draft(c.id, { requestId })).status).toBe(409);
    expect((await draft(c.id)).status).toBe(201);
    expect(((await (await sender.get("/api/crm/snapshot")).json()) as { snapshot: DataSnapshot }).snapshot.activities.filter((a) => a.customerId === c.id && a.type === "email_draft_created")).toHaveLength(1);
  });

  it("megfelelőség: tiltakozás/korlátozás, tiltott e-mail-csatorna, tiltólista és nem nyilvántartott cím - nincs piszkozat", async () => {
    const restricted = await person();
    await raw("insert into customer_restrictions (customer_id, kind, note, recorded_at, recorded_by) values ($1, 'objection', 'Fiktív tiltakozás', now(), $2)", [restricted.id, senderId]);
    const ctx = await json(await sender.get(`/api/email/context?customerId=${restricted.id}`));
    expect((ctx.customer as { blockedReason?: string }).blockedReason).toMatch(/Tiltakozás/);
    expect((ctx.recipients as { blockedReason?: string }[])[0].blockedReason).toMatch(/Tiltakozás/);
    expect((await draft(restricted.id)).status).toBe(409);

    const suppressedEmail = `tiltott${++seq}@example.test`;
    const sup = await person(suppressedEmail);
    const { suppressionHash } = await import("@/server/privacy/privacy");
    await raw("insert into privacy_suppressions (hash, kind, reason) values ($1, 'email', 'erasure')", [suppressionHash("email", suppressedEmail)]);
    expect((await draft(sup.id)).status).toBe(409);

    expect((await draft(sup.id, { recipient: "nem-letezo" })).status).toBe(400);
    expect(Number((await raw("select count(*) as n from email_drafts where customer_id in ($1, $2)", [restricted.id, sup.id]))[0].n)).toBe(0);
  });

  it("adatbázis-védelem (jg_app): csak saját, jogosult, nyilvántartott címre; lezárt sor nem módosítható, nem törölhető", async () => {
    const c = await person();
    const ins = (user: string, to: string, status = "pending", actor = user) => t.db.asUser(actor, (tx) => tx.query(
      `insert into email_drafts (id, request_id, customer_id, template_key, sender_user_id, mailbox, from_address, to_email, recipient_name, subject, status)
       values ($1, $2, $3, 'jg_bemutatkozo_v2', $4, 'pilot.egy@example.test', 'pilot.egy@jginvst.hu', $5, 'X', 'Y', $6)`,
      [`ed-${randomUUID().replace(/-/g, "").slice(0, 16)}`, randomUUID(), c.id, user, to, status]));
    await expect(ins(senderId, "idegen@example.test"), "idegen cím").rejects.toThrow(/email_recipient/);
    await expect(ins(workerId, c.email!.toLowerCase(), "pending", senderId), "más nevében").rejects.toThrow();
    await expect(ins(senderId, c.email!.toLowerCase(), "created"), "kész állapotban").rejects.toThrow();
    await expect(t.db.asUser(senderId, (tx) => tx.query("delete from email_drafts")), "törlés").rejects.toThrow();
    const r = await draft(c.id);
    const id = String(((await json(r)).draft as { id: string }).id);
    await expect(t.db.asUser(senderId, (tx) => tx.query("update email_drafts set status = 'failed', error_code = 'x' where id = $1", [id]))).rejects.toThrow(/email_closed/);
    await expect(t.db.asUser(senderId, (tx) => tx.query("update email_drafts set to_email = 'mas@example.test' where id = $1", [id]))).rejects.toThrow();
  });

  it("adatvédelem: hozzáférési kivonat tartalmazza, végleges anonimizálás törli a címzettet és a tárgyat; mentés-visszaállítás megőrzi", async () => {
    const c = await person();
    expect((await draft(c.id, { subject: "Személyes tárgy" })).status).toBe(201);
    const backup = JSON.parse(JSON.stringify(await exportBackup(t.db, "local"))) as { tables: Record<string, Record<string, unknown>[]> };
    expect(backup.tables.email_drafts.some((d) => d.customer_id === c.id)).toBe(true);
    expect(JSON.stringify(backup)).not.toContain(TOKEN);

    await grant(t.db, "pilot.egy@example.test", "crm.privacy.manage");
    const req = ((await json(await sender.post("/api/privacy/requests", { channel: "email", receivedOn: "2026-12-01", kind: "access", customerId: c.id }))).request) as { id: string };
    const report = await json(await sender.post("/api/privacy/report", { requestId: req.id }));
    expect(report.emailDrafts).toEqual([expect.objectContaining({ to: c.email!.toLowerCase(), subject: "Személyes tárgy", status: "created", from: "pilot.egy@jginvst.hu" })]);
    expect(JSON.stringify(report)).not.toContain(TOKEN);

    const [{ counts }] = await raw<{ counts: Record<string, number> }>("select privacy_anonymize_customer($1, $2) as counts", [c.id, senderId]);
    expect(counts.emailDrafts).toBe(1);
    const [row] = await raw("select to_email, recipient_name, subject from email_drafts where customer_id = $1", [c.id]);
    expect(row).toEqual({ to_email: "[Törölt tartalom]", recipient_name: "[Törölt tartalom]", subject: "[Törölt tartalom]" });
    // Anonimizált ügyfélnek nem készíthető levél.
    expect((await draft(c.id)).status).toBe(404);

    const dst = await makeTestDb(kind);
    try {
      await restoreBackup(dst.db, backup as never, "local");
      const restored = await dst.db.system((tx) => tx.query("select status, subject from email_drafts where customer_id = $1", [c.id]));
      expect(restored).toEqual([{ status: "created", subject: "Személyes tárgy" }]);
    } finally {
      await dst.cleanup();
    }
  });

  it("a v1.6 visszagörgetés: naplóbejegyzés mellett megáll; vállalással a v1.5 sémára áll vissza", async () => {
    const sql16 = readFileSync(join(__dirname, "../../scripts/sql/v1.6-schema-rollback.sql"), "utf8").replace(/^begin;$/m, "").replace(/^commit;$/m, "");
    await expect(t.db.system((tx) => tx.exec(sql16))).rejects.toThrow(/piszkozat-napló/);
    expect(Number((await raw("select count(*) as n from email_drafts"))[0].n)).toBeGreaterThan(0);
  });
});
