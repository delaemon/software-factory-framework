-- Shared macros and views. Files starting with "_" are setup, not report queries.
CREATE MACRO a(attrs, k) AS json_extract_string(attrs, '$."' || k || '"');
CREATE MACRO an(attrs, k) AS TRY_CAST(json_extract_string(attrs, '$."' || k || '"') AS DOUBLE);

-- A trace is "fake" if anything in it ran on the fake engine. Fake runs are
-- shown, labelled, and never counted in a headline "real" figure.
CREATE VIEW fake_traces AS
  SELECT DISTINCT trace_id FROM spans
  WHERE a(attrs, 'factory.engine') = 'fake';

CREATE VIEW agent_calls AS
  SELECT s.trace_id, s.span_id, s.parent_span_id, s.start_ms, s.duration_ms, s.status,
         a(s.attrs, 'factory.role') AS role,
         a(s.attrs, 'gen_ai.request.model') AS model,
         coalesce(a(s.attrs, 'factory.skill'), 'none') AS skill,
         a(s.attrs, 'factory.engine') AS engine,
         coalesce(a(s.attrs, 'factory.session_path'), '(none)') AS session_path,
         coalesce(a(s.attrs, 'factory.resume'), '(none)') AS resume,
         n.attempt AS attempt,
         coalesce(an(s.attrs, 'gen_ai.usage.input_tokens'), 0) AS input,
         coalesce(an(s.attrs, 'gen_ai.usage.output_tokens'), 0) AS output,
         coalesce(an(s.attrs, 'gen_ai.usage.cache_read_tokens'), 0) AS cache_read,
         coalesce(an(s.attrs, 'gen_ai.usage.cache_creation_tokens'), 0) AS cache_write,
         an(s.attrs, 'factory.cost_usd') AS cost
  FROM spans s
  -- attempt lives on the parent factory.node span; a missing parent gives NULL, never 1
  LEFT JOIN (SELECT span_id, trace_id, an(attrs, 'factory.attempt') AS attempt
             FROM spans WHERE name = 'factory.node') n
    ON n.span_id = s.parent_span_id AND n.trace_id = s.trace_id
  WHERE s.name = 'gen_ai.invoke_agent';

CREATE VIEW nodes AS
  SELECT trace_id, span_id, start_ms, duration_ms,
         a(attrs, 'factory.node') AS node,
         a(attrs, 'factory.role') AS role,
         an(attrs, 'factory.attempt') AS attempt,
         a(attrs, 'factory.outcome') AS outcome,
         trace_id IN (SELECT trace_id FROM fake_traces) AS fake
  FROM spans WHERE name = 'factory.node';

CREATE VIEW gates AS
  SELECT trace_id, span_id, parent_span_id, start_ms,
         a(attrs, 'factory.gate.name') AS gate,
         a(attrs, 'factory.gate.tier') AS tier,
         an(attrs, 'factory.gate.exit')::INTEGER AS exit
  FROM spans WHERE name = 'factory.gate';

CREATE VIEW routes AS
  SELECT trace_id, span_id,
         a(attrs, 'factory.route.choice') AS choice,
         a(attrs, 'factory.route.reason') AS reason,
         an(attrs, 'factory.route.confidence') AS confidence
  FROM spans WHERE name = 'factory.route';
