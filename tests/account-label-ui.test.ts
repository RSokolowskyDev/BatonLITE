import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const accountUI = source.slice(source.indexOf('function accountButton'), source.indexOf("$('open-accounts').onclick"));

class Element {
  children: Element[] = [];
  textContent = '';
  value = '';
  disabled = false;
  oninput?: () => void;
  onsubmit?: (e: { preventDefault(): void }) => Promise<void>;
  setAttribute() {}
  classList = { toggle() {} };
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
}

test('account labels show saved, edited, saving and failed states', async () => {
  const list = new Element(), flow = new Element();
  let label = 'School';
  let finish!: () => void;
  let fail = false;
  const refresh = vm.runInNewContext(accountUI + '\nrefreshAccounts', {
    document: { createElement: () => new Element() },
    $: (id: string) => id === 'account-list' ? list : flow,
    setCatalog() {},
    api: async (path: string, method: string, body: { label: string }) => {
      if (path === '/api/accounts') return [{ name: 'Codex', accounts: [{ id: 'school', label }] }];
      if (method === 'PATCH') {
        if (fail) throw new Error('Network error');
        await new Promise<void>(resolve => { finish = resolve; });
        label = body.label;
      }
    },
  });
  await refresh();
  const row = list.children[1]!;
  const [input, save, , status] = row.children;
  assert.equal(save!.textContent, '\u2713 Saved');
  assert.equal(save!.disabled, true);
  input!.value = ' Ensign '; input!.oninput!();
  assert.equal(save!.textContent, 'Save label');
  assert.equal(save!.disabled, false);
  const event = { preventDefault() {} };
  const pending = row.onsubmit!(event);
  assert.equal(save!.textContent, 'Saving\u2026');
  assert.equal(save!.disabled, true);
  finish(); await pending;
  assert.equal(input!.value, 'Ensign');
  assert.equal(save!.textContent, '\u2713 Saved');
  assert.equal(status!.textContent, 'Account label saved.');
  fail = true;
  input!.value = 'New label'; input!.oninput!();
  await row.onsubmit!(event);
  assert.equal(save!.disabled, false);
  assert.equal(save!.textContent, 'Save label');
  assert.match(flow.textContent, /Network error/);
  await refresh();
  assert.equal(list.children[1]!.children[0]!.value, 'Ensign');
  assert.equal(list.children[1]!.children[1]!.textContent, '\u2713 Saved');
});
