import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractCitations } from '../src/citation-check.ts';

test('negative mentions are not positive citations, but real and fabricated positive citations still count', () => {
  assert.deepEqual(extractCitations('There is no `read_records_fast` symbol. I could not find a file named `fast.rs`. See `src/reader.rs` and `read_records`.').files, ['src/reader.rs']);
  assert.deepEqual(extractCitations('There is no `read_records_fast` symbol. See `read_records`.').symbols, ['read_records']);
  assert.deepEqual(extractCitations('There is no `read_records_fast` symbol. The program calls `read_records_fast`.').symbols, ['read_records_fast']);
  assert.deepEqual(extractCitations('There is no `fast.rs`. See `fast.rs:23`.').files, ['fast.rs']);
});
