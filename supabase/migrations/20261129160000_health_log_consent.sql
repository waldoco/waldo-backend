-- A meal or workout the owner asks Waldo to log is health data: it is kept only under live health storage consent.
-- WRITTEN, NOT APPLIED: applying it needs the owner's go.
-- - waldo.health_log_add answers 0 (no row has id 0) when the owner has no live storage_compute consent on any source, and
--   writes nothing; the runtime tells the owner health sharing is off. Everything else is as 20260927000000.
create or replace function waldo.health_log_add(p_do_name text, p_kind text, p_logged_at timestamptz, p_source text, p_payload text, p_at bigint, p_sig text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_id bigint;
begin
  if not waldo.router_signed('health.add.' || p_do_name || '.' || p_kind || '.' || p_source || '.' || md5(p_payload), p_at, p_sig) then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  v_owner := waldo.owner_id_for(p_do_name);
  if v_owner is null then return null; end if;
  if not exists (select 1 from waldo.health_scopes s join waldo.health_consents c on c.id = s.consent_id
    where s.owner_id = v_owner and s.purpose = 'storage_compute' and c.withdrawn_at is null) then return 0; end if;
  insert into waldo.health_logs (owner_id, kind, logged_at, source, payload)
    values (v_owner, p_kind, p_logged_at, p_source, p_payload::jsonb)
    returning id into v_id;
  return v_id;
end $$;
revoke all on function waldo.health_log_add(text, text, timestamptz, text, text, bigint, text) from public;
grant execute on function waldo.health_log_add(text, text, timestamptz, text, text, bigint, text) to anon;
