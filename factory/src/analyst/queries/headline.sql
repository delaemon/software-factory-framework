-- Headline metrics (real runs only; fake-engine traces are counted separately and excluded)
-- One row per metric. A null value means "no data", never zero.
-- route.ask_share and ask_precision are also split into .hard (reason 'hard:*') and .threshold.
-- Hard asks are user policy with confidence 0, so learn.ts cannot tune them; only the .threshold metrics are a tuning target.
SELECT 'runs.real' AS metric,
       (SELECT count(DISTINCT trace_id) FROM spans WHERE name = 'factory.run'
          AND trace_id NOT IN (SELECT trace_id FROM fake_traces))::DOUBLE AS value
UNION ALL SELECT 'decisions.resolved',
       (SELECT count(*) FROM decisions
          WHERE json_extract_string(resolution, '$.verdict') IN ('needed', 'unneeded', 'wrong_auto'))::DOUBLE
UNION ALL SELECT 'runs.fake',
       (SELECT count(DISTINCT trace_id) FROM spans WHERE name = 'factory.run'
          AND trace_id IN (SELECT trace_id FROM fake_traces))::DOUBLE
UNION ALL SELECT 'cost_usd.real',
       (SELECT sum(cost) FROM agent_calls WHERE coalesce(engine, '') <> 'fake')
UNION ALL SELECT 'cost_usd.claude_code_events',
       (SELECT sum(an(attrs, 'cost_usd')) FROM events WHERE name = 'claude_code.api_request')
UNION ALL SELECT 'unpriced_calls.real',
       (SELECT count(*) FROM agent_calls WHERE cost IS NULL AND coalesce(engine, '') <> 'fake')::DOUBLE
UNION ALL SELECT 'work_tokens.real',
       (SELECT sum(input + output + cache_write) FROM agent_calls WHERE coalesce(engine, '') <> 'fake')
UNION ALL SELECT 'implementer.resume_share',
       (SELECT count(*) FILTER (WHERE session_path = 'resume') / nullif(count(*), 0)
          FROM agent_calls WHERE role = 'implementer' AND attempt > 1 AND coalesce(engine, '') <> 'fake')
UNION ALL SELECT 'success_rate.overall',
       (SELECT count(*) FILTER (WHERE outcome = 'pass') / nullif(count(*), 0)
          FROM nodes WHERE role IS NOT NULL AND NOT fake)
UNION ALL SELECT * FROM (
  SELECT 'success_rate.role=' || role,
         count(*) FILTER (WHERE outcome = 'pass') / count(*)
  FROM nodes WHERE role IS NOT NULL AND NOT fake GROUP BY role ORDER BY role)
UNION ALL SELECT 'attempts_to_green.mean',
       (SELECT avg(fp) FROM (SELECT min(attempt) FILTER (WHERE outcome = 'pass') AS fp
          FROM nodes WHERE NOT fake GROUP BY trace_id, node))
UNION ALL SELECT 'gate_fail_rate.overall',
       (SELECT count(*) FILTER (WHERE exit IN (1, 2)) / nullif(count(*) FILTER (WHERE exit IN (0, 1, 2)), 0)
          FROM gates WHERE trace_id NOT IN (SELECT trace_id FROM fake_traces))
UNION ALL SELECT 'route.ask_share',
       (SELECT count(*) FILTER (WHERE choice = 'ask') / nullif(count(*), 0) FROM routes)
UNION ALL SELECT 'route.ask_share.hard',
       (SELECT count(*) FILTER (WHERE choice = 'ask' AND starts_with(coalesce(reason, ''), 'hard:')) / nullif(count(*), 0) FROM routes)
UNION ALL SELECT 'route.ask_share.threshold',
       (SELECT count(*) FILTER (WHERE choice = 'ask' AND NOT starts_with(coalesce(reason, ''), 'hard:')) / nullif(count(*), 0) FROM routes)
UNION ALL SELECT 'ask_precision',
       (SELECT count(*) FILTER (WHERE json_extract_string(resolution, '$.verdict') = 'needed')
               / nullif(count(json_extract_string(resolution, '$.verdict')), 0)
          FROM decisions WHERE choice = 'ask')
UNION ALL SELECT 'ask_precision.hard',
       (SELECT count(*) FILTER (WHERE json_extract_string(resolution, '$.verdict') = 'needed')
               / nullif(count(json_extract_string(resolution, '$.verdict')), 0)
          FROM decisions WHERE choice = 'ask' AND starts_with(coalesce(reason, ''), 'hard:'))
UNION ALL SELECT 'ask_precision.threshold',
       (SELECT count(*) FILTER (WHERE json_extract_string(resolution, '$.verdict') = 'needed')
               / nullif(count(json_extract_string(resolution, '$.verdict')), 0)
          FROM decisions WHERE choice = 'ask' AND NOT starts_with(coalesce(reason, ''), 'hard:'))
UNION ALL SELECT 'auto_error_rate',
       (SELECT count(*) FILTER (WHERE json_extract_string(resolution, '$.verdict') = 'wrong_auto')
               / nullif(count(json_extract_string(resolution, '$.verdict')), 0)
          FROM decisions WHERE choice = 'auto');
