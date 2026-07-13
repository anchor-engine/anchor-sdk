const { execFileSync } = require('node:child_process');
const { mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'anchor-sdk-pack-'));
const consumer = path.join(tempRoot, 'consumer');
const npmCli = process.env.npm_execpath;

function runNpm(args, options) {
  if (npmCli) {
    return execFileSync(process.execPath, [npmCli, ...args], options);
  }
  return execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    ...options,
    shell: process.platform === 'win32',
  });
}

try {
  runNpm(['pack', '--pack-destination', tempRoot], { cwd: root, stdio: 'inherit' });
  const archive = readdirSync(tempRoot).find((name) => name.endsWith('.tgz'));
  if (!archive) throw new Error('npm pack did not produce an archive.');

  require('node:fs').mkdirSync(consumer);
  writeFileSync(path.join(consumer, 'package.json'), '{"private":true}');
  runNpm(['install', '--ignore-scripts', path.join(tempRoot, archive)], { cwd: consumer, stdio: 'inherit' });
  execFileSync(process.execPath, ['-e', "const sdk=require('@anchor-engine/sdk'); if (typeof sdk.AnchorGuard !== 'function' || typeof sdk.OpenRouterFreeEvaluator !== 'function') process.exit(1);"], { cwd: consumer, stdio: 'inherit' });
  execFileSync(process.execPath, ['--input-type=module', '-e', "const sdk=await import('@anchor-engine/sdk'); if (typeof sdk.AnchorGuard !== 'function' || typeof sdk.OpenRouterFreeEvaluator !== 'function') process.exit(1);"], { cwd: consumer, stdio: 'inherit' });
  console.log('Packed SDK installed and imported successfully.');
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
