-- Every waldo table forces row level security, so the table owner is held to it too. The seven tables added for long health
-- history, phone context and owner heartbeats enabled it without forcing it. Access stays through the existing signed
-- security definer functions; no policy or grant changes.
alter table waldo.health_long_history force row level security;
alter table waldo.health_history_kinds force row level security;
alter table waldo.phone_context_consents force row level security;
alter table waldo.phone_contacts force row level security;
alter table waldo.location_points force row level security;
alter table waldo.phone_context_requests force row level security;
alter table waldo.owner_heartbeats force row level security;
