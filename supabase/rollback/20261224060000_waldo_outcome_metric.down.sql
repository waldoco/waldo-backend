-- Removes the outcome metric: its view, function and two tables, with the counts they hold. The cost ledger is untouched. A Worker
-- that still sends outcome days gets an error it logs; no run waits on it.
drop view if exists waldo.outcome_metric_daily;
drop function if exists waldo.outcome_days_set(text, text, bigint, text);
drop table if exists waldo.message_outcome_daily;
drop table if exists waldo.run_outcome_daily;
