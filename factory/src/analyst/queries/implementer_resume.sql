-- Implementer cost by why each call was (or was not) a resumed session (factory.resume)
-- resumed | cold:first_attempt | cold:no_session_recorded | cold:session_missing | cold:error_before_session
SELECT resume,
       count(*) AS calls,
       sum(cost) AS cost_usd,
       avg(cost) AS avg_cost_usd,
       count(*) FILTER (WHERE cost IS NULL) AS unpriced_calls
FROM agent_calls
WHERE role = 'implementer' AND coalesce(engine, '') <> 'fake'
GROUP BY resume
ORDER BY cost_usd DESC NULLS LAST, resume;
