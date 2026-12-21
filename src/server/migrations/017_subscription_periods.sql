-- Configuration edits are not purchases. Older accounts predate this column,
-- so leave their registration date unknown and use observed activity instead.
alter table subscriptions add column created_at timestamptz;
alter table subscriptions alter column created_at set default now();

-- Earliest observation across windows, including accounts without weekly polls.
create index quota_samples_account_ts_idx on quota_samples (provider, source, ts);

-- Holder billing uses inclusive start / exclusive end dates. A null end marks
-- the current period, whose price and pending expiry come from subscriptions.
-- Keep history when an operator resets the account's configuration to defaults.
create table subscription_periods (
  provider         text not null,
  source           text not null,
  starts_on        date not null,
  ends_on          date,
  plan             text,
  monthly_cost_usd numeric check (monthly_cost_usd >= 0),
  billing_day      integer check (billing_day between 1 and 31),
  updated_at       timestamptz not null default now(),
  unique nulls not distinct (provider, source, ends_on),
  check (ends_on is null or starts_on < ends_on)
);
