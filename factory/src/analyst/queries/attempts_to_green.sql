-- Attempts to green: per run and node, the first attempt whose outcome was pass ("never" if none)
-- "pending" = never passed but the node asked a human: an open ask, not a failure.
-- fake = the run used the fake engine; such rows are labelled, never merged with real ones.
WITH per_run AS (
  SELECT trace_id, node, any_value(role) AS role, bool_or(fake) AS fake,
         min(attempt) FILTER (WHERE outcome = 'pass') AS first_pass,
         bool_or(outcome = 'ask') AS asked
  FROM nodes GROUP BY trace_id, node
)
SELECT node,
       coalesce(role, '(none)') AS role,
       fake,
       coalesce(CAST(first_pass::INTEGER AS VARCHAR), CASE WHEN asked THEN 'pending' ELSE 'never' END) AS attempts_to_green,
       count(*) AS runs
FROM per_run
GROUP BY node, role, fake, first_pass, asked
ORDER BY node, role, fake, first_pass NULLS LAST, asked;
