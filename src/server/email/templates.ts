import * as introV2 from "./templates/jg-introduction-v2.generated";

/**
 * v1.6: a CRM-ből készíthető levelek ZÁRT, kódban rögzített regisztere. Egy sablon a JG Email System (külön repó) jóváhagyott levele:
 * HTML + szöveges változat helyőrzőkkel, a levélbe ágyazott (CID) képekkel. A sablon szövege a felületről NEM szerkeszthető - a
 * jóváhagyott tartalom gazdája az Email System repó; új sablon = új generált fájl (scripts/sync-email-templates.mjs) + egy bejegyzés itt,
 * kódellenőrzéssel. A helyőrzők száma sablononként rögzített: ha egy sablonváltozás elhagy vagy megkettőz egy helyőrzőt, a levél nem
 * készül el (renderEmail hibát dob, mielőtt bármi a Gmailbe kerülne).
 */
export interface EmailAsset { filename: string; mimeType: string; base64: string }

export interface EmailTemplate {
  /** Stabil kulcs (a naplóban ez szerepel). */
  key: string;
  label: string;
  description: string;
  defaultSubject: string;
  /** A feladó megjelenített neve a `From` fejlécben. */
  senderName: string;
  html: string;
  text: string;
  /** Helyőrző -> pontos előfordulásszám a HTML-, illetve a szöveges változatban. */
  htmlTokens: Readonly<Record<string, number>>;
  textTokens: Readonly<Record<string, number>>;
  /** CID -> kép. Minden képnek szerepelnie kell a HTML-ben, és a HTML csak ezekre hivatkozhat. */
  assets: Readonly<Record<string, EmailAsset>>;
  source: string;
}

/** A JG Email System személyes levélsablonjainak közös helyőrzői: megszólítás + személyes névjegy. */
const SIG_HTML = { "{{RECIPIENT_NAME}}": 1, "{{SIG_NAME}}": 1, "{{SIG_EMAIL}}": 2, "{{SIG_PHONE}}": 1, "{{SIG_PHONE_TEL}}": 1, "{{SIG_WEB_LABEL}}": 1, "{{SIG_WEB_URL}}": 1 } as const;
const SIG_TEXT = { "{{RECIPIENT_NAME}}": 1, "{{SIG_NAME}}": 1, "{{SIG_EMAIL}}": 1, "{{SIG_PHONE}}": 1, "{{SIG_PHONE_TEL}}": 0, "{{SIG_WEB_LABEL}}": 1, "{{SIG_WEB_URL}}": 1 } as const;

export const EMAIL_TEMPLATES: readonly EmailTemplate[] = Object.freeze([
  Object.freeze({
    key: "jg_bemutatkozo_v2",
    label: "Bemutatkozó levél",
    description: "A JG Investment Plus jóváhagyott bemutatkozó levele (v2): K&H Értékpapír partner, személyes megszólítással és a te névjegyeddel.",
    defaultSubject: "JG Investment Plus Kft. · A K&H Értékpapír partnere",
    senderName: "JG Investment Plus Kft.",
    html: introV2.TEMPLATE_HTML,
    text: introV2.TEMPLATE_TEXT,
    htmlTokens: SIG_HTML,
    textTokens: SIG_TEXT,
    assets: introV2.ASSETS,
    source: `JG-Email-System@${introV2.SOURCE_COMMIT.slice(0, 7)}`,
  }),
]);

export const templateByKey = (key: unknown): EmailTemplate | undefined => EMAIL_TEMPLATES.find((t) => t.key === key);

/** A felületnek szóló, tartalom nélküli lista. */
export const templateSummaries = () => EMAIL_TEMPLATES.map((t) => ({ key: t.key, label: t.label, description: t.description, defaultSubject: t.defaultSubject }));
