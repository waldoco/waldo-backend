-- Central alarm heartbeats for the Cron fallback sweeper (rulings: Cron only as a fallback that restarts owners whose
-- alarm died). WRITTEN, NOT APPLIED: applying it needs the owner's go.
-- - waldo.owner_heartbeats: one row per owner, the last time its Durable Object's alarm ran. Operational only: no content.
-- - waldo.owner_heartbeat: the owner object reports a beat (router-signed, payload '{}'). A beat within 10 minutes of the
--   stored one writes nothing, so an alarm that runs every minute costs one write per 10 minutes.
-- - waldo.owner_heartbeat_stale: the sweeper's read (router-signed, payload {limit, stale_minutes}): active owners whose
--   last beat is older than stale_minutes, or who never beat, oldest first.
create table waldo.owner_heartbeats (
  owner_id uuid primary key references waldo.owners(id) on delete cascade,
  beat_at timestamptz not null
);
alter table waldo.owner_heartbeats enable row level security;
revoke all on table waldo.owner_heartbeats from public, anon, authenticated;

create or replace function waldo.owner_heartbeat(p_do_name text, p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner uuid;
begin
  if p_do_name is null or length(p_do_name) not between 1 and 240 or p_payload is null
    or waldo.router_signed('owner.heartbeat.' || p_do_name || '.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  if p_payload <> '{}' then return '{"error":"invalid_request"}'; end if;
  select o.id into v_owner from waldo.owners o where o.do_name = p_do_name and o.state = 'active';
  if v_owner is null then return '{"error":"not_linked"}'; end if;
  insert into waldo.owner_heartbeats(owner_id, beat_at) values (v_owner, now())
    on conflict (owner_id) do update set beat_at = now() where waldo.owner_heartbeats.beat_at < now() - interval '10 minutes';
  return '{"ok":true}';
end $$;

create or replace function waldo.owner_heartbeat_stale(p_payload text, p_at bigint, p_sig text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_body jsonb; v_limit integer; v_stale integer;
begin
  if p_payload is null or waldo.router_signed('owner.heartbeat_stale.' || md5(p_payload), p_at, p_sig) is distinct from true then
    raise exception 'unsigned router call' using errcode = '42501';
  end if;
  begin v_body := p_payload::jsonb; exception when others then return '{"error":"invalid_request"}'; end;
  if jsonb_typeof(v_body) is distinct from 'object' or exists (select 1 from jsonb_object_keys(v_body) k where k not in ('limit','stale_minutes'))
    or (v_body->>'limit') !~ '^[0-9]{1,4}$' or (v_body->>'stale_minutes') !~ '^[0-9]{1,5}$'
    or (v_body->>'limit')::integer not between 1 and 1000 or (v_body->>'stale_minutes')::integer < 15 then return '{"error":"invalid_request"}'; end if;
  v_limit := (v_body->>'limit')::integer; v_stale := (v_body->>'stale_minutes')::integer;
  return jsonb_build_object('owners', coalesce((select jsonb_agg(jsonb_build_object('do_name', s.do_name, 'beat_at', s.beat_at) order by s.beat_at nulls first, s.do_name) from (
    select o.do_name, h.beat_at from waldo.owners o left join waldo.owner_heartbeats h on h.owner_id = o.id
    where o.state = 'active' and o.do_name is not null and (h.beat_at is null or h.beat_at < now() - make_interval(mins => v_stale))
    order by h.beat_at nulls first, o.do_name limit v_limit) s), '[]'::jsonb));
end $$;

revoke all on function waldo.owner_heartbeat(text,text,bigint,text), waldo.owner_heartbeat_stale(text,bigint,text) from public, anon, authenticated, service_role;
grant execute on function waldo.owner_heartbeat(text,text,bigint,text), waldo.owner_heartbeat_stale(text,bigint,text) to anon;
