// DEV ONLY (e2e harness). Downloads the pinned PostgREST release into scripts/e2e/.bin/ (git-ignored)
// and checks its SHA-256 before use. Never shipped, never used against a real project.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '.bin');
export const POSTGREST_VERSION = 'v12.2.3';
const ASSET = `postgrest-${POSTGREST_VERSION}-linux-static-x64.tar.xz`;
const URL_ = `https://github.com/PostgREST/postgrest/releases/download/${POSTGREST_VERSION}/${ASSET}`;
// sha256 of the release asset above (pinned; a different download is refused)
const SHA256 = '9f71269e61ac3a940281e93ff415760f5957e430e475ba4c3889f3ede7d5527c';

export async function ensurePostgrest() {
  const bin = join(BIN_DIR, 'postgrest');
  if (existsSync(bin)) return bin;
  mkdirSync(BIN_DIR, { recursive: true });
  const archive = join(BIN_DIR, ASSET);
  if (!existsSync(archive)) {
    const res = await fetch(URL_, { redirect: 'follow' });
    if (!res.ok) throw new Error(`PostgREST download failed: ${res.status}`);
    writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  }
  const sum = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (sum !== SHA256) throw new Error(`PostgREST checksum mismatch (${sum}); refusing to run it`);
  execFileSync('tar', ['-xJf', archive, '-C', BIN_DIR]);
  return bin;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  ensurePostgrest().then((b) => console.log(b)).catch((e) => { console.error(e.message); process.exit(1); });
}
