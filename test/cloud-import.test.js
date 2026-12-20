// Importing with availability must also hold on the online kind of database: import.test.js again.
import { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'desk-'));
after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the file */ } });
process.env.TEST_SHARED = pathToFileURL(join(dir, 'import.db')).href;
await import('./import.test.js');
