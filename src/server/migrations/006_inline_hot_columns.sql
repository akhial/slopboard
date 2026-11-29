-- Ensure only `raw` JSONB is toasted out-of-line; keep all scalar text columns
-- (`trace_id`, `thread_id`, `session_id`, `event_id`, etc.) inline so analytical
-- sorts and distinct counts never incur per-row TOAST lookups.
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
