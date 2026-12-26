// Joins the parts of a game file on a draft release, checks it, publishes the one file, then removes the parts.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, RELEASE_ID: id, FILENAME: filename, SHA256: sha256, SIZE: size, PARTS: count } = process.env;
if (!/^\d+$/.test(id) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(filename) || !/^[0-9a-f]{64}$/.test(sha256) || !/^\d+$/.test(size) || !/^\d{1,3}$/.test(count)) throw new Error('Bad inputs');

const headers = { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'user-agent': 'assemble' };
const call = async (method, path, body) => {
  const r = await fetch(`${api}/repos/${repo}${path}`, { method, headers, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status == 204 ? null : r.json();
};
// The token goes to curl on its standard input, not on the command line
const curl = (...args) => execFileSync('curl', ['-fsS', '-L', '--retry', '4', '-H', '@-', ...args], { input: 'authorization: Bearer ' + token, stdio: ['pipe', 'pipe', 'inherit'] });

const dir = mkdtempSync(join(tmpdir(), 'game-')), file = join(dir, 'file');
const release = await call('GET', '/releases/' + id);
if (!release.draft) throw new Error('This release is already published');
try {
  const assets = await call('GET', `/releases/${id}/assets?per_page=100`), parts = assets.filter(a => /^part-\d{4}$/.test(a.name)).sort((a, b) => a.name < b.name ? -1 : 1);
  if (parts.length != +count) throw new Error(`Expected ${count} parts, found ${parts.length}`);
  for (const p of parts) {
    curl('-H', 'accept: application/octet-stream', '-o', join(dir, 'part'), `${api}/repos/${repo}/releases/assets/${p.id}`);
    execFileSync('sh', ['-c', 'cat "$1" >> "$2" && rm "$1"', 'sh', join(dir, 'part'), file]);
  }
  const h = createHash('sha256');
  for await (const c of createReadStream(file)) h.update(c);
  const got = h.digest('hex');
  if (statSync(file).size != +size || got != sha256) throw new Error(`Checksum differs: ${got}`);

  // The public release is made here, by the workflow itself, and the draft with the parts goes away.
  // GitHub allows a tag on one release only, drafts included, so the new one gets the real tag once the file is on it.
  const joining = 'joining-' + id;
  for (const r of await call('GET', '/releases?per_page=100')) if (r.id != id && [release.tag_name, joining].includes(r.tag_name)) await call('DELETE', '/releases/' + r.id);
  const fresh = await call('POST', '/releases', { tag_name: joining, target_commitish: release.target_commitish, name: release.name.replace(/^FAILED: /, ''), body: release.body, draft: true });
  curl('-X', 'POST', '-H', 'content-type: application/octet-stream', '-T', file, `${fresh.upload_url.replace(/\{.*$/, '')}?name=${filename}`);
  await call('PATCH', '/releases/' + id, { tag_name: 'parts-' + id });
  await call('PATCH', '/releases/' + fresh.id, { tag_name: release.tag_name, draft: false });
  await call('DELETE', '/releases/' + id);
  console.log(`Published ${filename}, ${size} bytes, ${sha256}`);
} catch (e) {
  await call('PATCH', '/releases/' + id, { name: 'FAILED: ' + release.name.replace(/^FAILED: /, ''), tag_name: release.tag_name });
  throw e;
} finally { rmSync(dir, { recursive: true, force: true }); }
