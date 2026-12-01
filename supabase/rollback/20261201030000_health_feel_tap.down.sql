-- Rolls back 20261201030000: drops the feel tap's add and read. The widened kind and source checks stay: narrowing them would
-- fail once a tap is stored, and deleting the owner's taps in a rollback would delete user data. Taps already stored stay until
-- the owner's erase or a separate, owner-approved deletion.
drop function waldo.health_feel_add(text, text, bigint, text);
drop function waldo.health_feel_read(text, text, bigint, text);
