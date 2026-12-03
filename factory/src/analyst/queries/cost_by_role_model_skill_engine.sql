-- Cost and tokens by role, model, skill and engine (gen_ai.invoke_agent spans)
-- work_tokens = input + output + cache writes; cache reads are shown, never summed into work.
-- cost_usd sums priced calls only; unpriced_calls says how many had no price (null, not 0).
SELECT coalesce(role, '(none)') AS role,
       coalesce(model, '(none)') AS model,
       skill,
       coalesce(engine, '(none)') AS engine,
       session_path,
       attempt,
       count(*) AS calls,
       sum(input) AS input_tokens,
       sum(output) AS output_tokens,
       sum(cache_write) AS cache_write_tokens,
       sum(cache_read) AS cache_read_tokens,
       sum(input + output + cache_write) AS work_tokens,
       sum(cost) AS cost_usd,
       count(*) FILTER (WHERE cost IS NULL) AS unpriced_calls
FROM agent_calls
GROUP BY ALL
ORDER BY cost_usd DESC NULLS LAST, calls DESC, role, model, skill, engine, session_path, attempt;
