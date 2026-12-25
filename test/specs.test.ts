import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitSpec } from '../src/run.ts';

test('splitSpec: agent alone, agent:model, and Ollama names with their own colons', () => {
  assert.deepEqual(splitSpec('claude'), ['claude', '']);
  assert.deepEqual(splitSpec('claude:haiku'), ['claude', 'haiku']);
  assert.deepEqual(splitSpec('claude:glm-5.2:cloud'), ['claude', 'glm-5.2:cloud']);
  assert.deepEqual(splitSpec('claude:gpt-oss:120b-cloud'), ['claude', 'gpt-oss:120b-cloud']);
});
