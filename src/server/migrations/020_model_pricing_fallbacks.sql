-- Broaden LiteLLM fallback matching in `model_pricing` for upstream model IDs
-- that carry context-window brackets (e.g. "[1m]"), thinking/effort suffixes
-- (e.g. "-thinking", "-high"), dated snapshots (e.g. "-20261221", "@20261221",
-- "-2026-12-21"), Anthropic provider prefixes ("anthropic/", "claude/"), or
-- dot-separated Claude versions (e.g. "claude-opus-5.6" -> "claude-opus-5-6")
-- when no exact LiteLLM entry exists.

create or replace view model_pricing as
with resolved as materialized (
  select
    m.model,
    m.provider,
    case
      when o.input_cost_per_token is not null then 'manual'
      when l.id is null then null
      when l.id = o.litellm_id then 'alias'
      when l.id in (k.price_key, k.no_effort, k.base_key, k.alt_key) then 'exact'
      else 'provider-prefix'
    end as price_source,
    l.id as litellm_id,
    coalesce(o.input_cost_per_token, l.input_cost_per_token) as input_cost,
    coalesce(o.output_cost_per_token, l.output_cost_per_token) as output_cost,
    case when o.input_cost_per_token is not null
      then coalesce(o.cache_read_cost_per_token, o.input_cost_per_token)
      else coalesce(l.cache_read_input_token_cost, l.input_cost_per_token)
    end as cache_read_cost,
    case when o.input_cost_per_token is not null
      then coalesce(o.cache_write_cost_per_token, o.input_cost_per_token)
      else coalesce(l.cache_creation_input_token_cost, l.input_cost_per_token)
    end as cache_write_cost,
    case when o.input_cost_per_token is not null
      then coalesce(o.cache_write_1h_cost_per_token, o.cache_write_cost_per_token, o.input_cost_per_token)
      else coalesce(l.cache_creation_input_token_cost_above_1hr, l.cache_creation_input_token_cost, l.input_cost_per_token)
    end as cache_write_1h_cost,
    case when o.input_cost_per_token is not null
      then o.output_cost_per_token
      else coalesce(l.output_cost_per_reasoning_token, l.output_cost_per_token)
    end as reasoning_cost,
    case when o.input_cost_per_token is not null then null else l.fast_multiplier end as fast_multiplier
  from models m
  cross join lateral (
    select lower(regexp_replace(m.model, '\([^()]*\)$', '')) as price_key
  ) k0
  cross join lateral (
    select regexp_replace(
      regexp_replace(
        regexp_replace(k0.price_key, '^(anthropic|claude)/', ''),
        '\[[^\[\]]*\]$', ''
      ),
      '-(minimal|low|medium|high|xhigh|max|auto|thinking)$', ''
    ) as no_effort
  ) k1
  cross join lateral (
    select regexp_replace(
      regexp_replace(k1.no_effort, '([-@]20\d{6}|-20\d{2}-\d{2}-\d{2})$', ''),
      '\[[^\[\]]*\]$', ''
    ) as base_key
  ) k2
  cross join lateral (
    select
      k0.price_key,
      k1.no_effort,
      k2.base_key,
      case
        when k2.base_key like 'claude-%' then regexp_replace(k2.base_key, '(\d)\.(\d)', '\1-\2', 'g')
        else k2.base_key
      end as alt_key
  ) k
  left join model_price_overrides o on o.model = m.model
  left join lateral (
    select p.id, p.input_cost_per_token, p.output_cost_per_token, p.cache_read_input_token_cost,
           p.cache_creation_input_token_cost, p.cache_creation_input_token_cost_above_1hr,
           p.output_cost_per_reasoning_token, p.fast_multiplier
    from model_prices p
    where o.input_cost_per_token is null
      and p.input_cost_per_token is not null
      and p.output_cost_per_token is not null
      and p.id in (
        o.litellm_id,
        k.price_key,
        litellm_prefix(m.provider) || '/' || k.price_key,
        k.no_effort,
        litellm_prefix(m.provider) || '/' || k.no_effort,
        k.base_key,
        litellm_prefix(m.provider) || '/' || k.base_key,
        k.alt_key,
        litellm_prefix(m.provider) || '/' || k.alt_key
      )
    order by case
      when p.id = o.litellm_id then 0
      when p.id = k.price_key then 1
      when p.id = litellm_prefix(m.provider) || '/' || k.price_key then 2
      when p.id = k.no_effort then 3
      when p.id = litellm_prefix(m.provider) || '/' || k.no_effort then 4
      when p.id = k.base_key then 5
      when p.id = litellm_prefix(m.provider) || '/' || k.base_key then 6
      when p.id = k.alt_key then 7
      else 8
    end
    limit 1
  ) l on true
)
select
  model,
  provider,
  price_source,
  litellm_id,
  input_cost::float8 as input_cost,
  output_cost::float8 as output_cost,
  cache_read_cost::float8 as cache_read_cost,
  cache_write_cost::float8 as cache_write_cost,
  cache_write_1h_cost::float8 as cache_write_1h_cost,
  reasoning_cost::float8 as reasoning_cost,
  fast_multiplier::float8 as fast_multiplier
from resolved;
