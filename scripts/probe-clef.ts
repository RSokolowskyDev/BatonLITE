// Opt-in live smoke test: node scripts/probe-clef.ts
// Sends only the synthetic fixture below to Workers AI, never workspace files.
import { loadConfig } from '../src/config.ts';
import { clefChecker } from '../src/evidence-check.ts';

const config = await loadConfig();
const account = /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[^/]+\/ai\/v1\/?$/;
const profile = config.providerProfiles?.find(p => account.test(p.baseUrl) && p.apiKey);
if (!profile) throw new Error('Configure a Cloudflare Workers AI provider before running this probe.');
const check = clefChecker({ accountBase: profile.baseUrl.replace(/\/ai\/v1\/?$/, ''), apiKey: profile.apiKey });
const document = 'function cancel_pending(request) { if (request.waiting) resume_request(request); }';
const cases = [
  ['supported', 'cancel_pending calls resume_request when request.waiting is true.'],
  ['contradicted', 'cancel_pending does not resume a waiting request.'],
  ['not_shown', 'resume_request persists the request to disk.'],
];
const results = await check(cases.map(([, claim]) => ({ document, claim: claim! })));
for (const [i, [expected, claim]] of cases.entries()) {
  const probabilities = results[i];
  if (!probabilities || typeof probabilities === 'number') throw new Error('Expected Clef choice probabilities.');
  const actual = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]?.[0];
  console.log(JSON.stringify({ expected, actual, claim, probabilities }));
  if (expected !== actual) process.exitCode = 1;
}
