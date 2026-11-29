-- Rolls back 20261128200000: drops waldo.health_night_read. It wrote nothing, so nothing else is restored. A Worker with
-- NIGHT_RULE on then reads no night from sleep and holds by the owner's day, as before; turn the switch off first.
drop function if exists waldo.health_night_read(text, text, bigint, text);
