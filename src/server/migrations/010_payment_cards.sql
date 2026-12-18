-- Payment cards used to pay for tracked upstream subscriptions.
--
-- Cards reference one of the visual card designs bundled in the web UI
-- (`grey`, `wise`) and can optionally store their last 4 digits and a label.
-- Deleting a card leaves linked subscriptions intact and simply clears their
-- `payment_card_id` (`on delete set null`).

create table payment_cards (
  id         text primary key,
  brand      text not null check (brand in ('grey', 'wise')),
  last4      text check (last4 is null or last4 ~ '^[0-9]{4}$'),
  label      text,
  created_at timestamptz not null default now()
);

alter table subscriptions
  add column payment_card_id text references payment_cards (id) on delete set null;

create index subscriptions_payment_card_idx
  on subscriptions (payment_card_id)
  where payment_card_id is not null;
