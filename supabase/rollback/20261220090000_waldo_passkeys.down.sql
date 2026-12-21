-- Removes passkeys: every stored passkey, user handle and open challenge goes. Owners sign in with the email code, Apple or Google
-- as before; a phone keeps its passkey, which no longer signs in.
drop function if exists waldo.passkey_remove(text, uuid, bigint, text);
drop function if exists waldo.passkey_list(text, bigint, text);
drop function if exists waldo.passkey_used(uuid, bigint, bigint, text);
drop function if exists waldo.passkey_for_sign_in(text, bigint, text);
drop function if exists waldo.passkey_add(text, text, bigint, text);
drop function if exists waldo.passkey_take_challenge(uuid, text, text, bigint, text);
drop function if exists waldo.passkey_register_challenge(text, text, bigint, text);
drop function if exists waldo.passkey_sign_in_challenge(text, bigint, text);
drop function if exists waldo.passkey_view(waldo.passkeys);
drop table if exists waldo.passkey_challenges;
drop table if exists waldo.passkeys;
drop table if exists waldo.passkey_users;
