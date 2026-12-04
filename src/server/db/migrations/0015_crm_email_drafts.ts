import type { Migration } from "../migrate";

/**
 * 0015 - e-mail sablonból, Gmail-piszkozatként (v1.6). A JG Email System (külön repó) jóváhagyott levelei a CRM ügyféladatlapjáról
 * készíthetők el: a CRM a munkatárs SAJÁT Gmail-postafiókjában piszkozatot hoz létre (users.drafts.create), a levelet a munkatárs a
 * Gmailben nézi át és küldi el. A CRM nem küld levelet. Kizárólag additív: új tábla, új jog, az anonimizáló függvény új változata;
 * meglévő adat nem változik. A migráció SENKINEK nem ad jogot.
 *
 * - Új jog: `crm.email.draft` (levél-piszkozat készítése sablonból). Kifejezetten kiosztandó.
 * - `email_drafts`: minden piszkozat-kísérlet naplója (ki, kinek, melyik sablonnal, milyen tárggyal, melyik postafiókban, eredmény,
 *   Gmail-azonosító). A levél törzse nem tárolódik: a sablon kódban rögzített, a személyre szabott rész a megszólítás neve és a feladó
 *   névjegye, amelyek itt szerepelnek. A Gmail-hozzáférési token SEHOL nem tárolódik (csak a kérés idejére él a szerveren).
 * - Adatbázis-szintű védelem (a felület és az API megkerülésével sem): új sort csak aktív, `crm.email.draft` jogú felhasználó vehet fel,
 *   csak a saját nevében, csak aktív (nem eltávolított, nem anonimizált) ügyfélhez, rögzített tiltakozás / megkeresési korlátozás NÉLKÜL,
 *   és a címzett csak az ügyfél vagy a cég kapcsolattartójának nyilvántartott e-mail-címe lehet. A sor tartalma utólag nem módosítható;
 *   csak a saját, függőben lévő sor zárható le (elkészült / sikertelen). Törlési jog nincs.
 * - A végleges anonimizálás (GDPR 17. cikk) a piszkozat-napló címzettjét, megszólítását és tárgyát is törli.
 *
 * Visszagörgetés: scripts/sql/v1.6-schema-rollback.sql (csak külön jóváhagyással; az 1. szintű, ajánlott visszagörgetés az alkalmazáskód
 * visszaállítása - a v1.5 kód a megnövelt sémán is fut, mert a táblát és a jogot nem használja).
 */
const PERMS = `'crm.customer.import','crm.customer.export','crm.import.history.read','crm.settings.manage','crm.users.manage','crm.settings.audit.read',
  'crm.customer.delete','crm.privacy.manage','crm.privacy.erase','crm.email.draft'`;

const ADDRESS = "length(%) between 3 and 254 and % = lower(%) and % !~ '[[:space:][:cntrl:]]'";
const addr = (col: string) => ADDRESS.replaceAll("%", col);

const sql = `
alter table user_permissions drop constraint user_permissions_permission_chk;
alter table user_permissions add constraint user_permissions_permission_chk check (permission in (${PERMS}));

create or replace function app_admin_set_permission(p_user text, p_permission text, p_grant boolean) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare caller text := app_current_user_id(); target users; n int;
begin
  if caller is null or not app_has_permission('crm.users.manage') then
    raise exception 'jg:forbidden' using errcode = '42501';
  end if;
  if p_permission is null or p_permission not in (${PERMS}) then
    raise exception 'jg:invalid_permission' using errcode = '22023';
  end if;
  if p_user is null or p_user = caller then
    raise exception 'jg:self' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('jg.user_permissions', 0));
  select * into target from users where users.id = p_user for update;
  if not found then raise exception 'jg:no_user' using errcode = '22023'; end if;
  if p_grant then
    if not target.active then raise exception 'jg:inactive_user' using errcode = '22023'; end if;
    insert into user_permissions (user_id, permission, granted_by) values (p_user, p_permission, 'app:' || caller)
      on conflict (user_id, permission) do update set granted_at = now(), granted_by = excluded.granted_by, revoked_at = null, revoked_by = null
      where user_permissions.revoked_at is not null;
    get diagnostics n = row_count;
    return case when n > 0 then 'granted' else 'unchanged' end;
  end if;
  if p_permission = 'crm.users.manage' and (
    select count(*) from user_permissions up join users u on u.id = up.user_id
    where up.permission = 'crm.users.manage' and up.revoked_at is null and u.active and up.user_id <> p_user
  ) = 0 then
    raise exception 'jg:last_admin' using errcode = '42501';
  end if;
  update user_permissions set revoked_at = now(), revoked_by = 'app:' || caller
    where user_id = p_user and permission = p_permission and revoked_at is null;
  get diagnostics n = row_count;
  return case when n > 0 then 'revoked' else 'unchanged' end;
end $$;
revoke all on function app_admin_set_permission(text, text, boolean) from public;
grant execute on function app_admin_set_permission(text, text, boolean) to jg_app;

-- ------------------------------------------------------------------ Piszkozat-napló
create table email_drafts (
  id text primary key check (id ~ '^ed-[0-9a-f]{16}$'),
  request_id uuid not null unique,
  customer_id text not null references customers(id),
  company_contact_id text references company_contacts(id),
  template_key text not null check (template_key ~ '^[a-z][a-z0-9_]{1,59}$'),
  sender_user_id text not null references users(id),
  mailbox text not null check (${addr("mailbox")}),
  from_address text not null check (${addr("from_address")}),
  to_email text not null check (length(to_email) between 1 and 254 and to_email !~ '[[:cntrl:]]'),
  recipient_name text not null check (length(btrim(recipient_name)) between 1 and 100 and recipient_name !~ '[[:cntrl:]]'),
  subject text not null check (length(btrim(subject)) between 1 and 200 and subject !~ '[[:cntrl:]]'),
  status text not null default 'pending' check (status in ('pending','created','failed')),
  error_code text check (error_code is null or error_code ~ '^[a-z_]{1,40}$'),
  gmail_draft_id text check (gmail_draft_id is null or gmail_draft_id ~ '^[A-Za-z0-9_-]{1,200}$'),
  gmail_message_id text check (gmail_message_id is null or gmail_message_id ~ '^[A-Za-z0-9_-]{1,200}$'),
  activity_id text references activities(id),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint email_drafts_completed_chk check ((status = 'pending') = (completed_at is null)),
  constraint email_drafts_created_chk check ((status = 'created') = (gmail_draft_id is not null)),
  constraint email_drafts_failed_chk check ((status = 'failed') = (error_code is not null))
);
create index email_drafts_customer_idx on email_drafts(customer_id, created_at desc);
create index email_drafts_sender_idx on email_drafts(sender_user_id, created_at desc);

-- Védelem az alkalmazás szerepkörére (jg_app); a tulajdonosi kapcsolat (anonimizálás, visszaállítás) ettől független.
create or replace function email_drafts_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare actor text := nullif(current_setting('app.user_id', true), ''); c customers;
begin
  if current_user <> 'jg_app' then return new; end if;
  if tg_op = 'INSERT' then
    if actor is null or new.sender_user_id is distinct from actor or not app_has_permission('crm.email.draft') then
      raise exception 'jg:forbidden_email' using errcode = '42501';
    end if;
    if new.status <> 'pending' or new.completed_at is not null or new.gmail_draft_id is not null or new.activity_id is not null then
      raise exception 'jg:email_state' using errcode = '23514';
    end if;
    select * into c from customers where id = new.customer_id;
    if not found or c.deleted_at is not null or c.erased_at is not null then raise exception 'jg:email_customer' using errcode = '23514'; end if;
    if exists (select 1 from customer_restrictions r where r.customer_id = new.customer_id) then
      raise exception 'jg:email_restricted' using errcode = '23514';
    end if;
    if new.company_contact_id is not null and not exists (select 1 from company_contacts k where k.id = new.company_contact_id and k.company_id = new.customer_id) then
      raise exception 'jg:email_recipient' using errcode = '23514';
    end if;
    if not (
      (new.company_contact_id is null and lower(btrim(coalesce(c.email, ''))) = new.to_email)
      or (new.company_contact_id is not null and exists (select 1 from company_contacts k where k.id = new.company_contact_id and lower(btrim(coalesce(k.email, ''))) = new.to_email))
    ) then
      raise exception 'jg:email_recipient' using errcode = '23514';
    end if;
    new.created_at := now();
    return new;
  end if;
  if old.status <> 'pending' then raise exception 'jg:email_closed' using errcode = '42501'; end if;
  if new.id <> old.id or new.request_id <> old.request_id or new.customer_id <> old.customer_id or new.company_contact_id is distinct from old.company_contact_id
     or new.template_key <> old.template_key or new.sender_user_id <> old.sender_user_id or new.mailbox <> old.mailbox or new.from_address <> old.from_address
     or new.to_email <> old.to_email or new.recipient_name <> old.recipient_name or new.subject <> old.subject or new.created_at <> old.created_at then
    raise exception 'jg:protected_field' using errcode = '42501';
  end if;
  if new.status not in ('created','failed') then raise exception 'jg:email_state' using errcode = '23514'; end if;
  new.completed_at := now();
  return new;
end $$;
create trigger email_drafts_guard before insert or update on email_drafts for each row execute function email_drafts_guard();

alter table email_drafts enable row level security;
alter table email_drafts force row level security;
create policy email_drafts_read on email_drafts for select to jg_app using (app_user_ok());
create policy email_drafts_insert on email_drafts for insert to jg_app with check (app_user_ok() and sender_user_id = nullif(current_setting('app.user_id', true), ''));
create policy email_drafts_update on email_drafts for update to jg_app using (sender_user_id = nullif(current_setting('app.user_id', true), '')) with check (sender_user_id = nullif(current_setting('app.user_id', true), ''));
grant select, insert on email_drafts to jg_app;
grant update (status, error_code, gmail_draft_id, gmail_message_id, activity_id, completed_at) on email_drafts to jg_app;

-- ------------------------------------------------------------------ Végleges anonimizálás: a piszkozat-napló is
-- A 0013 változatához képest új: az email_drafts címzettje, megszólítása és tárgya helyőrzőt kap ('emailDrafts' számláló).
create or replace function privacy_anonymize_customer(p_customer text, p_actor text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare c customers; ph constant text := '[Törölt tartalom]';
  n_contacts int; n_acts int; n_tasks int; n_results int; n_proc int; n_req int; n_mail int;
begin
  select * into c from customers where id = p_customer for update;
  if not found then raise exception 'jg:not_found' using errcode = '22023'; end if;
  if c.erased_at is not null then raise exception 'jg:already_erased' using errcode = '22023'; end if;
  if not exists (select 1 from users where id = p_actor) then raise exception 'jg:no_user' using errcode = '22023'; end if;
  update customers set
    first_name = case when type = 'individual' then 'Törölt' end,
    last_name = case when type = 'individual' then 'ügyfél' end,
    display_name = case when type = 'individual' then 'Törölt ügyfél' end,
    company_name = case when type = 'company' then 'Törölt ügyfél' end,
    notes = null, email = null, phone = null, extra_phones = '{}', source = '', acquisition_detail = null,
    deleted_at = coalesce(deleted_at, now()), deleted_by = coalesce(deleted_by, p_actor),
    erased_at = now(), erased_by = p_actor, updated_at = now()
  where id = p_customer;
  update company_contacts set first_name = 'Törölt', last_name = 'kapcsolattartó', position = null, email = null, phone = null, updated_at = now()
    where company_id = p_customer;
  get diagnostics n_contacts = row_count;
  update customer_restrictions set note = ph where customer_id = p_customer;
  update activities set summary = ph, meta = null, call_outcome = null where customer_id = p_customer;
  get diagnostics n_acts = row_count;
  update tasks set title = ph, description = null, input_note = null where customer_id = p_customer;
  get diagnostics n_tasks = row_count;
  update task_results set output_text = ph where task_id in (select id from tasks where customer_id = p_customer);
  get diagnostics n_results = row_count;
  update processes set title = ph, closure_reason_note = null, source = '' where customer_id = p_customer;
  get diagnostics n_proc = row_count;
  update email_drafts set to_email = ph, recipient_name = ph, subject = ph where customer_id = p_customer;
  get diagnostics n_mail = row_count;
  -- Az idempotencia-napló tárolt válaszai az ügyfél adatait tartalmazhatják: a válasz személyes adat nélküli jelölésre cserélődik.
  update request_log set response = '{"ok":false,"erased":true}'::jsonb where position(('"' || p_customer || '"') in response::text) > 0;
  get diagnostics n_req = row_count;
  -- Az érintetti nyilvántartásban csak az ügyfél-azonosító marad (a szabad szöveges érintett-megnevezés törlődik).
  update privacy_requests set subject_label = null where customer_id = p_customer and subject_label is not null;
  return jsonb_build_object('contacts', n_contacts, 'activities', n_acts, 'tasks', n_tasks, 'taskResults', n_results, 'processes', n_proc, 'requestLog', n_req, 'emailDrafts', n_mail);
end $$;
revoke all on function privacy_anonymize_customer(text, text) from public;
`;

export const migration0015: Migration = { id: "0015_crm_email_drafts", description: "E-mail sablonból Gmail-piszkozatként: email_drafts napló (FORCE RLS, védelmi trigger), crm.email.draft jog, anonimizálás", sql };
