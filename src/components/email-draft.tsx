"use client";

import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { SelectInput, TextInput } from "@/components/ui/form";
import { Button } from "@/components/ui/primitives";
import { getJson, postJson } from "@/data/data-client";
import { useCrmData } from "@/data/store";

/**
 * v1.6: levél sablonból az ügyféladatlapról - Gmail-PISZKOZATKÉNT, a munkatárs saját postafiókjában (a JG Email System folyamata).
 *
 * 1. A modál a szervertől kéri a címzetteket (csak nyilvántartott címek; a tiltottak okkal, választhatatlanul), a sablonokat és a feladót.
 * 2. Előnézet: a szerver ugyanazt a levelet rendereli, mint ami a piszkozatba kerül; a felület egy szkriptmentes, homokozott keretben mutatja.
 * 3. „Piszkozat létrehozása”: a Google Identity Services rövid életű, csak `gmail.compose` hatókörű tokent ad (a kattintásból nyíló
 *    Google-ablakban); a token egyszer megy a CRM szerveréhez, amely ellenőrzi (alkalmazás, hatókör, postafiók = bejelentkezett fiók),
 *    majd létrehozza a piszkozatot. A tokent sem a böngésző, sem a szerver nem tárolja. A levelet a munkatárs a Gmailben nézi át és küldi el.
 */
const GIS_SRC = "https://accounts.google.com/gsi/client";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.compose";

interface TokenResponse { access_token?: string; scope?: string; error?: string; error_description?: string }
interface TokenClient { requestAccessToken(overrides?: { prompt?: string; login_hint?: string }): void }
interface GoogleOAuth2 {
  initTokenClient(cfg: {
    client_id: string; scope: string; login_hint?: string; prompt?: string; include_granted_scopes?: boolean;
    callback: (r: TokenResponse) => void; error_callback?: (e: { type?: string; message?: string }) => void;
  }): TokenClient;
}
declare global { interface Window { google?: { accounts?: { oauth2?: GoogleOAuth2 } } } }

let gisPromise: Promise<GoogleOAuth2> | null = null;
/** A GIS-szkript egyszeri betöltése (a CSP csak ezt az egy külső szkriptet engedi). Hibánál a következő próbálkozás újratölt. */
function loadGis(): Promise<GoogleOAuth2> {
  if (window.google?.accounts?.oauth2) return Promise.resolve(window.google.accounts.oauth2);
  gisPromise ??= new Promise<GoogleOAuth2>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = GIS_SRC;
    s.async = true;
    s.onload = () => (window.google?.accounts?.oauth2 ? resolve(window.google.accounts.oauth2) : reject(new Error("gis")));
    s.onerror = () => reject(new Error("gis"));
    document.head.appendChild(s);
  }).catch((e) => {
    gisPromise = null;
    throw e;
  });
  return gisPromise;
}

export interface EmailRecipient { id: string; label: string; email: string; name: string; contactId: string | null; blockedReason?: string }
export interface EmailTemplateSummary { key: string; label: string; description: string; defaultSubject: string }
export interface EmailContext {
  available: boolean; unavailableReason?: string; clientId: string | null; sessionEmail: string;
  sender: { displayName: string; from: string } | null; templates: EmailTemplateSummary[];
  customer: { id: string; name: string; blockedReason?: string }; recipients: EmailRecipient[];
}
interface Preview { template: string; subject: string; recipientName: string; sender: string; html: string }
interface DraftResponse { draft: { id: string; to: string; subject: string; templateLabel: string; from: string; replayed: boolean }; message: string }

type Errors = Partial<Record<"to" | "recipientName" | "subject" | "template" | "form", string>>;

/** A „Levél sablonból” gyorsművelet: csak `crm.email.draft` joggal jelenik meg. */
export function EmailDraftButton({ customerId }: { customerId: string }) {
  const { permissions } = useCrmData();
  const [open, setOpen] = useState(false);
  if (!permissions.includes("crm.email.draft")) return null;
  return (
    <>
      <Button variant="secondary" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>Levél sablonból</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Levél sablonból (Gmail-piszkozat)" wide>
        <EmailDraftForm customerId={customerId} onClose={() => setOpen(false)} />
      </Modal>
    </>
  );
}

function EmailDraftForm({ customerId, onClose }: { customerId: string; onClose: () => void }) {
  const { reloadData } = useCrmData();
  const [ctx, setCtx] = useState<EmailContext | null>(null);
  const [loadError, setLoadError] = useState("");
  const [recipientId, setRecipientId] = useState("");
  const [templateKey, setTemplateKey] = useState("");
  const [recipientName, setRecipientName] = useState("");
  const [subject, setSubject] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState<"" | "preview" | "auth" | "draft">("");
  const [done, setDone] = useState<DraftResponse | null>(null);
  const tokenClient = useRef<TokenClient | null>(null);
  const requestId = useRef<string>("");

  useEffect(() => {
    let live = true;
    void getJson<EmailContext>(`/api/email/context?customerId=${encodeURIComponent(customerId)}`).then((r) => {
      if (!live) return;
      if (!r.ok) return setLoadError(r.message);
      const c = r.value;
      setCtx(c);
      const first = c.recipients.find((x) => !x.blockedReason) ?? null;
      setRecipientId(first?.id ?? "");
      setRecipientName(first?.name ?? "");
      const t = c.templates[0];
      setTemplateKey(t?.key ?? "");
      setSubject(t?.defaultSubject ?? "");
      if (c.available && c.clientId) {
        // A szkript előre betöltődik, hogy a Google-ablak közvetlenül a kattintásból nyíljon (különben a böngésző letiltja).
        void loadGis().then((oauth2) => {
          if (!live) return;
          tokenClient.current = oauth2.initTokenClient({
            client_id: c.clientId!, scope: GMAIL_SCOPE, login_hint: c.sessionEmail, prompt: "", include_granted_scopes: false,
            callback: () => undefined,
            // A felugró ablak bezárása vagy letiltása: nincs token, nincs piszkozat - a gomb újra használható.
            error_callback: (e) => {
              if (!live) return;
              setBusy("");
              setErrors({ form: e?.type === "popup_failed_to_open" ? "A böngésző letiltotta a Google-engedélykérő ablakot. Engedélyezd a felugró ablakot ennél az oldalnál, majd próbáld újra." : "A Google-engedélykérő ablak bezárult; piszkozat nem készült." });
            },
          });
        }).catch(() => live && setErrors({ form: "A Google-engedélykérő nem tölthető be. Ellenőrizd a hálózatot, majd nyisd meg újra az ablakot." }));
      }
    });
    return () => { live = false; };
  }, [customerId]);

  const recipient = ctx?.recipients.find((r) => r.id === recipientId) ?? null;
  const template = ctx?.templates.find((t) => t.key === templateKey) ?? null;
  const formChanged = () => { setPreview(null); requestId.current = ""; };

  if (loadError) return <p role="alert" className="text-sm text-danger">{loadError}</p>;
  if (!ctx) return <p className="text-sm text-ink-muted">Betöltés…</p>;

  if (done) {
    const gmailUrl = `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(ctx.sessionEmail)}#drafts`;
    return (
      <div className="space-y-4">
        <p role="status" className="rounded-md bg-surface-muted p-3 text-sm">
          <strong>{done.message}</strong>
          <br />Címzett: {done.draft.to} · Tárgy: {done.draft.subject} · Feladó: {done.draft.from}
        </p>
        <p className="text-sm text-ink-muted">A CRM nem küldi el a levelet. A piszkozatot az ügyfél előzményeibe is rögzítettük.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <a href={gmailUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-accent hover:underline">Gmail-piszkozatok megnyitása</a>
          <Button onClick={onClose}>Kész</Button>
        </div>
      </div>
    );
  }

  const blockedAll = ctx.recipients.length > 0 && ctx.recipients.every((r) => r.blockedReason);
  const canWork = ctx.available && !!recipient && !recipient.blockedReason && !!template;
  // Az előnézethez csak a névjegy és a sablon kell (Google-hívás nincs), így beállítatlan Google-integráció mellett is megnézhető.
  const canPreview = !!ctx.sender && !!template;

  async function showPreview() {
    setBusy("preview");
    setErrors({});
    const r = await postJson<Preview>("/api/email/preview", { templateKey, recipientName, subject });
    setBusy("");
    if (r.ok) setPreview(r.value);
    else setErrors(fieldError(r));
  }

  function createDraft() {
    if (!ctx || !recipient || !template) return;
    const client = tokenClient.current;
    if (!client) {
      setErrors({ form: "A Google-engedélykérő még nem töltődött be. Várj egy pillanatot, és próbáld újra." });
      return;
    }
    setErrors({});
    setBusy("auth");
    requestId.current ||= crypto.randomUUID();
    const id = requestId.current;
    // A visszahívást a kattintáskor kötjük be, hogy a friss űrlapértékekkel fusson; a token csak ebben a függvényben él.
    (client as TokenClient & { callback?: (r: TokenResponse) => void }).callback = (resp: TokenResponse) => {
      const granted = (resp.scope ?? "").split(/\s+/);
      if (resp.error || !resp.access_token || !granted.includes(GMAIL_SCOPE)) {
        setBusy("");
        setErrors({ form: resp.error === "access_denied" || !granted.includes(GMAIL_SCOPE) ? "A Gmail-piszkozat engedélye nem lett megadva, ezért nem készült piszkozat." : "A Google-engedélykérés nem sikerült. Próbáld újra." });
        return;
      }
      setBusy("draft");
      void postJson<DraftResponse>("/api/email/draft", {
        requestId: id, customerId: ctx.customer.id, recipient: recipient.id, templateKey: template.key, recipientName, subject, gmailAccessToken: resp.access_token,
      }).then((r) => {
        setBusy("");
        if (r.ok) {
          requestId.current = "";
          setDone(r.value);
          void reloadData();
          return;
        }
        // Hálózati hibánál ugyanazzal az azonosítóval lehet újrapróbálni (a szerver nem készít második piszkozatot); egyébként újat kap.
        if (r.status !== 0) requestId.current = "";
        setErrors(fieldError(r));
      });
    };
    client.requestAccessToken({ login_hint: ctx.sessionEmail });
  }

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); createDraft(); }} noValidate>
      {!ctx.available ? <p role="alert" className="rounded-md bg-warn-soft p-3 text-sm">{ctx.unavailableReason}</p> : null}
      {ctx.customer.blockedReason ? <p role="alert" className="rounded-md bg-warn-soft p-3 text-sm">{ctx.customer.blockedReason}</p> : null}
      {ctx.recipients.length === 0 ? <p className="text-sm text-ink-muted">Ennél az ügyfélnél nincs nyilvántartott e-mail-cím. Előbb add meg a kapcsolati adatoknál.</p> : null}

      {ctx.recipients.length > 0 ? (
        <SelectInput label="Címzett" required value={recipientId} error={errors.to} disabled={blockedAll}
          hint={recipient?.blockedReason ?? "Csak az ügyféladatlapon nyilvántartott cím választható."}
          onChange={(e) => {
            const next = ctx.recipients.find((r) => r.id === e.target.value);
            setRecipientId(e.target.value);
            if (next) setRecipientName(next.name);
            formChanged();
          }}>
          {ctx.recipients.map((r) => (
            <option key={r.id} value={r.id} disabled={!!r.blockedReason}>{r.label} — {r.email}{r.blockedReason ? " (nem írható)" : ""}</option>
          ))}
        </SelectInput>
      ) : null}

      <SelectInput label="Sablon" required value={templateKey} error={errors.template} hint={template?.description}
        onChange={(e) => {
          const t = ctx.templates.find((x) => x.key === e.target.value);
          setTemplateKey(e.target.value);
          if (t) setSubject(t.defaultSubject);
          formChanged();
        }}>
        {ctx.templates.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
      </SelectInput>

      <TextInput label="Megszólítás neve" required value={recipientName} error={errors.recipientName} maxLength={100}
        hint="A levélben: „Kedves …!” – szükség szerint igazítsd." onChange={(e) => { setRecipientName(e.target.value); formChanged(); }} />
      <TextInput label="Tárgy" required value={subject} error={errors.subject} maxLength={200} onChange={(e) => { setSubject(e.target.value); formChanged(); }} />

      {ctx.sender ? <p className="text-sm text-ink-muted">Feladó: <strong className="text-ink">{ctx.sender.displayName}</strong> névjegyével, {ctx.sender.from} címről (a Gmail-fiókodban beállított „Send mail as” alias).</p> : null}

      {preview ? (
        <section aria-label="A levél előnézete" className="space-y-2">
          <p className="text-sm text-ink-muted">Előnézet · Tárgy: <span className="text-ink">{preview.subject}</span> · Feladó: <span className="text-ink">{preview.sender}</span></p>
          {/* Szkript nélküli, homokozott keret: a levél HTML-je nem érheti el a CRM oldalát. */}
          <iframe title="A levél előnézete" sandbox="" srcDoc={preview.html} referrerPolicy="no-referrer" className="h-[28rem] w-full rounded-md border border-line bg-white" />
        </section>
      ) : null}

      {errors.form ? <p role="alert" className="text-sm text-danger">{errors.form}</p> : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>Mégse</Button>
        <Button variant="secondary" disabled={!canPreview || busy !== ""} onClick={() => void showPreview()}>{busy === "preview" ? "Előnézet…" : "Előnézet"}</Button>
        <Button type="submit" disabled={!canWork || busy !== ""}>
          {busy === "auth" ? "Google-engedély…" : busy === "draft" ? "Piszkozat készül…" : "Piszkozat létrehozása a Gmailben"}
        </Button>
      </div>
      <p className="text-xs text-ink-muted">A CRM nem küld levelet: a piszkozat a saját Gmail-fiókodba kerül, ott nézed át és onnan küldöd el. A Gmail-engedély csak erre az egy műveletre szól, és nem tárolódik.</p>
    </form>
  );
}

function fieldError(r: { status: number; message: string; field?: string }): Errors {
  const field = r.field;
  if (field === "to" || field === "recipientName" || field === "subject" || field === "template") return { [field]: r.message };
  return { form: r.message };
}
