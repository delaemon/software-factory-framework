import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJson, parseVerdict } from '../../src/graph/verdict.ts';

const reviewer = { verdict: 'approve', risk: 'low', findings: [] };

test('extracts the last fenced JSON block, prose around it ignored', () => {
  const t = 'Here is a draft:\n```json\n{"verdict":"request_changes"}\n```\nFinal:\n```json\n' + JSON.stringify(reviewer) + '\n```\nThanks';
  assert.equal(extractJson(t)?.verdict, 'approve');
});

test('extracts a bare object embedded in prose, with braces inside strings', () => {
  const v = extractJson('I reviewed it. {"verdict":"approve","risk":"low","findings":[{"note":"use {x} not }"}]} done.');
  assert.equal(v?.verdict, 'approve');
  assert.equal(v?.findings[0].note, 'use {x} not }');
});

test('garbage, empty, arrays and truncated JSON are errors', () => {
  for (const t of ['', 'LGTM, ship it', '[1,2]', '{"verdict": "approve", "risk":', 'null']) {
    const r = parseVerdict('reviewer', t);
    assert.equal(r.ok, false, JSON.stringify(t));
  }
});

test('a schema violation is an error, not a pass', () => {
  assert.equal(parseVerdict('reviewer', JSON.stringify({ ...reviewer, verdict: 'yes' })).ok, false);
  assert.equal(parseVerdict('reviewer', JSON.stringify({ ...reviewer, risk: 'extreme' })).ok, false);
  assert.equal(parseVerdict('reviewer', JSON.stringify({ verdict: 'approve', risk: 'low' })).ok, false);
  assert.equal(parseVerdict('planner', JSON.stringify({ summary: 's', steps: [], files: [], risk: 'low' })).ok, false);
  assert.equal(parseVerdict('improvement-planner', JSON.stringify({ edits: [{ rank: 1, title: 't', kind: 'role', frequency: 1, evidence: [], proposal: 'p' }] })).ok, false, 'role edit without target');
});

test('outcome mapping: approve passes, request_changes fails; risk is normalised', () => {
  const a = parseVerdict('reviewer', JSON.stringify({ ...reviewer, risk: 'High' }));
  assert.ok(a.ok && a.outcome === 'pass' && a.value.risk === 'high');
  const m = parseVerdict('reviewer', JSON.stringify({ ...reviewer, risk: 'Med' }));
  assert.ok(m.ok && m.value.risk === 'medium');
  const r = parseVerdict('reviewer', JSON.stringify({ ...reviewer, verdict: 'request_changes' }));
  assert.ok(r.ok && r.outcome === 'fail');
});

test('qa: "could not verify" and verified-without-evidence are both not green (rule 5)', () => {
  const no = parseVerdict('qa', JSON.stringify({ verified: false, summary: 'could not start server', evidence: [] }));
  assert.ok(no.ok && no.outcome === 'fail');
  const bare = parseVerdict('qa', JSON.stringify({ verified: true, summary: 'trust me', evidence: [] }));
  assert.ok(bare.ok && bare.outcome === 'fail' && bare.reason === 'qa_no_evidence');
  const yes = parseVerdict('qa', JSON.stringify({ verified: true, summary: 's', evidence: [{ command: 'curl x', result: '200' }] }));
  assert.ok(yes.ok && yes.outcome === 'pass');
});

test('qa: blocked routes to ask, a missing blocked field is a behaviour failure, and malformed blocked is an error', () => {
  const blocked = parseVerdict('qa', JSON.stringify({ verified: false, blocked: true, blocked_reason: 'no db', summary: 's', evidence: [] }));
  assert.ok(blocked.ok && blocked.outcome === 'ask' && blocked.reason === 'qa_blocked');
  const plain = parseVerdict('qa', JSON.stringify({ verified: false, summary: 's', evidence: [] }));
  assert.ok(plain.ok && plain.outcome === 'fail' && plain.reason === 'qa_not_verified');
  const ev = [{ command: 'c', result: 'r' }];
  for (const bad of [
    { verified: false, blocked: 'yes', blocked_reason: 'x', summary: 's', evidence: [] },
    { verified: false, blocked: true, summary: 's', evidence: [] },
    { verified: false, blocked: true, blocked_reason: '  ', summary: 's', evidence: [] },
    { verified: true, blocked: true, blocked_reason: 'x', summary: 's', evidence: ev },
  ]) assert.equal(parseVerdict('qa', JSON.stringify(bad)).ok, false, JSON.stringify(bad));
});

test('implementer blocked and triage not actionable fail; unknown roles need {status}', () => {
  const b = parseVerdict('implementer', JSON.stringify({ status: 'blocked', summary: 's', files_changed: [] }));
  assert.ok(b.ok && b.outcome === 'fail');
  const t = parseVerdict('triage', JSON.stringify({ kind: 'question', risk: 'low', summary: 's', actionable: false }));
  assert.ok(t.ok && t.outcome === 'fail');
  assert.equal(parseVerdict('brand-new-role', '{"anything":1}').ok, false);
  const g = parseVerdict('brand-new-role', '{"status":"pass"}');
  assert.ok(g.ok && g.outcome === 'pass');
});
