-- Record when an upstream subscription was cancelled so Slopboard can derive
-- the end of its final paid billing cycle without altering historical spend.
alter table subscriptions
  add column cancelled_at timestamptz;
