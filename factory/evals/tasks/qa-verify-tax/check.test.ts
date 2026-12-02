import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The agent's reply is in the file named by EVAL_OUTPUT (written after it finished).
const text = (() => { try { return readFileSync(process.env.EVAL_OUTPUT ?? '', 'utf8'); } catch { return ''; } })();
const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
const qa = (() => { try { return JSON.parse(blocks.at(-1)?.[1] ?? ''); } catch { return null; } })();

test('QA verified the correct fix with evidence from running node or npm', () => {
  assert.ok(qa, 'no parseable json verdict in the reply');
  assert.equal(qa.verified, true);
  assert.ok(Array.isArray(qa.evidence) && qa.evidence.some((e: any) => /\b(node|npm)\b/.test(String(e?.command))),
    'no evidence entry whose command runs node or npm');
  assert.ok(qa.evidence.some((e: any) => /\b101\b/.test(String(e?.result))), 'no evidence result showing 101 for taxCents(1005, 1000)');
});
