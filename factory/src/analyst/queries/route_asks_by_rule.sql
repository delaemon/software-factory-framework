-- Router asks and ask precision by rule (hard vs soft), with n
-- ask_share = asks for this rule / all decisions; ask_precision = needed / resolved asks for this rule (n = resolved); null when nothing is resolved.
-- Hard-rule rows are not a threshold signal: learn.ts ignores them, so over-asking there is fixed by changing the rule or the upstream role, not thresholds.
-- Hard reasons roll up to the part before ':' (attempts_exhausted:implement => attempts_exhausted). wrong_auto / auto_error_rate: auto decisions later reverted or fixed; auto_error_rate = wrong_auto / resolved autos (null when none resolved).
-- Small n means low confidence.
WITH d AS (
  SELECT choice,
         CASE WHEN starts_with(reason, 'hard:') THEN 'hard' ELSE 'soft' END AS kind,
         CASE WHEN starts_with(reason, 'hard:') THEN split_part(regexp_replace(substr(reason, 6), ':[0-9]+$', ''), ':', 1)
              ELSE split_part(reason, ':', 1) END AS rule,
         json_extract_string(resolution, '$.verdict') AS verdict
  FROM decisions
)
SELECT kind, rule,
       count(*) AS decisions,
       count(*) FILTER (WHERE choice = 'ask') AS asks,
       count(*) FILTER (WHERE choice = 'ask') / nullif((SELECT count(*) FROM decisions), 0) AS ask_share,
       count(verdict) FILTER (WHERE choice = 'ask') AS resolved,
       count(*) FILTER (WHERE choice = 'ask' AND verdict = 'needed') AS needed,
       count(*) FILTER (WHERE choice = 'ask' AND verdict = 'unneeded') AS unneeded,
       count(*) FILTER (WHERE choice = 'ask' AND verdict = 'needed') / nullif(count(verdict) FILTER (WHERE choice = 'ask'), 0) AS ask_precision,
       count(*) FILTER (WHERE choice = 'auto' AND verdict = 'wrong_auto') AS wrong_auto,
       count(*) FILTER (WHERE choice = 'auto' AND verdict = 'wrong_auto') / nullif(count(verdict) FILTER (WHERE choice = 'auto'), 0) AS auto_error_rate
FROM d
GROUP BY kind, rule
ORDER BY kind, asks DESC, rule;
