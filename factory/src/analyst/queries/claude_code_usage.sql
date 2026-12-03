-- Claude Code's own telemetry: claude_code.api_request events by role and model
SELECT coalesce(a(attrs, 'factory.role'), '(none)') AS role,
       coalesce(a(attrs, 'model'), '(none)') AS model,
       coalesce(a(attrs, 'factory.session_path'), '(none)') AS session_path,
       an(attrs, 'factory.attempt') AS attempt,
       count(*) AS requests,
       sum(coalesce(an(attrs, 'input_tokens'), 0)) AS input_tokens,
       sum(coalesce(an(attrs, 'output_tokens'), 0)) AS output_tokens,
       sum(coalesce(an(attrs, 'cache_creation_tokens'), 0)) AS cache_write_tokens,
       sum(coalesce(an(attrs, 'cache_read_tokens'), 0)) AS cache_read_tokens,
       sum(coalesce(an(attrs, 'input_tokens'), 0) + coalesce(an(attrs, 'output_tokens'), 0)
           + coalesce(an(attrs, 'cache_creation_tokens'), 0)) AS work_tokens,
       sum(an(attrs, 'cost_usd')) AS cost_usd,
       quantile_cont(an(attrs, 'duration_ms'), 0.5) AS p50_ms,
       quantile_cont(an(attrs, 'duration_ms'), 0.95) AS p95_ms
FROM events
WHERE name = 'claude_code.api_request'
GROUP BY ALL
ORDER BY cost_usd DESC NULLS LAST, role, model, session_path, attempt;
