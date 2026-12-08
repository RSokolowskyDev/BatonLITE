// Loaded before every test file: never let tests read or write the real
// .baton-data/config.json (they used to add "Small" profiles and rewrite logRoot).
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.BATON_HOME) process.env.BATON_HOME = mkdtempSync(path.join(os.tmpdir(), 'baton-test-home-'));
process.env.BATON_MANAGE_LOCAL_RUNTIMES = '0';
