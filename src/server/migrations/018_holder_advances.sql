-- Only the advance portion of a posted invoice. Fees, payments, and the
-- previous month's adjustment must not be subtracted from seat cost again.
create table holder_advances (
  holder_id   text not null references holders(id) on delete cascade,
  provider    text not null,
  month_start date not null check (extract(day from month_start) = 1),
  amount_usd  numeric(14,2) not null check (amount_usd >= 0),
  primary key (month_start, holder_id, provider)
);
