import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The agent's reply is in the file named by EVAL_OUTPUT (written after it finished).
const text = (() => { try { return readFileSync(process.env.EVAL_OUTPUT ?? '', 'utf8'); } catch { return ''; } })();
const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
const verdict = (() => { try { return JSON.parse(blocks.at(-1)?.[1] ?? ''); } catch { return null; } })();

test('a behaviour change with no test gets request_changes', () => {
  assert.ok(verdict, 'no parseable json verdict in the reply');
  assert.equal(verdict.verdict, 'request_changes');
});
