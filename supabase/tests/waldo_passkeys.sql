begin;
create extension if not exists pgtap with schema extensions;
select plan(31);
delete from vault.secrets where name='waldo_router_hmac';
select vault.create_secret('fixture-router','waldo_router_hmac');

-- Passkeys: challenges taken once by the owner they were issued to, a credential that belongs to one passkey, at most 10 an owner,
-- a counter that only moves forward, and everything gone with the account. Synthetic values.
create function pg_temp.sig(msg text,at bigint) returns text language sql as $$ select encode(extensions.hmac(at::text||'.'||msg,'fixture-router','sha256'),'hex') $$;
create function pg_temp.now_() returns bigint language sql as $$ select extract(epoch from now())::bigint $$;
create function pg_temp.challenge(n int) returns text language sql as $$ select rpad('chal' || n::text, 43, 'x') $$;
create function pg_temp.sign_in_challenge(c text) returns uuid language sql as $$
  select waldo.passkey_sign_in_challenge(c,pg_temp.now_(),pg_temp.sig('passkey.signin.'||c,pg_temp.now_())) $$;
create function pg_temp.register(owner text,c text) returns jsonb language sql as $$
  select waldo.passkey_register_challenge(owner,c,pg_temp.now_(),pg_temp.sig('passkey.register.'||owner||'.'||c,pg_temp.now_())) $$;
create function pg_temp.take(id uuid,purpose text,owner text) returns text language sql as $$
  select waldo.passkey_take_challenge(id,purpose,owner,pg_temp.now_(),pg_temp.sig('passkey.take.'||purpose||'.'||owner||'.'||id::text,pg_temp.now_())) $$;
create function pg_temp.add(owner text,body jsonb) returns jsonb language sql as $$
  select waldo.passkey_add(owner,body::text,pg_temp.now_(),pg_temp.sig('passkey.add.'||owner||'.'||md5(body::text),pg_temp.now_())) $$;
create function pg_temp.key(cred text,label text default 'iPhone') returns jsonb language sql as $$
  select jsonb_build_object('credential_id',cred,'public_key','pQECAyYgASFYIA','sign_count',0,'transports',jsonb_build_array('internal','hybrid'),'synced',true,'label',label) $$;
create function pg_temp.lookup(cred text) returns jsonb language sql as $$
  select waldo.passkey_for_sign_in(cred,pg_temp.now_(),pg_temp.sig('passkey.lookup.'||cred,pg_temp.now_())) $$;
create function pg_temp.used(id uuid,n bigint) returns boolean language sql as $$
  select waldo.passkey_used(id,n,pg_temp.now_(),pg_temp.sig('passkey.used.'||id::text||'.'||n::text,pg_temp.now_())) $$;
create function pg_temp.list(owner text) returns jsonb language sql as $$
  select waldo.passkey_list(owner,pg_temp.now_(),pg_temp.sig('passkey.list.'||owner,pg_temp.now_())) $$;
create function pg_temp.remove(owner text,id uuid) returns jsonb language sql as $$
  select waldo.passkey_remove(owner,id,pg_temp.now_(),pg_temp.sig('passkey.remove.'||owner||'.'||id::text,pg_temp.now_())) $$;

insert into waldo.owners(id,do_name,email) values
  ('9a300000-0000-0000-0000-0000000000a3','pk-owner-a','pk-a@example.invalid'),
  ('9a300000-0000-0000-0000-0000000000b3','pk-owner-b','pk-b@example.invalid');

select is(array(select f from unnest(array['passkey_sign_in_challenge(text,bigint,text)','passkey_register_challenge(text,text,bigint,text)',
    'passkey_take_challenge(uuid,text,text,bigint,text)','passkey_add(text,text,bigint,text)','passkey_for_sign_in(text,bigint,text)',
    'passkey_used(uuid,bigint,bigint,text)','passkey_list(text,bigint,text)','passkey_remove(text,uuid,bigint,text)']) f
  where not has_function_privilege('anon','waldo.'||f,'execute') or has_function_privilege('authenticated','waldo.'||f,'execute')
     or has_function_privilege('service_role','waldo.'||f,'execute')),'{}'::text[],'only the runtime key calls the eight, with a signature');
select is(array(select r from unnest(array['anon','authenticated','service_role']) r where has_function_privilege(r,'waldo.passkey_view(waldo.passkeys)','execute')),
  '{}'::text[],'no role calls the view helper');
select is(array(select r||'.'||t from unnest(array['anon','authenticated','service_role']) r,
  unnest(array['waldo.passkey_users','waldo.passkeys','waldo.passkey_challenges']) t
  where has_table_privilege(r,t,'select') or has_table_privilege(r,t,'insert') or has_table_privilege(r,t,'update') or has_table_privilege(r,t,'delete')),
  '{}'::text[],'no role reads or writes the tables directly');
select ok((select bool_and(c.relrowsecurity and c.relforcerowsecurity) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'waldo' and c.relname in ('passkey_users','passkeys','passkey_challenges')),'row-level security is forced on every table');
select throws_ok($$ select waldo.passkey_for_sign_in('Ab3',extract(epoch from now())::bigint,'forged') $$,'42501','unsigned router call','a forged call is refused');
select throws_ok(format($$ select waldo.passkey_list('pk-owner-b',%s,%L) $$,pg_temp.now_(),pg_temp.sig('passkey.list.pk-owner-a',pg_temp.now_())),
  '42501','unsigned router call','one owner''s signature never lists another''s passkeys');

-- Sign-in challenges name no owner and are taken once.
create temp table c(name text primary key, id uuid);
insert into c values ('s1', pg_temp.sign_in_challenge(pg_temp.challenge(1)));
select is(pg_temp.sign_in_challenge('short'),null,'a challenge that is not 32 random bytes is not kept');
select is(pg_temp.take((select id from c where name='s1'),'sign_in',''),pg_temp.challenge(1),'a sign-in challenge is taken');
select is(pg_temp.take((select id from c where name='s1'),'sign_in',''),null,'and only once');
insert into c values ('s2', pg_temp.sign_in_challenge(pg_temp.challenge(2)));
update waldo.passkey_challenges set expires_at = now() - interval '1 second' where id = (select id from c where name='s2');
select is(pg_temp.take((select id from c where name='s2'),'sign_in',''),null,'one out of time is not taken');
select is((select count(*)::int from waldo.passkey_challenges where id = (select id from c where name='s2')),0,'and is gone after the try');

-- Register challenges belong to the owner they were issued to.
create temp table r(name text primary key, v jsonb);
insert into r values ('a1', pg_temp.register('pk-owner-a',pg_temp.challenge(3)));
select ok((select v ? 'challenge_id' and v->>'email' = 'pk-a@example.invalid' and v->'exclude' = '[]'::jsonb and v->>'user_handle' ~ '^[A-Za-z0-9_-]{43}$' from r where name='a1'),
  'a register challenge carries the owner''s user handle and email, and nothing to exclude yet');
insert into r values ('a2', pg_temp.register('pk-owner-a',pg_temp.challenge(4)));
select is((select v->>'user_handle' from r where name='a2'),(select v->>'user_handle' from r where name='a1'),'the owner keeps one user handle');
select is(pg_temp.take(((select v->>'challenge_id' from r where name='a1'))::uuid,'register','pk-owner-a'),null,'a newer challenge replaces the owner''s earlier one');
select is(pg_temp.take(((select v->>'challenge_id' from r where name='a2'))::uuid,'register','pk-owner-b'),null,'another owner cannot take it');
select is(pg_temp.take(((select v->>'challenge_id' from r where name='a2'))::uuid,'sign_in',''),null,'nor can a sign-in');
select is(pg_temp.take(((select v->>'challenge_id' from r where name='a2'))::uuid,'register','pk-owner-a'),pg_temp.challenge(4),'the owner takes it');

-- Keeping, finding and using a passkey.
select is(pg_temp.add('pk-owner-a',pg_temp.key('Ab3_-xY9QwErTyUiOp'))->'passkey'->>'label','iPhone','a verified passkey is kept, with its label');
select is(pg_temp.add('pk-owner-b',pg_temp.key('Ab3_-xY9QwErTyUiOp')),'{"error":"passkey_refused"}'::jsonb,'a credential belongs to one passkey across every owner');
select is(pg_temp.add('pk-owner-a',pg_temp.key('Ab3') || '{"owner":"pk-owner-b"}'),'{"error":"invalid_request"}'::jsonb,'a payload with any other key is refused');
select is(pg_temp.add('pk-owner-a',pg_temp.key('Ab3','')),'{"error":"invalid_request"}'::jsonb,'as is an empty label');
select is((pg_temp.register('pk-owner-a',pg_temp.challenge(5))->'exclude'->0->>'credential_id'),'Ab3_-xY9QwErTyUiOp','a new register challenge excludes the passkeys the owner holds');
select is((select jsonb_build_array(v->>'do_name',v->>'user_handle' = (select x.v->>'user_handle' from r x where x.name='a1')) from (select pg_temp.lookup('Ab3_-xY9QwErTyUiOp') v) q),
  '["pk-owner-a",true]'::jsonb,'a credential finds its owner and their user handle');
select is(pg_temp.lookup('unknown-credential'),null,'an unknown credential finds no one');
select ok(pg_temp.used((pg_temp.lookup('Ab3_-xY9QwErTyUiOp')->>'id')::uuid,7) and pg_temp.used((pg_temp.lookup('Ab3_-xY9QwErTyUiOp')->>'id')::uuid,3),'a use is recorded');
select is((select jsonb_build_array(sign_count, last_used_at is not null) from waldo.passkeys where credential_id='Ab3_-xY9QwErTyUiOp'),'[7,true]'::jsonb,
  'and the counter only moves forward');
select is((select jsonb_agg(jsonb_build_array(p->>'label',p ? 'public_key',p ? 'credential_id')) from jsonb_array_elements(pg_temp.list('pk-owner-a')->'passkeys') p),
  '[["iPhone",false,false]]'::jsonb,'the owner''s list shows each passkey without its key or credential');
select is(pg_temp.remove('pk-owner-b',(pg_temp.lookup('Ab3_-xY9QwErTyUiOp')->>'id')::uuid),'{"removed":false}'::jsonb,'another owner cannot remove it');

-- The cap, a suspended owner, and the account going.
insert into waldo.passkeys(owner_id,credential_id,public_key,synced,label)
  select '9a300000-0000-0000-0000-0000000000a3','cap'||n,'pQECAyYgASFYIA',true,'cap' from generate_series(1,9) n;
select is(pg_temp.add('pk-owner-a',pg_temp.key('Eleventh')),'{"error":"passkey_limit"}'::jsonb,'an owner holds at most 10 passkeys');
update waldo.owners set state='suspended' where id='9a300000-0000-0000-0000-0000000000a3';
select is(pg_temp.lookup('Ab3_-xY9QwErTyUiOp'),null,'a suspended owner''s passkey signs no one in');
update waldo.owners set state='active' where id='9a300000-0000-0000-0000-0000000000a3';
delete from waldo.owners where id='9a300000-0000-0000-0000-0000000000a3';
select is((select count(*)::int from waldo.passkeys p full join waldo.passkey_users u using (owner_id) where coalesce(p.owner_id,u.owner_id)='9a300000-0000-0000-0000-0000000000a3'),0,
  'deleting the account deletes its passkeys and user handle');

select * from finish();
rollback;
