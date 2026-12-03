-- Ask precision per decision reason, so over-asking has an owner (measurement only)
-- reason: 'hard:X[:...]' -> X; 'uncertain:'/'confident:' -> 'confidence'. Rates are null (not 0) when nothing resolved.
WITH d AS (
  SELECT choice,
         CASE WHEN reason LIKE 'hard:%' THEN split_part(substr(reason, 6), ':', 1)
              WHEN reason LIKE 'uncertain:%' OR reason LIKE 'confident:%' THEN 'confidence'
              ELSE coalesce(reason, '(none)') END AS reason,
         json_extract_string(resolution, '$.verdict') AS verdict
  FROM decisions
)
SELECT coalesce(choice, '(none)') AS choice,
       reason,
       count(*) AS decisions,
       count(verdict) AS resolved,
       count(*) FILTER (WHERE verdict = 'needed') AS needed,
       count(*) FILTER (WHERE verdict = 'unneeded') AS unneeded,
       count(*) FILTER (WHERE verdict = 'wrong_auto') AS wrong_auto,
       CASE WHEN choice = 'ask'
            THEN count(*) FILTER (WHERE verdict = 'needed') / nullif(count(verdict), 0) END AS ask_precision,
       CASE WHEN choice = 'auto'
            THEN count(*) FILTER (WHERE verdict = 'wrong_auto') / nullif(count(verdict), 0) END AS auto_error_rate
FROM d
GROUP BY choice, reason
ORDER BY choice, unneeded DESC, reason;
