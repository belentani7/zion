// BELENTANI SHIELD — release gate, not DRM.
import { readdir, lstat, readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, resolve, basename, relative, extname } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const privateName = /^(?:\.env(?:\..*)?|\.git|\.npmrc|\.netrc|id_rsa|id_ed25519|package-lock\.json|pnpm-lock\.yaml|bun\.lockb?|yarn\.lock|tsconfig(?:\..+)?\.json)$/i;
const privateExt = /\.(?:map|pem|p12|pfx|key|keystore|bak|sql|tsx|mts|cts)$/i;
const textExt = /\.(?:html?|[cm]?js|css|json|svg|txt|xml|glsl|vert|frag)$/i;
const signatures = [
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{70,})\b/],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['inline source map', /(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL\s*=\s*data:/i],
];
async function audit(roots) {
  const issues = [];
  let count = 0, bytes = 0, inlineScripts = 0;
  async function visit(file) {
    const name = basename(file), label = relative(process.cwd(), file);
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) { issues.push([label, 'symbolic link in public output']); return; }
    if (privateName.test(name) || privateExt.test(name)) { issues.push([label, 'private/source artifact']); return; }
    if (stat.isDirectory()) {
      for (const entry of (await readdir(file)).sort()) await visit(join(file, entry));
      return;
    }
    if (!stat.isFile()) { issues.push([label, 'unexpected file type']); return; }
    count++; bytes += stat.size;
    if (!textExt.test(name) && extname(name)) return;
    const raw = await readFile(file);
    // Extensionless exported HTML/JS is also a public artifact. Skip binary media.
    if (!textExt.test(name) && raw.subarray(0, 8192).includes(0)) return;
    const value = raw.toString('utf8');
    for (const [kind, pattern] of signatures) if (pattern.test(value)) issues.push([label, kind]);
    if (/\.html?$/i.test(name) || !extname(name) && /<html\b|<!doctype\s+html/i.test(value)) inlineScripts += (value.match(/<script\b(?![^>]*\bsrc\s*=)[^>]*>/gi) || []).length;
  }
  for (const input of roots) {
    const optional = input.startsWith('?'), root = resolve(optional ? input.slice(1) : input);
    try { await lstat(root); } catch (error) {
      if (optional && error.code === 'ENOENT') continue;
      issues.push([relative(process.cwd(), root), 'missing or unreadable output']); continue;
    }
    await visit(root);
  }
  if (!count) issues.push(['output', 'no publishable files found']);
  return { count, bytes, inlineScripts, issues };
}
async function selfTest() {
  const dir = await mkdtemp(join(tmpdir(), 'belentani-shield-'));
  try {
    await mkdir(join(dir, 'assets'));
    await writeFile(join(dir, 'index.html'), '<html><script>window.scene=1;</script></html>');
    await writeFile(join(dir, 'assets', 'scene.js'), 'export const scene = 1;');
    let result = await audit([dir]);
    assert.equal(result.issues.length, 0);
    assert.equal(result.inlineScripts, 1);
    await writeFile(join(dir, 'assets', 'scene.js.map'), '{}');
    await writeFile(join(dir, '.env.local'), 'TEST=fixture');
    await writeFile(join(dir, 'assets', 'leak.js'), '//# sourceMappingURL=data:application/json;base64,e30=');
    result = await audit([dir]);
    assert.equal(result.issues.length, 3);
    await writeFile(join(dir, 'assets', 'extensionless-export'), '<html><script>window.scene=1;</script></html>');
    result = await audit([dir]);
    assert.equal(result.inlineScripts, 2);
    await writeFile(join(dir, 'assets', 'extensionless-export'), '//# sourceMappingURL=data:application/json;base64,e30=');
    assert.equal((await audit([dir])).issues.length, 4);
    await rm(join(dir, 'assets', 'extensionless-export'));
    await rm(join(dir, '.env.local'));
    await rm(join(dir, 'assets', 'scene.js.map'));
    await rm(join(dir, 'assets', 'leak.js'));
    assert.equal((await audit([dir, '?' + join(dir, 'missing')])).issues.length, 0);
    assert.equal((await audit([join(dir, 'missing')])).issues.length, 2);
    console.log('BELENTANI SHIELD: self-test passed');
  } finally { await rm(dir, { recursive: true, force: true }); }
}
try {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) await selfTest();
  const roots = args.filter(a => a !== '--self-test');
  if (roots.length) {
    const report = await audit(roots);
    console.log(JSON.stringify({ files: report.count, bytes: report.bytes, inlineScripts: report.inlineScripts, findings: report.issues.length }));
    for (const [file, kind] of report.issues) console.error('SHIELD:', file, '-', kind);
    if (report.issues.length) process.exitCode = 1;
    else console.log('BELENTANI SHIELD: public artifact audit passed (not copy prevention)');
  } else if (!args.includes('--self-test')) {
    console.error('Usage: node scripts/shield-audit.mjs [--self-test] <output> [?optional-output]');
    process.exitCode = 2;
  }
} catch (error) {
  console.error('BELENTANI SHIELD: audit failed:', error.message);
  process.exitCode = 1;
}
