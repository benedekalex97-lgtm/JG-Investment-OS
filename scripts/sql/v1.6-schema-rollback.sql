-- JG Investment OS v1.6 (0015) -> v1.5 SÉMA-visszagörgetés (2. szint). KIZÁRÓLAG külön jóváhagyás és friss titkosított mentés után, a
-- séma tulajdonosi kapcsolatával futtatandó (psql -v ON_ERROR_STOP=1 -f scripts/sql/v1.6-schema-rollback.sql; a szkript maga egy tranzakció).
-- Az 1. szintű (ajánlott) visszagörgetés csak az alkalmazáskódot állítja vissza v1.5-re: a v1.6 séma visszafelé kompatibilis (a v1.5 kód
-- a piszkozat-naplót és az új jogot nem használja), ezt a szkriptet ahhoz NEM kell futtatni.
--
-- Mit csinál: eltávolítja a 0015 objektumait (az `email_drafts` táblát és védelmi triggerét), a `crm.email.draft` jogot (a kiosztásokat is),
-- visszaállítja a jogkiosztó és az anonimizáló függvény 0014 előtti (0012 / 0013) változatát, és törli a 0015 bejegyzést a
-- schema_migrations-ből. A v1.5 szkript (v1.5-schema-rollback.sql) csak EZUTÁN futtatható. Az előzményekben rögzített „Gmail-piszkozat
-- létrehozva” események (activities) megmaradnak; a v1.5 felület általános eseményként mutatja őket.
--
-- ADATVESZTÉS-VÉDELEM: a piszkozat-napló és a jogkiosztások megszűnnének. Ha van ilyen sor, a szkript megáll, és semmi nem változik. Ha a
-- tulajdonos ezt tudatosan vállalja (a mentés tartalmazza az adatot), a kapcsolat beállításával engedélyezhető:
-- PGOPTIONS="-c jg.rollback_discard_email_drafts=yes".
begin;

do $$
declare n bigint;
begin
  select (select count(*) from email_drafts) + (select count(*) from user_permissions where permission = 'crm.email.draft') into n;
  if n > 0 and coalesce(current_setting('jg.rollback_discard_email_drafts', true), '') <> 'yes' then
    raise exception 'v1.6 rollback: % piszkozat-napló bejegyzés vagy e-mail-jog elveszne. Mentés után: PGOPTIONS="-c jg.rollback_discard_email_drafts=yes"', n;
  end if;
end $$;

-- A 0013-as anonimizáló függvény (a piszkozat-naplót nem ismeri; a tábla az alábbiakban megszűnik).
create or replace function privacy_anonymize_customer(p_customer text, p_actor text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare c customers; ph constant text := '[Törölt tartalom]';
  n_contacts int; n_acts int; n_tasks int; n_results int; n_proc int; n_req int;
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
  -- Az idempotencia-napló tárolt válaszai az ügyfél adatait tartalmazhatják: a válasz személyes adat nélküli jelölésre cserélődik.
  update request_log set response = '{"ok":false,"erased":true}'::jsonb where position(('"' || p_customer || '"') in response::text) > 0;
  get diagnostics n_req = row_count;
  -- Az érintetti nyilvántartásban csak az ügyfél-azonosító marad (a szabad szöveges érintett-megnevezés törlődik).
  update privacy_requests set subject_label = null where customer_id = p_customer and subject_label is not null;
  return jsonb_build_object('contacts', n_contacts, 'activities', n_acts, 'tasks', n_tasks, 'taskResults', n_results, 'processes', n_proc, 'requestLog', n_req);
end $$;
revoke all on function privacy_anonymize_customer(text, text) from public;

drop table email_drafts;
drop function email_drafts_guard();

delete from user_permissions where permission = 'crm.email.draft';
alter table user_permissions drop constraint user_permissions_permission_chk;
alter table user_permissions add constraint user_permissions_permission_chk check (permission in ('crm.customer.import','crm.customer.export','crm.import.history.read','crm.settings.manage','crm.users.manage','crm.settings.audit.read',
  'crm.customer.delete','crm.privacy.manage','crm.privacy.erase'));

-- A 0012-es jogkiosztó függvény (a crm.email.draft jogot nem ismeri).
create or replace function app_admin_set_permission(p_user text, p_permission text, p_grant boolean) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare caller text := app_current_user_id(); target users; n int;
begin
  if caller is null or not app_has_permission('crm.users.manage') then
    raise exception 'jg:forbidden' using errcode = '42501';
  end if;
  if p_permission is null or p_permission not in ('crm.customer.import','crm.customer.export','crm.import.history.read','crm.settings.manage','crm.users.manage','crm.settings.audit.read',
  'crm.customer.delete','crm.privacy.manage','crm.privacy.erase') then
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


delete from schema_migrations where id = '0015_crm_email_drafts';
commit;
