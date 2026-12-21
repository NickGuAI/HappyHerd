// Load from the runner, before starting workers or importing test code that
// caches os.tmpdir(). Only the process that creates the directory removes it.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// macOS Unix socket paths are limited to 104 bytes; checkout paths can exceed that.
const parent = fs.realpathSync(process.platform === 'darwin' ? '/tmp' : os.tmpdir());
fs.mkdirSync(parent, { recursive: true });
const scratch = fs.mkdtempSync(path.join(parent, 'test-'));
process.once('exit', () => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
Object.assign(process.env, { TMPDIR: scratch, TEMP: scratch, TMP: scratch });
