-- Passkeys: an optional way to sign in to the app (contract: packages/contracts/src/app/passkeys.ts). The phone keeps the private key
-- and unlocks it with Face ID or a fingerprint; Waldo keeps only what checks its signature: the credential id, the public key (COSE,
-- base64url), its use counter and transports, whether the phone syncs it, the owner's label for it, and when it was made and last used.
-- The Worker checks every WebAuthn answer; these functions keep what it may rely on, behind the router signature like every other
-- directory call.
--
-- - passkey_users gives each owner one random user handle, the WebAuthn user id their passkeys share. It names no one.
-- - A challenge is good for five minutes and is taken once, by deleting it, whether or not the answer to it passes. Sign-in challenges
--   name no owner; a register challenge names the owner it was issued to and only that owner can take it.
-- - An owner holds at most 10 passkeys. A credential id belongs to one passkey across every owner.
-- - Everything here cascades with the owner, so deleting the account deletes its passkeys.
-- Down: supabase/rollback/20261220090000_waldo_passkeys.down.sql drops the functions and tables.

create table waldo.passkey_users (
  owner_id uuid primary key references waldo.owners (id) on delete cascade,
  user_handle text not null unique check (user_handle ~ '^[A-Za-z0-9_-]{22,128}$'),
  created_at timestamptz not null default now()
);

create table waldo.passkeys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references waldo.owners (id) on delete cascade,
  credential_id text not null unique check (char_length(credential_id) <= 1366 and credential_id ~ '^[A-Za-z0-9_-]+$'),
  public_key text not null check (char_length(public_key) <= 4096 and public_key ~ '^[A-Za-z0-9_-]+$'),
  sign_count bigint not null default 0 check (sign_count between 0 and 4294967295),
  transports text[] not null default '{}' check (cardinality(transports) <= 7),
  synced boolean not null,
  label text not null check (char_length(label) between 1 and 64),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index passkeys_owner on waldo.passkeys (owner_id);

create table waldo.passkey_challenges (
  id uuid primary key default gen_random_uuid(),
  purpose text not null check (purpose in ('sign_in', 'register')),
  owner_id uuid references waldo.owners (id) on delete cascade,
  challenge text not null check (challenge ~ '^[A-Za-z0-9_-]{43,128}$'),
  expires_at timestamptz not null,
  check ((purpose = 'register') = (owner_id is not null))
);
create index passkey_challenges_expires on waldo.passkey_challenges (expires_at);

alter table waldo.passkey_users enable row level security;
alter table waldo.passkey_users force row level security;
alter table waldo.passkeys enable row level security;
alter table waldo.passkeys force row level security;
alter table waldo.passkey_challenges enable row level security;
alter table waldo.passkey_challenges force row level security;
revoke all on waldo.passkey_users, waldo.passkeys, waldo.passkey_challenges from public, anon, authenticated, service_role;

create function waldo.passkey_view(p_row waldo.passkeys) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', p_row.id, 'label', p_row.label,
    'created_at', to_char(p_row.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'last_used_at', case when p_row.last_used_at is null then null else to_char(p_row.last_used_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') end,
    'synced', p_row.synced)
$$;

-- A sign-in challenge. It names no owner: the passkey the phone picks says whose it is. Expired challenges go as new ones come.
create function waldo.passkey_sign_in_challenge(p_challenge text, p_at bigint, p_sig text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if not waldo.router_signed('passkey.signin.' || p_challenge, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  if p_challenge is null or p_challenge !~ '^[A-Za-z0-9_-]{43,128}$' then return null; end if;
  delete from waldo.passkey_challenges where expires_at < now();
  insert into waldo.passkey_challenges (purpose, challenge, expires_at) values ('sign_in', p_challenge, now() + interval '5 minutes') returning id into v_id;
  return v_id;
end $$;

-- A register challenge for an active owner who is not held for their agreements, with what the phone needs to make the passkey:
-- the owner's user handle (made on first use), their email to name the passkey by, and the credentials they already hold so the
-- phone does not make a second one for the same account. A newer challenge replaces the owner's earlier one.
create function waldo.passkey_register_challenge(p_do_name text, p_challenge text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_email text; v_handle text; v_id uuid;
begin
  if not waldo.router_signed('passkey.register.' || p_do_name || '.' || p_challenge, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  if p_challenge is null or p_challenge !~ '^[A-Za-z0-9_-]{43,128}$' then return '{"error":"invalid_request"}'; end if;
  select id, email into v_owner, v_email from waldo.owners where do_name = p_do_name and state = 'active' for update;
  if v_owner is null or waldo.open_owner_held(v_owner) then return '{"error":"not_linked"}'; end if;
  if (select count(*) from waldo.passkeys where owner_id = v_owner) >= 10 then return '{"error":"passkey_limit"}'; end if;
  insert into waldo.passkey_users (owner_id, user_handle)
    values (v_owner, rtrim(translate(encode(extensions.gen_random_bytes(32), 'base64'), '+/', '-_'), '='))
    on conflict (owner_id) do nothing;
  select user_handle into v_handle from waldo.passkey_users where owner_id = v_owner;
  delete from waldo.passkey_challenges where expires_at < now() or (purpose = 'register' and owner_id = v_owner);
  insert into waldo.passkey_challenges (purpose, owner_id, challenge, expires_at) values ('register', v_owner, p_challenge, now() + interval '5 minutes') returning id into v_id;
  return jsonb_build_object('challenge_id', v_id, 'user_handle', v_handle, 'email', coalesce(v_email, ''),
    'exclude', coalesce((select jsonb_agg(jsonb_build_object('credential_id', credential_id, 'transports', to_jsonb(transports)) order by created_at)
      from waldo.passkeys where owner_id = v_owner), '[]'::jsonb));
end $$;

-- Takes a challenge once: it is deleted whatever happens next. Null when it is unknown, already taken, out of time, for the other
-- purpose, or (to register) issued to another owner. p_do_name is '' for sign-in.
create function waldo.passkey_take_challenge(p_id uuid, p_purpose text, p_do_name text, p_at bigint, p_sig text) returns text
language plpgsql security definer set search_path = '' as $$
declare v_row waldo.passkey_challenges; v_owner uuid;
begin
  if not waldo.router_signed('passkey.take.' || p_purpose || '.' || p_do_name || '.' || p_id::text, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  if p_purpose = 'register' then
    select id into v_owner from waldo.owners where do_name = p_do_name and state = 'active';
    if v_owner is null then return null; end if;
    delete from waldo.passkey_challenges where id = p_id and purpose = 'register' and owner_id = v_owner returning * into v_row;
  elsif p_purpose = 'sign_in' and p_do_name = '' then
    delete from waldo.passkey_challenges where id = p_id and purpose = 'sign_in' returning * into v_row;
  else
    return null;
  end if;
  if v_row.id is null or v_row.expires_at < now() then return null; end if;
  return v_row.challenge;
end $$;

-- Keeps a passkey the Worker verified. p_payload: {credential_id, public_key, sign_count, transports, synced, label}.
create function waldo.passkey_add(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid; v_body jsonb; v_row waldo.passkeys;
begin
  if not waldo.router_signed('passkey.add.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object'
    or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('credential_id', 'public_key', 'sign_count', 'transports', 'synced', 'label'))
    or jsonb_typeof(v_body->'credential_id') is distinct from 'string' or jsonb_typeof(v_body->'public_key') is distinct from 'string'
    or jsonb_typeof(v_body->'sign_count') is distinct from 'number' or (v_body->>'sign_count') !~ '^[0-9]{1,10}$'
    or jsonb_typeof(v_body->'transports') is distinct from 'array'
    or exists (select 1 from jsonb_array_elements(v_body->'transports') t where jsonb_typeof(t) is distinct from 'string')
    or jsonb_typeof(v_body->'synced') is distinct from 'boolean' or jsonb_typeof(v_body->'label') is distinct from 'string'
  then return '{"error":"invalid_request"}'; end if;
  select id into v_owner from waldo.owners where do_name = p_do_name and state = 'active' for update;
  if v_owner is null or waldo.open_owner_held(v_owner) then return '{"error":"not_linked"}'; end if;
  if (select count(*) from waldo.passkeys where owner_id = v_owner) >= 10 then return '{"error":"passkey_limit"}'; end if;
  begin
    insert into waldo.passkeys (owner_id, credential_id, public_key, sign_count, transports, synced, label)
      values (v_owner, v_body->>'credential_id', v_body->>'public_key', (v_body->>'sign_count')::bigint,
        array(select jsonb_array_elements_text(v_body->'transports')), (v_body->>'synced')::boolean, btrim(v_body->>'label'))
      returning * into v_row;
  exception
    when unique_violation then return '{"error":"passkey_refused"}';
    when check_violation then return '{"error":"invalid_request"}';
  end;
  return jsonb_build_object('passkey', waldo.passkey_view(v_row));
end $$;

-- What the Worker needs to check a sign-in with this credential, for an active owner only; null otherwise.
create function waldo.passkey_for_sign_in(p_credential_id text, p_at bigint, p_sig text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_found jsonb;
begin
  if not waldo.router_signed('passkey.lookup.' || p_credential_id, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  select jsonb_build_object('id', p.id, 'do_name', o.do_name, 'public_key', p.public_key, 'sign_count', p.sign_count,
      'transports', to_jsonb(p.transports), 'user_handle', u.user_handle)
    into v_found
    from waldo.passkeys p join waldo.owners o on o.id = p.owner_id join waldo.passkey_users u on u.owner_id = p.owner_id
    where p.credential_id = p_credential_id and o.state = 'active';
  return v_found;
end $$;

-- After a verified sign-in: the counter only moves forward, and the use is stamped. False when the passkey or its owner is gone,
-- so the sign-in stops.
create function waldo.passkey_used(p_id uuid, p_sign_count bigint, p_at bigint, p_sig text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not waldo.router_signed('passkey.used.' || p_id::text || '.' || p_sign_count::text, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  if p_sign_count is null or p_sign_count < 0 or p_sign_count > 4294967295 then return false; end if;
  update waldo.passkeys p set sign_count = greatest(p.sign_count, p_sign_count), last_used_at = now()
    from waldo.owners o where p.id = p_id and o.id = p.owner_id and o.state = 'active';
  return found;
end $$;

create function waldo.passkey_list(p_do_name text, p_at bigint, p_sig text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_owner uuid;
begin
  if not waldo.router_signed('passkey.list.' || p_do_name, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  select id into v_owner from waldo.owners where do_name = p_do_name and state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  return jsonb_build_object('passkeys', coalesce((select jsonb_agg(waldo.passkey_view(p) order by p.created_at) from waldo.passkeys p where p.owner_id = v_owner), '[]'::jsonb));
end $$;

create function waldo.passkey_remove(p_do_name text, p_id uuid, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid;
begin
  if not waldo.router_signed('passkey.remove.' || p_do_name || '.' || p_id::text, p_at, p_sig) then raise exception 'unsigned router call' using errcode = '42501'; end if;
  select id into v_owner from waldo.owners where do_name = p_do_name and state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  delete from waldo.passkeys where id = p_id and owner_id = v_owner;
  return jsonb_build_object('removed', found);
end $$;

revoke all on function waldo.passkey_view(waldo.passkeys) from public, anon, authenticated, service_role;
revoke all on function waldo.passkey_sign_in_challenge(text, bigint, text), waldo.passkey_register_challenge(text, text, bigint, text),
  waldo.passkey_take_challenge(uuid, text, text, bigint, text), waldo.passkey_add(text, text, bigint, text), waldo.passkey_for_sign_in(text, bigint, text),
  waldo.passkey_used(uuid, bigint, bigint, text), waldo.passkey_list(text, bigint, text), waldo.passkey_remove(text, uuid, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function waldo.passkey_sign_in_challenge(text, bigint, text), waldo.passkey_register_challenge(text, text, bigint, text),
  waldo.passkey_take_challenge(uuid, text, text, bigint, text), waldo.passkey_add(text, text, bigint, text), waldo.passkey_for_sign_in(text, bigint, text),
  waldo.passkey_used(uuid, bigint, bigint, text), waldo.passkey_list(text, bigint, text), waldo.passkey_remove(text, uuid, bigint, text)
  to anon;
