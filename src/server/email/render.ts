import { randomUUID } from "node:crypto";
import { EMAIL_PATTERN, type SenderProfile } from "./profiles";
import type { EmailTemplate } from "./templates";

/**
 * v1.6: a levél ellenőrzése, kitöltése, előnézete és MIME-összeállítása - a JG Email System app/lib/email.mjs moduljának átvétele (azonos
 * szabályok, szövegek és MIME-szerkezet), sablonfüggetlen formában. A modul csak ÖSSZEÁLLÍT egy levelet; küldeni nem tud.
 *
 * Eltérés az Email Systemtől: a CRM-ben pontosan EGY címzett van (az ügyfél vagy a cég kapcsolattartójának nyilvántartott címe), a
 * címzettet a szerver az ügyféladatlapból választja ki - a kérés csak azt mondja meg, melyik nyilvántartott cím legyen.
 */
export const MAX_SUBJECT_LENGTH = 200;
export const MAX_NAME_LENGTH = 100;
const SENDER_ADDRESS = /^[a-z0-9._-]+@jginvst\.hu$/;
const PREVIEW_HEAD = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">\n<base target="_blank">`;
const PREVIEW_FONT_MARKER = "<!-- előnézet: a webfontot a Gmail sem tölti be, ezért itt sem -->";

export class FormError extends Error {
  constructor(public field: "to" | "recipientName" | "subject" | "template", message: string) {
    super(message);
    this.name = "FormError";
  }
}

export function validateRecipientName(name: unknown): string {
  if (typeof name !== "string" || name.trim() === "") throw new FormError("recipientName", "A megszólítás neve kötelező.");
  if (/[\r\n\u2028\u2029]/.test(name)) throw new FormError("recipientName", "A megszólítás neve nem tartalmazhat sortörést.");
  const t = name.trim();
  if (/[\u0000-\u001F\u007F-\u009F]/.test(t)) throw new FormError("recipientName", "A megszólítás neve nem tartalmazhat vezérlőkaraktert.");
  if (/[<>{}]/.test(t)) throw new FormError("recipientName", "A megszólítás neve nem tartalmazhat < > { } karaktert.");
  if (Array.from(t).length > MAX_NAME_LENGTH) throw new FormError("recipientName", `A megszólítás neve legfeljebb ${MAX_NAME_LENGTH} karakter lehet.`);
  return t;
}

export function validateSubject(subject: unknown, fallback: string): string {
  const s = subject === undefined ? fallback : subject;
  if (typeof s !== "string" || s.trim() === "") throw new FormError("subject", "A tárgy kötelező.");
  if (/[\r\n]/.test(s)) throw new FormError("subject", "A tárgy nem tartalmazhat sortörést.");
  const t = s.trim();
  if (/[\u0000-\u001F\u007F-\u009F]/.test(t)) throw new FormError("subject", "A tárgy nem tartalmazhat vezérlőkaraktert.");
  if (t.length > MAX_SUBJECT_LENGTH) throw new FormError("subject", `A tárgy legfeljebb ${MAX_SUBJECT_LENGTH} karakter lehet.`);
  return t;
}

/** Egyetlen címzett: egyszerű cím, sortörés, vessző és szóköz nélkül (fejléc-injektálás kizárva). */
export function validateRecipient(to: unknown): string {
  if (typeof to !== "string" || to.trim() === "") throw new FormError("to", "A címzett e-mail-címe kötelező.");
  const t = to.trim();
  if (/[\r\n,;\s]/.test(t) || t.length > 254 || !EMAIL_PATTERN.test(t)) throw new FormError("to", "A címzett e-mail-címe érvénytelen.");
  return t;
}

/** A feladó a névjegy jóváhagyott .hu címe - soha nem kérésből jön, és nincs visszaesés a .com postafiókra. */
export function senderAddressOf(profile: SenderProfile): string {
  const a = profile?.contactEmail;
  if (typeof a !== "string" || !SENDER_ADDRESS.test(a)) throw new Error("A jóváhagyott .hu feladócím hiányzik; a levél nem készült el.");
  return a;
}
export const senderDisplayOf = (t: EmailTemplate, p: SenderProfile) => `${t.senderName} <${senderAddressOf(p)}>`;
const fromHeaderOf = (t: EmailTemplate, p: SenderProfile) => `"${t.senderName}" <${senderAddressOf(p)}>`;

const escapeHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Helyőrzők kitöltése pontos előfordulásszámmal; az érték szó szerint kerül be (split/join), {{…}} nem maradhat. */
function fill(template: string, values: Record<string, string>, expected: Readonly<Record<string, number>>): string {
  let out = template;
  for (const [token, n] of Object.entries(expected)) {
    const parts = out.split(token);
    if (parts.length !== n + 1) throw new Error(`A sablon ${token} helyőrzője hiányzik vagy nem a várt számban szerepel.`);
    out = parts.join(values[token] ?? "");
  }
  if (/\{\{[^}]*\}\}/.test(out)) throw new Error("A sablonban feloldatlan helyőrző maradt; a levél nem készült el.");
  return out;
}

export function renderEmail(t: EmailTemplate, recipientName: string, profile: SenderProfile): { html: string; text: string } {
  const name = validateRecipientName(recipientName);
  if (!profile || (["displayName", "contactEmail", "phone", "phoneTel", "websiteLabel", "websiteUrl"] as const).some((k) => typeof profile[k] !== "string")) {
    throw new Error("A személyes névjegy hiányzik; a levél nem készíthető el.");
  }
  const values = (esc: (v: string) => string) => ({
    "{{RECIPIENT_NAME}}": esc(name), "{{SIG_NAME}}": esc(profile.displayName), "{{SIG_EMAIL}}": esc(profile.contactEmail), "{{SIG_PHONE}}": esc(profile.phone),
    "{{SIG_PHONE_TEL}}": esc(profile.phoneTel), "{{SIG_WEB_LABEL}}": esc(profile.websiteLabel), "{{SIG_WEB_URL}}": esc(profile.websiteUrl),
  });
  return { html: fill(t.html, values(escapeHtml), t.htmlTokens), text: fill(t.text, values((v) => v), t.textTokens) };
}

/** Küldhető HTML -> böngészőben megjeleníthető előnézet (cid: -> data:, webfont nélkül, szigorú CSP-vel a dokumentum fejében). */
export function toPreviewHtml(t: EmailTemplate, html: string): string {
  if (/<script/i.test(html)) throw new Error("Az e-mail nem tartalmazhat <script> elemet.");
  const used = new Set<string>();
  let out = html.replace(/src="cid:([A-Za-z0-9]+)"/g, (_m, cid: string) => {
    const a = t.assets[cid];
    if (!a) throw new Error(`Hiányzó előnézeti kép a CID-hez: ${cid}`);
    used.add(cid);
    return `src="data:${a.mimeType};base64,${a.base64}"`;
  });
  for (const cid of Object.keys(t.assets)) if (!used.has(cid)) throw new Error(`Nem használt előnézeti kép: ${cid}`);
  out = out.replace(/<link href="https:\/\/fonts\.googleapis\.com[^>]*>/, () => PREVIEW_FONT_MARKER);
  const charset = '<meta charset="utf-8">';
  if (!out.includes(charset)) throw new Error("Az előnézet nem biztosítható: a sablon <meta charset> eleme hiányzik.");
  return out.replace(charset, () => `${charset}\n${PREVIEW_HEAD}`);
}

// ---- MIME (RFC 2045/2046/2047/2387) - azonos szerkezet a JG Email System buildMime-jával ----
function encodeHeader(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  const chars = Array.from(value);
  const words: string[] = [];
  for (let i = 0; i < chars.length; i += 12) words.push(`=?UTF-8?B?${Buffer.from(chars.slice(i, i + 12).join(""), "utf8").toString("base64")}?=`);
  return words.join("\r\n ");
}
const wrap76 = (b64: string) => (b64.match(/.{1,76}/g) || [""]).join("\r\n");

export function buildMime(t: EmailTemplate, m: { to: string; from: string; subject: string; text: string; html: string }): string {
  const related = `jg_related_${randomUUID().replace(/-/g, "")}`;
  const alternative = `jg_alternative_${randomUUID().replace(/-/g, "")}`;
  const lines = ["MIME-Version: 1.0", `To: ${m.to}`, `From: ${m.from}`, `Subject: ${encodeHeader(m.subject)}`, `Content-Type: multipart/related; boundary="${related}"; type="multipart/alternative"`, ""];
  lines.push(`--${related}`, `Content-Type: multipart/alternative; boundary="${alternative}"`, "");
  lines.push(`--${alternative}`, 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", wrap76(Buffer.from(m.text, "utf8").toString("base64")));
  lines.push(`--${alternative}`, 'Content-Type: text/html; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", wrap76(Buffer.from(m.html, "utf8").toString("base64")));
  lines.push(`--${alternative}--`);
  for (const [cid, a] of Object.entries(t.assets)) {
    lines.push(`--${related}`, `Content-Type: ${a.mimeType}; name="${a.filename}"`, "Content-Transfer-Encoding: base64", `Content-ID: <${cid}>`, `X-Attachment-Id: ${cid}`, `Content-Disposition: inline; filename="${a.filename}"`, "", wrap76(a.base64));
  }
  lines.push(`--${related}--`, "");
  return lines.join("\r\n");
}

export interface DraftForm { to: string; recipientName: string; subject: string }

/** A Gmail users.drafts.create `raw` mezője (base64url). A postafióknak a névjegy authEmail-jének kell lennie (ugyanaz a személy). */
export function buildDraftRaw(t: EmailTemplate, form: DraftForm, mailbox: string, profile: SenderProfile): string {
  if (!profile || profile.authEmail !== mailbox) throw new Error("A névjegy nem a bejelentkezett fiókhoz tartozik; a piszkozat nem készült el.");
  const to = validateRecipient(form.to);
  const subject = validateSubject(form.subject, t.defaultSubject);
  const email = renderEmail(t, form.recipientName, profile);
  const used = new Set([...email.html.matchAll(/src="cid:([A-Za-z0-9]+)"/g)].map((x) => x[1]));
  for (const cid of used) if (!t.assets[cid]) throw new Error(`Hiányzó inline kép a CID-hez: ${cid}`);
  for (const cid of Object.keys(t.assets)) if (!used.has(cid)) throw new Error(`Nem használt inline kép: ${cid}`);
  const mime = buildMime(t, { to, from: fromHeaderOf(t, profile), subject, text: email.text, html: email.html });
  return Buffer.from(mime, "utf8").toString("base64url");
}
