import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  applyPlan,
  defaultModelsRoot,
  normalizeModelTag,
  planPrune,
  resolveModelsRoot,
} from '../ollama-safe-prune.mjs';

const CLI_PATH = fileURLToPath(new URL('../ollama-safe-prune.mjs', import.meta.url));
const PACKAGE_ROOT = path.resolve(path.dirname(CLI_PATH));

function tempRoot(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'osp-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeBlob(root, label, size = 1024) {
  const hex = createHash('sha256').update(label).digest('hex');
  const bytes = Buffer.alloc(size, label.length % 251);
  const name = `sha256-${hex}`;
  const blobsDir = path.join(root, 'blobs');
  mkdirSync(blobsDir, { recursive: true });
  writeFileSync(path.join(blobsDir, name), bytes);
  return { hex, digest: `sha256:${hex}`, name, size, path: path.join(blobsDir, name) };
}

function writeManifest(root, relParts, configBlob, layerBlobs, extraDigests = []) {
  const manifestPath = path.join(root, 'manifests', ...relParts);
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  const layers = layerBlobs.map((b) => ({ digest: b.digest, size: b.size }));
  for (const d of extraDigests) layers.push({ digest: d, size: 1 });
  const body = {
    schemaVersion: 2,
    mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
    config: configBlob
      ? { digest: configBlob.digest, size: configBlob.size }
      : { digest: `sha256:${'0'.repeat(64)}`, size: 0 },
    layers,
  };
  writeFileSync(manifestPath, JSON.stringify(body, null, 2));
  return manifestPath;
}

function makeRepo(t, label) {
  const base = tempRoot(t);
  const root = path.join(base, label || 'models');
  mkdirSync(path.join(root, 'blobs'), { recursive: true });
  mkdirSync(path.join(root, 'manifests'), { recursive: true });
  return { base, root };
}

function snapshotTree(dir) {
  const files = {};
  const dirs = [];
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(current, entry.name);
      const rel = path.relative(dir, p).split(path.sep).join('/');
      if (entry.isDirectory()) {
        dirs.push(rel);
        walk(p);
      } else if (entry.isFile()) {
        files[rel] = sha256Hex(readFileSync(p));
      }
    }
  }
  walk(dir);
  return { files, dirs: dirs.sort() };
}

function runCli(args, env = {}) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 32 * 1024 * 1024,
  });
  return res;
}

test('tag normalization and root resolution precedence', () => {
  assert.equal(normalizeModelTag('qwen3').normalized, 'qwen3:latest');
  assert.equal(normalizeModelTag('qwen3:8b').normalized, 'qwen3:8b');
  assert.equal(normalizeModelTag('hf.co/user/repo:tag').normalized, 'hf.co/user/repo:tag');
  assert.equal(normalizeModelTag('hf.co/user/repo:tag').canonicalNoTag, 'hf.co/user/repo');
  assert.equal(normalizeModelTag('myns/model:2').canonicalNoTag, 'registry.ollama.ai/myns/model');
  assert.equal(normalizeModelTag('../evil').ok, false);
  assert.equal(normalizeModelTag('a\\b').ok, false);

  const customEnv = { OLLAMA_MODELS: path.join(os.tmpdir(), 'from-env-models') };
  const cliRoot = path.join(os.tmpdir(), 'from-cli-models');
  assert.equal(resolveModelsRoot(cliRoot, customEnv), path.resolve(cliRoot));
  assert.equal(resolveModelsRoot(undefined, customEnv), path.resolve(customEnv.OLLAMA_MODELS));
  assert.equal(defaultModelsRoot({}), path.join(os.homedir(), '.ollama', 'models'));
});

test('dry-run (CLI and API) has zero side effects and --json stdout parses cleanly', (t) => {
  const { root } = makeRepo(t, 'dryrun');
  const c1 = makeBlob(root, 'cfg-1', 120);
  const l1 = makeBlob(root, 'layer-1', 4096);
  const orphan = makeBlob(root, 'orphan-1', 333);
  writeManifest(root, ['registry.ollama.ai', 'library', 'model-a', 'latest'], c1, [l1]);
  writeFileSync(path.join(root, 'blobs', `${orphan.name}-partial`), Buffer.alloc(50, 7));
  writeFileSync(path.join(root, 'blobs', 'download.tmp'), Buffer.from('temporary'));

  const before = snapshotTree(root);
  const res = runCli(['--root', root, '--drop', 'model-a', '--prune-orphans', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.applied, false);
  assert.equal(report.ok, true);
  assert.equal(report.blobs.plannedBytes, orphan.size + c1.size + l1.size);
  assert.equal(report.blobs.orphanCount, 1);
  assert.equal(report.blobs.skippedFiles.length, 2);
  assert.deepEqual(snapshotTree(root), before);

  const apiPlan = planPrune(root, { drop: ['model-a'], pruneOrphans: true });
  const resAll = runCli(['--root', root, '--drop', 'model-a', '--prune-orphans', '--json']);
  assert.equal(resAll.status, 0);
  assert.deepEqual(JSON.parse(resAll.stdout), apiPlan);
  assert.deepEqual(snapshotTree(root), before);

  const bareApply = runCli(['--root', root, '--apply']);
  assert.equal(bareApply.status, 2);
  assert.deepEqual(snapshotTree(root), before);

  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--apply/);
  assert.equal(existsSync(path.join(PACKAGE_ROOT, 'node_modules')), false);
});

test('shared layer and shared config survive dropping model A (API and CLI apply)', async (t) => {
  await t.test('programmatic applyPlan with confirmation guards', () => {
    const { root } = makeRepo(t, 'shared-api');
    const sharedCfg = makeBlob(root, 'shared-cfg', 256);
    const sharedLayer = makeBlob(root, 'shared-layer', 8000);
    const onlyA = makeBlob(root, 'only-a', 1500);
    const onlyB = makeBlob(root, 'only-b', 1700);

    const mA = writeManifest(root, ['registry.ollama.ai', 'library', 'model-a', 'latest'], sharedCfg, [sharedLayer, onlyA]);
    const mB = writeManifest(root, ['registry.ollama.ai', 'library', 'model-b', 'latest'], sharedCfg, [sharedLayer, onlyB]);

    const plan = planPrune(root, { drop: ['model-a'] });
    assert.equal(plan.matched.length, 1);
    assert.equal(plan.matched[0].model, 'model-a:latest');
    assert.deepEqual(plan.blobs.toDelete, [onlyA.name].sort());
    assert.throws(() => applyPlan(plan), /confirm/);
    assert.throws(() => applyPlan({ ...plan }), /planPrune/);

    const res = applyPlan(plan, { confirm: true });
    assert.equal(res.ok, true);
    assert.equal(res.applied, true);
    assert.equal(res.failed.length, 0);
    assert.equal(res.freedBytes, onlyA.size);
    assert.equal(existsSync(mA), false);
    assert.equal(existsSync(path.dirname(mA)), false);
    assert.equal(existsSync(path.join(root, 'manifests')), true);
    assert.equal(existsSync(mB), true);
    assert.equal(existsSync(onlyB.path), true);
    assert.equal(existsSync(sharedLayer.path), true);
    assert.equal(existsSync(sharedCfg.path), true);
    assert.equal(existsSync(onlyA.path), false);
  });

  await t.test('CLI --drop with --apply deletes only exclusive blobs', () => {
    const { root } = makeRepo(t, 'shared-cli');
    const sharedCfg = makeBlob(root, 'shared-cfg-2', 256);
    const sharedLayer = makeBlob(root, 'shared-layer-2', 8000);
    const onlyA = makeBlob(root, 'only-a-2', 1500);
    const onlyB = makeBlob(root, 'only-b-2', 1700);
    writeManifest(root, ['registry.ollama.ai', 'library', 'model-a', 'v1'], sharedCfg, [sharedLayer, onlyA]);
    const mB = writeManifest(root, ['registry.ollama.ai', 'library', 'model-b', 'v1'], sharedCfg, [sharedLayer, onlyB]);

    const res = runCli(['--root', root, '--drop', 'model-a:v1', '--apply', '--json']);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.applied, true);
    assert.equal(report.ok, true);
    assert.equal(report.freedBytes, onlyA.size);
    assert.deepEqual(report.deletedBlobs, [onlyA.name]);
    assert.equal(existsSync(mB), true);
    assert.equal(existsSync(onlyB.path), true);
    assert.equal(existsSync(sharedLayer.path), true);
    assert.equal(existsSync(sharedCfg.path), true);
    assert.equal(existsSync(onlyA.path), false);
  });
});

test('cross-registry manifests protect shared blobs from --prune-orphans', (t) => {
  const { root } = makeRepo(t, 'multireg');
  const cfg = makeBlob(root, 'reg-cfg', 200);
  const rBlob = makeBlob(root, 'reg-r', 6000);
  const lBlob = makeBlob(root, 'default-reg', 700);
  const orphan = makeBlob(root, 'real-orphan', 900);
  const otherManifest = writeManifest(root, ['other-registry.example', 'ns', 'model', 'tag'], cfg, [rBlob]);
  writeManifest(root, ['registry.ollama.ai', 'library', 'local', 'latest'], cfg, [lBlob]);

  const res = runCli(['--root', root, '--prune-orphans', '--apply', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.deepEqual(report.deletedBlobs, [orphan.name]);
  assert.equal(existsSync(orphan.path), false);
  assert.equal(existsSync(rBlob.path), true);
  assert.equal(existsSync(lBlob.path), true);
  assert.equal(existsSync(otherManifest), true);

  const dropOther = runCli(['--root', root, '--drop', 'other-registry.example/ns/model:tag', '--apply', '--json']);
  assert.equal(dropOther.status, 0, dropOther.stderr);
  assert.equal(existsSync(otherManifest), false);
  assert.equal(existsSync(rBlob.path), false);
  assert.equal(existsSync(lBlob.path), true);
});

test('partial download files and non-digest files are never deleted', (t) => {
  const { root } = makeRepo(t, 'partials');
  const cfg = makeBlob(root, 'p-cfg', 100);
  const used = makeBlob(root, 'p-used', 500);
  const orphan = makeBlob(root, 'p-orphan', 321);
  writeManifest(root, ['registry.ollama.ai', 'library', 'keepme', 'latest'], cfg, [used]);

  const blobsDir = path.join(root, 'blobs');
  const protectedNames = [
    `${orphan.name}-partial`,
    `${used.name}-partial-1`,
    `${used.name}-partial-2`,
    'sha256-ABCDEF0123456789.tmp',
    'notes.txt',
    'sha256-nothex',
  ];
  for (const name of protectedNames) writeFileSync(path.join(blobsDir, name), Buffer.from('keep me'));

  const res = runCli(['--root', root, '--prune-orphans', '--apply', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(existsSync(orphan.path), false);
  assert.equal(existsSync(used.path), true);
  assert.equal(existsSync(cfg.path), true);
  for (const name of protectedNames) assert.equal(existsSync(path.join(blobsDir, name)), true, name);
  assert.deepEqual([...report.blobs.skippedFiles].sort(), [...protectedNames].sort());
});

test('malicious or malformed digests never escape blobs/ and emit warnings', (t) => {
  const { base, root } = makeRepo(t, 'traversal-root');
  const sentinel = path.join(base, 'outside_sentinel');
  writeFileSync(sentinel, 'sentinel-bytes');
  const cfg = makeBlob(root, 't-cfg', 100);
  const own = makeBlob(root, 't-own', 200);
  const weird = `${'a'.repeat(63)}g`;
  writeManifest(
    root,
    ['registry.ollama.ai', 'library', 'evil-model', 'latest'],
    cfg,
    [own],
    ['sha256:../../evil', '../../outside_sentinel', `sha256:${weird}`, 12345],
  );

  const res = runCli(['--root', root, '--drop', 'evil-model', '--prune-orphans', '--apply', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.applied, true);
  assert.equal(readFileSync(sentinel, 'utf8'), 'sentinel-bytes');
  assert.equal(existsSync(path.join(base, 'evil')), false);
  assert.equal(existsSync(own.path), false);
  assert.match(res.stderr, /Invalid or unsupported digest/);
  assert.ok(report.warnings.some((w) => w.includes('Invalid or unsupported digest')));
  assert.ok(!report.plannedBlobs || !report.plannedBlobs.some((p) => p.includes('..')));
});

test('unknown or ambiguous --drop models delete nothing and report notFound', (t) => {
  const { root } = makeRepo(t, 'notfound');
  const cfg = makeBlob(root, 'nf-cfg', 100);
  const used = makeBlob(root, 'nf-used', 500);
  const orphan = makeBlob(root, 'nf-orphan', 700);
  writeManifest(root, ['registry.ollama.ai', 'library', 'model-a', 'latest'], cfg, [used]);
  writeManifest(root, ['one-registry.example', 'ns', 'dup', 'latest'], cfg, [used]);
  writeManifest(root, ['two-registry.example', 'ns', 'dup', 'latest'], cfg, [used]);

  const before = snapshotTree(root);
  const res = runCli(['--root', root, '--drop', 'nonexistent:tag', '--apply', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.applied, true);
  assert.deepEqual(report.notFound, ['nonexistent:tag']);
  assert.equal(report.deletedBlobs.length, 0);
  assert.equal(report.deletedManifests.length, 0);
  assert.match(res.stderr, /Not found: nonexistent:tag/);
  assert.deepEqual(snapshotTree(root), before);

  const ambig = runCli(['--root', root, '--drop', 'ns/dup:latest', '--apply', '--json']);
  assert.equal(ambig.status, 0, ambig.stderr);
  const ambigReport = JSON.parse(ambig.stdout);
  assert.equal(ambigReport.ambiguous.length, 1);
  assert.deepEqual(snapshotTree(root), before);

  const withOrphans = runCli(['--root', root, '--drop', 'nonexistent:tag', '--prune-orphans', '--apply', '--json']);
  assert.equal(withOrphans.status, 0, withOrphans.stderr);
  assert.deepEqual(JSON.parse(withOrphans.stdout).deletedBlobs, [orphan.name]);
  assert.equal(existsSync(used.path), true);
  assert.equal(existsSync(orphan.path), false);
});

test('deletion failures and unreadable remaining manifests are reported safely', async (t) => {
  await t.test('unreadable remaining manifest blocks all blob deletion with exit code 1', () => {
    const { root } = makeRepo(t, 'corrupt-manifest');
    const cfg = makeBlob(root, 'cm-cfg', 100);
    const onlyA = makeBlob(root, 'cm-a', 800);
    const bBlob = makeBlob(root, 'cm-b', 600);
    writeManifest(root, ['registry.ollama.ai', 'library', 'model-a', 'latest'], cfg, [onlyA]);
    writeManifest(root, ['registry.ollama.ai', 'library', 'model-b', 'latest'], cfg, [bBlob]);
    const badPath = path.join(root, 'manifests', 'registry.ollama.ai', 'library', 'broken', 'latest');
    mkdirSync(path.dirname(badPath), { recursive: true });
    writeFileSync(badPath, '{ not valid json');

    const res = runCli(['--root', root, '--drop', 'model-a', '--prune-orphans', '--apply', '--json']);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.applied, true);
    assert.ok(report.failed.some((f) => f.code === 'UNREADABLE_MANIFEST'));
    assert.equal(existsSync(path.join(root, 'manifests', 'registry.ollama.ai', 'library', 'model-a', 'latest')), false);
    assert.equal(existsSync(onlyA.path), true);
    assert.equal(existsSync(bBlob.path), true);
  });

  await t.test('planPrune rejects missing repository directories cleanly in JSON mode', () => {
    const base = tempRoot(t);
    const missing = path.join(base, 'does-not-exist');
    const res = runCli(['--root', missing, '--prune-orphans', '--json']);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.match(report.error, /does not exist/);
  });
});

test('--drop accepts comma-separated values and repeated flags without side effects in dry-run', (t) => {
  const { root } = makeRepo(t, 'multi-drop');
  const cfg = makeBlob(root, 'md-cfg', 64);
  for (const name of ['model-a', 'model-b', 'model-c']) {
    const l = makeBlob(root, `layer-${name}`, 128);
    writeManifest(root, ['registry.ollama.ai', 'library', name, 'latest'], cfg, [l]);
  }
  const before = snapshotTree(root);
  const res = runCli(['--root', root, '--drop', 'model-a,model-b', '--drop=model-c', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.deepEqual(report.options.drop, ['model-a:latest', 'model-b:latest', 'model-c:latest']);
  assert.equal(report.matched.length, 3);
  assert.equal(report.blobs.toDeleteCount, 4);
  assert.deepEqual(snapshotTree(root), before);
});

test('OLLAMA_MODELS environment variable works when --root is omitted and --root overrides it', (t) => {
  const a = makeRepo(t, 'env-a');
  const b = makeRepo(t, 'env-b');
  const ca = makeBlob(a.root, 'env-ca', 10);
  writeManifest(a.root, ['registry.ollama.ai', 'library', 'model-a', 'latest'], ca, []);

  const envOnly = runCli(['--prune-orphans', '--json'], { OLLAMA_MODELS: a.root });
  assert.equal(envOnly.status, 0, envOnly.stderr);
  assert.equal(JSON.parse(envOnly.stdout).root, path.resolve(a.root));

  const cliWins = runCli(['--root', b.root, '--prune-orphans', '--json'], { OLLAMA_MODELS: a.root });
  assert.equal(cliWins.status, 0, cliWins.stderr);
  assert.equal(JSON.parse(cliWins.stdout).root, path.resolve(b.root));
  assert.equal(statSync(b.root).isDirectory(), true);
});
