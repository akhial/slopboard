-- Storage and index optimizations to drastically cut disk I/O and WAL amplification.

-- 1. Drop duplicate / unused indexes on hot write tables:
--    - quota_samples_lookup_idx is an exact duplicate of quota_samples_pkey (provider, source, window_id, ts).
--    - events_trace_idx and events_key_ts_idx are unused by board, collector, and subscription queries.
drop index if exists quota_samples_lookup_idx;
drop index if exists events_trace_idx;
drop index if exists events_key_ts_idx;

-- 2. Keep all hot query columns inline (STORAGE MAIN) while pushing only the
--    large `raw` JSONB payload out-of-line into compressed TOAST storage, and
--    leave 15% free space per heap page for HOT updates to `quota_weeks`/`sub_cost_usd`.
alter table events
  alter column event_id          set storage main,
  alter column key_hash          set storage main,
  alter column request_id        set storage main,
  alter column trace_id          set storage main,
  alter column session_id        set storage main,
  alter column parent_session_id set storage main,
  alter column thread_id         set storage main,
  alter column node_kind         set storage main,
  alter column provider          set storage main,
  alter column executor_type     set storage main,
  alter column model             set storage main,
  alter column alias             set storage main,
  alter column requested_model   set storage main,
  alter column response_model    set storage main,
  alter column endpoint          set storage main,
  alter column auth_type         set storage main,
  alter column auth_index        set storage main,
  alter column source            set storage main,
  alter column reasoning_effort  set storage main,
  alter column service_tier      set storage main,
  alter column speed             set storage main,
  alter column fail_code         set storage main,
  alter column token_quality     set storage main,
  alter column client_ip         set storage main,
  alter column user_agent        set storage main,
  alter column raw               set storage extended;

alter table events set (
  fillfactor = 85,
  toast_tuple_target = 1024
);
