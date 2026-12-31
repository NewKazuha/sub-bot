import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Shared curl_cffi runner. Secret material (cookies) is passed over stdin,
// never through argv, so it cannot leak via process listings or error output.
export function runCfFetch({
  url,
  method = 'GET',
  body = null,
  contentType = '',
  cookieHeader = '',
  timeoutMs = 45_000,
  maxBuffer = 10 * 1024 * 1024,
  requireOk = false,
  locationOnly = false,
  maxBytes = 0,
  bodyOut = '',
  metaOut = '',
  requestTimeoutSec = 0,
  scriptPath = path.resolve('scripts/cf_fetch.py'),
  encoding = 'utf8',
} = {}) {
  if (!fs.existsSync(scriptPath)) throw new Error('cf_fetch.py not found');
  if (cookieHeader && body != null) throw new Error('cookie and body cannot both use stdin');
  const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
  const args = [scriptPath, url];
  if (method && method !== 'GET') args.push('--method', method);
  if (cookieHeader) args.push('--cookie-stdin');
  if (body != null) args.push('--body-stdin');
  if (contentType) args.push('--content-type', contentType);
  if (requireOk) args.push('--require-ok');
  if (locationOnly) args.push('--location-only');
  if (maxBytes > 0) args.push('--max-bytes', String(maxBytes));
  if (bodyOut) args.push('--body-out', bodyOut);
  if (metaOut) args.push('--meta-out', metaOut);
  if (Number.isFinite(requestTimeoutSec) && requestTimeoutSec > 0) {
    args.push('--timeout', String(requestTimeoutSec));
  }
  const input = cookieHeader || (body != null ? body : undefined);
  const result = spawnSync(pythonCmd, args, {
    encoding: encoding === null ? null : encoding,
    timeout: timeoutMs,
    maxBuffer,
    input,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString('utf8')
      : String(result.stderr || '');
    const message = stderr.trim() || `cf_fetch exited with code ${result.status}`;
    const error = new Error(message);
    error.status = result.status;
    throw error;
  }
  return result.stdout;
}

export function runCfFetchText(options = {}) {
  return runCfFetch({ ...options, encoding: 'utf8' });
}
