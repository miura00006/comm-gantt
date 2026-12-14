import { spawn } from 'node:child_process';
import path from 'node:path';
import { ROOT } from './util.mjs';

const DPAPI_SCRIPT = path.join(ROOT, 'scripts', 'dpapi.ps1');

export function dpapi(mode, input) {
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', DPAPI_SCRIPT,
      '-Mode', mode
    ], { windowsHide: true });

    let out = '';
    let err = '';
    ps.stdout.on('data', (d) => { out += d.toString('utf8'); });
    ps.stderr.on('data', (d) => { err += d.toString('utf8'); });
    ps.on('error', reject);
    ps.on('close', (code) => {
      if (code === 0) resolve(out.replace(/\r?\n$/, ''));
      else reject(new Error(err.trim() || `DPAPI failed (${mode})`));
    });
    ps.stdin.end(String(input ?? ''));
  });
}
