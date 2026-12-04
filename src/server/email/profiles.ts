/**
 * v1.6: a JG munkatársak személyes névjegye (aláírás + feladócím) - a JG Email System (app/lib/profiles.mjs) jóváhagyott, központi
 * regiszterének átvétele, változatlan értékekkel és szabályokkal.
 *
 * A levél névjegyét és feladóját KIZÁRÓLAG a szerver választja ki a bejelentkezett CRM-felhasználó e-mail-címe alapján (amely a
 * Google-belépés igazolt címe). A kérésben nincs profilazonosító, név, telefonszám vagy feladócím; nincs visszaesés más személyre.
 * Névjegy nélküli felhasználó nem készíthet levelet (fail closed).
 *
 *   authEmail    - a Google-fiók (= CRM-felhasználó e-mail-címe = Gmail-postafiók, amelyben a piszkozat készül)
 *   contactEmail - a névjegyben látható cím ÉS a levél `From` címe: a jóváhagyott .hu cím, amelynek a Gmail-fiókban ellenőrzött
 *                  „Send mail as” aliasnak kell lennie (kézi előfeltétel, lásd docs/V1.6-EMAIL.md)
 *
 * Új munkatárs névjegye csak jóváhagyással (Alex) vehető fel; cím, beosztás, más szám nem adható hozzá jóváhagyás nélkül.
 */
export const WEBSITE = "https://www.jginvst.hu/?utm_source=bemutatkozo-level&utm_medium=email&utm_campaign=bemutatkozas&utm_content=alairas";
export const WEBSITE_LABEL = "www.jginvst.hu";
const PHONE = /^\+36 \d{2} \d{3} \d{4}$/;
const CONTACT_EMAIL = /^[a-z0-9._-]+@jginvst\.hu$/;
export const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;

/** Kisbetűs, levágott, egyszerű cím; "" ha nem az. */
export function normalizeAddress(value: unknown): string {
  if (typeof value !== "string") return "";
  const email = value.trim().toLowerCase();
  return email === "" || email.length > 254 || !EMAIL_PATTERN.test(email) ? "" : email;
}

export interface SenderProfile {
  authEmail: string;
  displayName: string;
  contactEmail: string;
  phone: string;
  phoneTel: string;
  websiteLabel: string;
  websiteUrl: string;
}
type ProfileInput = Omit<SenderProfile, "phoneTel">;

export class ProfileError extends Error {}

export interface ProfileRegistry {
  size: number;
  emails: readonly string[];
  resolve(email: string): SenderProfile | null;
}

/** Ellenőrzött, fagyasztott regiszter; a kulcs a bejegyzés authEmail-je. */
export function createProfileRegistry(entries: ProfileInput[]): ProfileRegistry {
  const map = new Map<string, SenderProfile>();
  for (const e of entries) {
    const authEmail = normalizeAddress(e?.authEmail);
    if (authEmail === "" || authEmail !== e.authEmail) throw new ProfileError(`profile: invalid auth e-mail ${JSON.stringify(e?.authEmail)}`);
    if (map.has(authEmail)) throw new ProfileError(`profile: duplicate ${authEmail}`);
    if (typeof e.displayName !== "string" || e.displayName.trim() !== e.displayName || e.displayName === "" || e.displayName.length > 60 || /[\u0000-\u001F\u007F-\u009F<>{}]/.test(e.displayName)) throw new ProfileError(`profile ${authEmail}: invalid displayName`);
    if (typeof e.contactEmail !== "string" || !CONTACT_EMAIL.test(e.contactEmail)) throw new ProfileError(`profile ${authEmail}: contactEmail must be a lower-case @jginvst.hu address`);
    if (typeof e.phone !== "string" || !PHONE.test(e.phone)) throw new ProfileError(`profile ${authEmail}: phone must look like +36 30 123 4567`);
    if (e.websiteUrl !== WEBSITE || e.websiteLabel !== WEBSITE_LABEL) throw new ProfileError(`profile ${authEmail}: website must be ${WEBSITE_LABEL} (${WEBSITE})`);
    map.set(authEmail, Object.freeze({ authEmail, displayName: e.displayName, contactEmail: e.contactEmail, phone: e.phone, phoneTel: e.phone.replace(/ /g, ""), websiteLabel: e.websiteLabel, websiteUrl: e.websiteUrl }));
  }
  return Object.freeze({
    size: map.size,
    emails: Object.freeze([...map.keys()]),
    resolve: (email: string) => map.get(normalizeAddress(email)) ?? null,
  });
}

/** Az éles regiszter (Alex jóváhagyása: 2026-10-11, megjelenített e-mailek 2026-10-12; azonos a JG Email System regiszterével). */
export const PROFILES = createProfileRegistry([
  { authEmail: "info@jginvst.com", displayName: "Regdon Bence", contactEmail: "info@jginvst.hu", phone: "+36 30 485 0895", websiteLabel: WEBSITE_LABEL, websiteUrl: WEBSITE },
  { authEmail: "lengyel.gabor@jginvst.com", displayName: "Lengyel Gábor", contactEmail: "lengyel.gabor@jginvst.hu", phone: "+36 30 563 2835", websiteLabel: WEBSITE_LABEL, websiteUrl: WEBSITE },
]);
