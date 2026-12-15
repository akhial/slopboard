-- Quota holders and dated account-equivalent allocations.
--
-- Upstream subscriptions are pooled across the proxy, so holders (e.g. Memo,
-- TaalimUP, Speed Transfer, Wizuit) are assigned fungible account-equivalent
-- seats per provider (1.0 = one top-tier account like Claude Max20 / Codex Pro
-- / Antigravity Ultra; fractional values like 0.25 split one account across
-- multiple holders). One holder may be marked `is_remainder` to automatically
-- absorb any unallocated supply in each provider pool.

create table holders (
  id           text primary key,
  name         text not null unique,
  is_remainder boolean not null default false,
  note         text,
  created_at   timestamptz not null default now()
);

create unique index holders_single_remainder_idx
  on holders ((true))
  where is_remainder;

create table holder_allocations (
  holder_id      text not null references holders (id) on delete cascade,
  provider       text not null,
  effective_from date not null,
  seats          numeric not null check (seats >= 0),
  note           text,
  updated_at     timestamptz not null default now(),
  primary key (holder_id, provider, effective_from)
);

create index holder_allocations_provider_date_idx
  on holder_allocations (provider, effective_from, holder_id);
