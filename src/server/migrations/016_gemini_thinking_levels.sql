-- Existing requested_model values already omit parenthesized thinking levels.
-- Match requestedModel in ingest.ts. Updating the grouping key queues affected
-- buckets and failed traces for refresh while keeping model and alias intact.
update events
set requested_model = regexp_replace(requested_model, '-[^-]+$', '')
where lower(provider) = 'antigravity'
  and requested_model ~* '^gemini-[^/]+(?<!-tiered)-(minimal|low|medium|high|xhigh|max)$';
