-- Accounts can no longer be ignored. Cancelled accounts already drop out of
-- spend and planning once their paid period ends.
alter table subscriptions drop column ignored;
