import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const selection = source.slice(source.indexOf('let config, sessions'), source.indexOf('\n}', source.indexOf('function rememberSelectedModel')) + 2);
test('model selection persists across page instances', () => {
  const values = new Map();
  const localStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const first = vm.createContext({ localStorage });
  vm.runInContext(selection + "\nselected = 'cloud-work'; rememberSelectedModel();", first);
  const second = vm.createContext({ localStorage });
  assert.equal(vm.runInContext(selection + '\nselected', second), 'cloud-work');
});
test('unavailable browser storage does not break model picker initialization', () => {
  const localStorage = { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); } };
  assert.equal(vm.runInNewContext(selection + '\nrememberSelectedModel(); selected', { localStorage }), 'primary');
});
