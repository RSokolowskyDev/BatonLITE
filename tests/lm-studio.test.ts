import assert from 'node:assert/strict';
import test from 'node:test';
import { findLoadedModel } from '../src/lm-studio.ts';

const gemma = { key: 'gemma', max_context_length: 262144,
  loaded_instances: [{ id: 'gemma-loaded', config: { context_length: 8192 } }] };

test('LM Studio uses loaded context allocation, not advertised model capacity', () => {
  const catalog = { models: [gemma, { key: 'qwen', loaded_instances: [] }] };
  const expected = { model: 'gemma-loaded', contextLength: 8192 };
  assert.deepEqual(findLoadedModel(catalog, 'default'), expected);
  assert.deepEqual(findLoadedModel(catalog, 'gemma'), expected);
  assert.deepEqual(findLoadedModel(catalog, 'gemma-loaded'), expected);
  assert.equal(findLoadedModel(catalog, 'qwen'), undefined);
});

test('LM Studio does not guess which instance a default alias selects', () => {
  const other = { key: 'qwen', loaded_instances: [{ id: 'qwen', config: { context_length: 4096 } }] };
  const catalog = { models: [gemma, other] };
  assert.equal(findLoadedModel(catalog, 'default'), undefined);
  assert.deepEqual(findLoadedModel(catalog, 'qwen'), { model: 'qwen', contextLength: 4096 });
});
