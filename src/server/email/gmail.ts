/**
 * v1.6: Gmail-hozzáférés a bejelentkezett munkatárs SAJÁT, rövid életű hozzáférési tokenjével (Google Identity Services token-modell,
 * kizárólag `gmail.compose` hatókör) - a JG Email System app/lib/google-gmail.mjs moduljának átvétele.
 *
 * A token csak egy kérés idejére él a szerveren: nem tárolódik, nem naplózódik, és hibaüzenetben sem jelenik meg. Mindössze három
 * Google-végpontot hívunk: tokeninfo (kié és milyen hatókörű a token), users.getProfile('me'), users.drafts.create('me').
 * Ebben a fájlban nincs küldési hívás (a tesztek ezt ellenőrzik).
 */
import { normalizeAddress } from "./profiles";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.compose";
export const GOOGLE_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";
export const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1";
const TOKEN_SHAPE = /^[A-Za-z0-9._~+/-]{20,2048}={0,2}$/;

export type GmailErrorCode = "TOKEN" | "SCOPE" | "AUDIENCE" | "MAILBOX" | "REJECTED" | "UPSTREAM";
export class GmailError extends Error {
  constructor(public code: GmailErrorCode, message: string) {
    super(message);
    this.name = "GmailError";
  }
}

export interface GmailClient {
  inspectToken(accessToken: unknown): Promise<void>;
  mailboxOf(accessToken: string): Promise<string>;
  createDraft(accessToken: string, raw: string): Promise<{ draftId: string; messageId: string }>;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function createGmailClient(opts: { clientId: string; fetchImpl?: Fetch; tokeninfoUrl?: string; gmailBase?: string }): GmailClient {
  const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  const tokeninfoUrl = opts.tokeninfoUrl ?? GOOGLE_TOKENINFO_URL;
  const gmailBase = opts.gmailBase ?? GMAIL_BASE;

  async function call(url: string, init: RequestInit, what: string): Promise<{ res: Response; body: Record<string, unknown> | null }> {
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15000) });
    } catch {
      throw new GmailError("UPSTREAM", `${what}: a Google nem érhető el. Próbáld újra később.`);
    }
    let body: Record<string, unknown> | null = null;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch { /* nincs törzs */ }
    return { res, body };
  }

  return {
    /** A tokennek EHHEZ az alkalmazáshoz (audience) kell tartoznia, pontosan a piszkozat-hatókörrel, és nem járhat le azonnal. */
    async inspectToken(accessToken) {
      if (typeof accessToken !== "string" || !TOKEN_SHAPE.test(accessToken)) throw new GmailError("TOKEN", "A Gmail-engedély érvénytelen. Add meg újra.");
      const { res, body } = await call(tokeninfoUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ access_token: accessToken }).toString() }, "Gmail-engedély ellenőrzése");
      if (res.status === 400 || res.status === 401) throw new GmailError("TOKEN", "A Gmail-engedély lejárt vagy érvénytelen. Add meg újra.");
      if (!res.ok || !body) throw new GmailError("UPSTREAM", "A Gmail-engedély ellenőrzése most nem sikerült. Próbáld újra később.");
      if ((body.aud ?? body.azp) !== opts.clientId) throw new GmailError("AUDIENCE", "A Gmail-engedély nem ehhez az alkalmazáshoz tartozik.");
      const scopes = String(body.scope ?? "").split(/\s+/).filter(Boolean);
      if (!scopes.includes(GMAIL_SCOPE) || scopes.some((s) => s !== GMAIL_SCOPE)) throw new GmailError("SCOPE", "A Gmail-engedély köre nem a piszkozat-létrehozás. Add meg újra a kért engedélyt.");
      if (!(Number(body.expires_in) > 30)) throw new GmailError("TOKEN", "A Gmail-engedély lejárt. Add meg újra.");
    },

    /** A token „me” postafiókja. */
    async mailboxOf(accessToken) {
      const { res, body } = await call(`${gmailBase}/users/me/profile`, { headers: { authorization: `Bearer ${accessToken}` } }, "Postafiók ellenőrzése");
      if (res.status === 401) throw new GmailError("TOKEN", "A Gmail-engedély lejárt. Add meg újra.");
      if (res.status === 403) throw new GmailError("SCOPE", "A Gmail nem engedélyezte a postafiók azonosítását ehhez az engedélyhez.");
      if (!res.ok) throw new GmailError("UPSTREAM", "A postafiók ellenőrzése most nem sikerült. Próbáld újra később.");
      const mailbox = normalizeAddress(body?.emailAddress);
      if (mailbox === "") throw new GmailError("MAILBOX", "A postafiók azonossága nem ellenőrizhető, ezért a piszkozat nem készült el.");
      return mailbox;
    },

    /** users.drafts.create - PISZKOZAT a token tulajdonosának postafiókjában. */
    async createDraft(accessToken, raw) {
      const { res, body } = await call(`${gmailBase}/users/me/drafts`, { method: "POST", headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" }, body: JSON.stringify({ message: { raw } }) }, "Piszkozat létrehozása");
      if (res.status === 401) throw new GmailError("TOKEN", "A Gmail-engedély lejárt. Add meg újra.");
      if (res.status === 400) throw new GmailError("REJECTED", "A Gmail elutasította a piszkozatot. Ellenőrizd, hogy a .hu feladócím engedélyezett, ellenőrzött „Send mail as” alias a Gmail-fiókodban; a rendszer nem vált át automatikusan másik feladóra.");
      const id = typeof body?.id === "string" ? body.id : "";
      if (!res.ok || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new GmailError("UPSTREAM", "A Gmail nem hozta létre a piszkozatot. Próbáld újra később.");
      const msg = (body?.message as { id?: unknown } | undefined)?.id;
      return { draftId: id, messageId: typeof msg === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(msg) ? msg : "" };
    },
  };
}
