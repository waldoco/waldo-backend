-- Phone contacts and location sharing (rebuild decisions 8 and 22; contract packages/contracts/src/app/contacts-location.ts).
-- WRITTEN, NOT APPLIED: applying it needs the owner's go.
-- - Consent per source (contacts, location) and purpose (storage_compute, model_processing); the server owns status and
--   epoch. Withdrawing storage_compute deletes everything stored for that source and withdraws model_processing with it.
-- - Health has one row here, model_processing: whether Waldo's runs read the owner's health. Storing health is the health
--   plane's own consent, so a health grant needs no storage row, and withdrawing it deletes nothing.
-- - Contacts: one row per owner and contact_ref (name, phones, emails, organisation). A full upload replaces the set.
-- - Location: points kept 30 days (each upload prunes the owner's older points; reads never return them).
-- - Uploads need live storage consent at the epoch the app names, and are idempotent on request_id (24 h).
-- - Reads need both purposes live. Router-signed, anon execute only, as the sibling health calls.
create table waldo.phone_context_consents (
  owner_id uuid not null references waldo.owners(id) on delete cascade,
  source text not null check (source in ('contacts','location','health')),
  purpose text not null check (purpose in ('storage_compute','model_processing')),
  check (source <> 'health' or purpose = 'model_processing'),
  version integer not null, status text not null check (status in ('granted','withdrawn')),
  epoch integer not null default 0, granted_at timestamptz, withdrawn_at timestamptz,
  primary key (owner_id, source, purpose)
);
create table waldo.phone_contacts (
  owner_id uuid not null references waldo.owners(id) on delete cascade,
  contact_ref text not null check (char_length(contact_ref) between 1 and 200),
  display_name text not null check (char_length(display_name) between 1 and 200),
  phones jsonb not null default '[]', emails jsonb not null default '[]', organisation text,
  updated_at timestamptz not null default now(),
  primary key (owner_id, contact_ref)
);
create table waldo.location_points (
  owner_id uuid not null references waldo.owners(id) on delete cascade,
  device_id text not null, at timestamptz not null,
  latitude double precision not null check (latitude between -90 and 90), longitude double precision not null check (longitude between -180 and 180),
  accuracy_m double precision not null check (accuracy_m > 0 and accuracy_m <= 100000),
  place text check (place is null or char_length(place) <= 200),
  change text not null check (change in ('arrived','left','travel_started','travel_ended','point')),
  primary key (owner_id, device_id, at)
);
create table waldo.phone_context_requests (
  owner_id uuid not null references waldo.owners(id) on delete cascade,
  request_id text not null, result jsonb not null, created_at timestamptz not null default now(),
  primary key (owner_id, request_id)
);
alter table waldo.phone_context_consents enable row level security;
alter table waldo.phone_contacts enable row level security;
alter table waldo.location_points enable row level security;
alter table waldo.phone_context_requests enable row level security;
revoke all on waldo.phone_context_consents, waldo.phone_contacts, waldo.location_points, waldo.phone_context_requests from public, anon, authenticated;

create or replace function waldo.phone_context_owner(p_op text, p_do_name text, p_payload text, p_at bigint, p_sig text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid;
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('phone_context.' || p_op || '.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  select o.id into v_owner from waldo.owners o join auth.users u on u.id = o.auth_user_id where o.do_name = p_do_name and o.state = 'active';
  return v_owner;
end $$;
revoke all on function waldo.phone_context_owner(text,text,text,bigint,text) from public, anon, authenticated, service_role;

create or replace function waldo.phone_context_live(p_owner uuid, p_source text, p_purpose text) returns integer
language sql stable security definer set search_path = '' as $$
  select epoch from waldo.phone_context_consents where owner_id = p_owner and source = p_source and purpose = p_purpose and status = 'granted' $$;
revoke all on function waldo.phone_context_live(uuid,text,text) from public, anon, authenticated, service_role;

create or replace function waldo.phone_context_consent(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_source text; v_purpose text; v_action text; v_epoch integer; v_now integer;
begin
  v_owner := waldo.phone_context_owner('consent', p_do_name, p_payload, p_at, p_sig);
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if octet_length(p_payload) > 512 or jsonb_typeof(v_body) is distinct from 'object' then return '{"error":"invalid_request"}'; end if;
  if (v_body ? 'action') is false then
    return jsonb_build_object('consents', coalesce((select jsonb_agg(jsonb_build_object('source', source, 'purpose', purpose, 'version', version, 'status', status, 'epoch', epoch,
      'granted_at', granted_at, 'withdrawn_at', withdrawn_at) order by source, purpose) from waldo.phone_context_consents where owner_id = v_owner), '[]'::jsonb));
  end if;
  v_source := v_body->>'source'; v_purpose := v_body->>'purpose'; v_action := v_body->>'action';
  if v_source not in ('contacts','location','health') or v_purpose not in ('storage_compute','model_processing') or v_action not in ('grant','withdraw')
    or (v_source = 'health' and v_purpose <> 'model_processing')
    or (v_body->>'expected_epoch') !~ '^[0-9]{1,9}$' or (v_body->>'version') is distinct from '1' then return '{"error":"invalid_request"}'; end if;
  select coalesce(max(epoch), 0) into v_now from waldo.phone_context_consents where owner_id = v_owner and source = v_source and purpose = v_purpose;
  if v_now <> (v_body->>'expected_epoch')::integer then return '{"error":"stale_epoch"}'; end if;
  v_epoch := v_now + 1;
  if v_action = 'grant' then
    if v_purpose = 'model_processing' and v_source <> 'health' and waldo.phone_context_live(v_owner, v_source, 'storage_compute') is null then return '{"error":"storage_consent_required"}'; end if;
    insert into waldo.phone_context_consents values (v_owner, v_source, v_purpose, 1, 'granted', v_epoch, now(), null)
      on conflict (owner_id, source, purpose) do update set status = 'granted', epoch = v_epoch, granted_at = now(), withdrawn_at = null, version = 1;
  else
    update waldo.phone_context_consents set status = 'withdrawn', epoch = v_epoch, withdrawn_at = now() where owner_id = v_owner and source = v_source and purpose = v_purpose;
    if v_purpose = 'storage_compute' then
      update waldo.phone_context_consents set status = 'withdrawn', epoch = epoch + 1, withdrawn_at = now() where owner_id = v_owner and source = v_source and purpose = 'model_processing' and status = 'granted';
      if v_source = 'contacts' then delete from waldo.phone_contacts where owner_id = v_owner; else delete from waldo.location_points where owner_id = v_owner; end if;
    end if;
  end if;
  return jsonb_build_object('source', v_source, 'purpose', v_purpose, 'status', case when v_action = 'grant' then 'granted' else 'withdrawn' end, 'epoch', v_epoch);
end $$;

create or replace function waldo.phone_context_upload(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_source text; v_rid text; v_prior jsonb; v_epoch integer; v_stored integer := 0; v_removed integer := 0; v_result jsonb; v_c jsonb;
begin
  v_owner := waldo.phone_context_owner('upload', p_do_name, p_payload, p_at, p_sig);
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  if octet_length(p_payload) > 262144 then return '{"status":"refused","reason":"invalid_request"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"status":"refused","reason":"invalid_request"}'; end;
  v_source := v_body->>'source'; v_rid := v_body->>'request_id';
  if v_source not in ('contacts','location') or v_rid !~ '^[A-Za-z0-9_-]{8,96}$' or (v_body->>'consent_epoch') !~ '^[0-9]{1,9}$' then return '{"status":"refused","reason":"invalid_request"}'; end if;
  delete from waldo.phone_context_requests where owner_id = v_owner and created_at < now() - interval '24 hours';
  select result into v_prior from waldo.phone_context_requests where owner_id = v_owner and request_id = v_rid;
  if v_prior is not null then return v_prior || '{"duplicate":true}'; end if;
  v_epoch := waldo.phone_context_live(v_owner, v_source, 'storage_compute');
  if v_epoch is null then
    return jsonb_build_object('status','refused','reason', case when exists (select 1 from waldo.phone_context_consents where owner_id = v_owner and source = v_source and purpose = 'storage_compute') then 'consent_withdrawn' else 'consent_required' end);
  end if;
  if v_epoch <> (v_body->>'consent_epoch')::integer then return '{"status":"refused","reason":"stale_epoch"}'; end if;
  if v_source = 'contacts' then
    if (v_body->>'mode') = 'full' then
      delete from waldo.phone_contacts where owner_id = v_owner and contact_ref not in (select c->>'contact_ref' from jsonb_array_elements(v_body->'upserts') c);
      get diagnostics v_removed = row_count;
    else
      delete from waldo.phone_contacts where owner_id = v_owner and contact_ref in (select r #>> '{}' from jsonb_array_elements(coalesce(v_body->'removed','[]')) r);
      get diagnostics v_removed = row_count;
    end if;
    for v_c in select * from jsonb_array_elements(coalesce(v_body->'upserts','[]')) loop
      insert into waldo.phone_contacts values (v_owner, v_c->>'contact_ref', v_c->>'display_name', coalesce(v_c->'phones','[]'), coalesce(v_c->'emails','[]'), v_c->>'organisation', now())
        on conflict (owner_id, contact_ref) do update set display_name = excluded.display_name, phones = excluded.phones, emails = excluded.emails, organisation = excluded.organisation, updated_at = now();
      v_stored := v_stored + 1;
    end loop;
  else
    delete from waldo.location_points where owner_id = v_owner and at < now() - interval '30 days';
    for v_c in select * from jsonb_array_elements(coalesce(v_body->'points','[]')) loop
      if (v_c->>'at')::timestamptz < now() - interval '30 days' then continue; end if;
      insert into waldo.location_points values (v_owner, v_body->>'device_id', (v_c->>'at')::timestamptz, (v_c->>'latitude')::double precision, (v_c->>'longitude')::double precision,
        (v_c->>'accuracy_m')::double precision, v_c->>'place', v_c->>'change') on conflict do nothing;
      v_stored := v_stored + 1;
    end loop;
  end if;
  v_result := jsonb_build_object('status','stored','stored',v_stored,'removed',v_removed,'duplicate',false);
  insert into waldo.phone_context_requests values (v_owner, v_rid, v_result - 'duplicate', now());
  return v_result;
exception
  when data_exception or check_violation or not_null_violation then return '{"status":"refused","reason":"invalid_request"}';
end $$;

create or replace function waldo.phone_context_read(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_source text; v_query text; v_since timestamptz;
begin
  v_owner := waldo.phone_context_owner('read', p_do_name, p_payload, p_at, p_sig);
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  v_source := v_body->>'source';
  if octet_length(p_payload) > 512 or v_source not in ('contacts','location') then return '{"error":"invalid_request"}'; end if;
  if waldo.phone_context_live(v_owner, v_source, 'storage_compute') is null or waldo.phone_context_live(v_owner, v_source, 'model_processing') is null then return '{"error":"consent_required"}'; end if;
  if v_source = 'contacts' then
    v_query := lower(coalesce(v_body->>'query', ''));
    return jsonb_build_object('contacts', coalesce((select jsonb_agg(jsonb_build_object('contact_ref', contact_ref, 'display_name', display_name, 'phones', phones, 'emails', emails, 'organisation', organisation) order by display_name)
      from (select * from waldo.phone_contacts where owner_id = v_owner and (v_query = '' or lower(display_name) like '%' || v_query || '%' or lower(emails::text) like '%' || v_query || '%') order by display_name limit 50) c), '[]'::jsonb));
  end if;
  v_since := greatest(now() - interval '30 days', coalesce((v_body->>'since')::timestamptz, now() - interval '1 day'));
  return jsonb_build_object('points', coalesce((select jsonb_agg(jsonb_build_object('at', at, 'latitude', latitude, 'longitude', longitude, 'accuracy_m', accuracy_m, 'place', place, 'change', change) order by at)
    from (select * from waldo.location_points where owner_id = v_owner and at >= v_since order by at limit 500) p), '[]'::jsonb));
exception
  when data_exception then return '{"error":"invalid_request"}';
end $$;

revoke all on function waldo.phone_context_consent(text,text,bigint,text), waldo.phone_context_upload(text,text,bigint,text), waldo.phone_context_read(text,text,bigint,text) from public, anon, authenticated, service_role;
grant execute on function waldo.phone_context_consent(text,text,bigint,text), waldo.phone_context_upload(text,text,bigint,text), waldo.phone_context_read(text,text,bigint,text) to anon;
