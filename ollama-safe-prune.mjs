#!/usr/bin/env node
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const BLOB_FILE_RE = /^sha256-[a-f0-9]{64}$/;
const DEFAULT_REGISTRY = 'registry.ollama.ai';
const DEFAULT_NAMESPACE = 'library';
const PLANS = new WeakSet();

export function defaultModelsRoot(env = process.env) {
  const fromEnv = env && typeof env.OLLAMA_MODELS === 'string' ? env.OLLAMA_MODELS.trim() : '';
  return fromEnv || path.join(os.homedir(), '.ollama', 'models');
}

export function resolveModelsRoot(cliRoot, env = process.env) {
  if (typeof cliRoot === 'string' && cliRoot.trim()) return path.resolve(cliRoot);
  return path.resolve(defaultModelsRoot(env));
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertInside(parent, child, label) {
  if (!isInside(parent, child)) {
    throw new Error(`Refusing to access path outside ${label}`);
  }
}

function formatValue(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function listManifestFiles(manifestsDir) {
  const files = [];
  const warnings = [];
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
      else warnings.push(`Skipped non-regular entry under manifests/: ${path.relative(manifestsDir, full)}`);
    }
  }
  walk(manifestsDir);
  return { files, warnings };
}

function digestsFromManifest(data, relPosix, warnings) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('manifest root is not a JSON object');
  }
  if (data.layers !== undefined && !Array.isArray(data.layers)) {
    throw new Error('manifest layers field is not an array');
  }
  const rawDigests = [];
  if (data.config && typeof data.config === 'object' && 'digest' in data.config) rawDigests.push(data.config.digest);
  for (const layer of data.layers || []) rawDigests.push(layer && typeof layer === 'object' ? layer.digest : undefined);
  const digests = new Set();
  for (const digest of rawDigests) {
    if (typeof digest === 'string' && DIGEST_RE.test(digest)) {
      digests.add(digest);
    } else {
      warnings.push(`Invalid or unsupported digest in ${relPosix}: ${formatValue(digest)} (ignored, never used as a path)`);
    }
  }
  return digests;
}

function scanManifests(root) {
  const manifestsDir = path.resolve(root, 'manifests');
  const { files, warnings } = listManifestFiles(manifestsDir);
  const manifests = [];
  const referenced = new Set();
  const unreadable = [];
  for (const file of files) {
    const abs = path.resolve(file);
    assertInside(manifestsDir, abs, 'manifests directory');
    const relPosix = path.relative(manifestsDir, abs).split(path.sep).join('/');
    try {
      const parsed = JSON.parse(readFileSync(abs, 'utf8'));
      const digests = digestsFromManifest(parsed, relPosix, warnings);
      manifests.push({ abs, relPosix, digests });
      for (const d of digests) referenced.add(d);
    } catch (err) {
      unreadable.push(relPosix);
      warnings.push(`Could not parse manifest ${relPosix}: ${err.message}; its blobs cannot be treated as unreferenced safely`);
    }
  }
  return { manifestsDir, manifests, referenced, unreadable, warnings };
}

function listBlobFiles(blobsDir) {
  const valid = new Map();
  const skipped = [];
  for (const entry of readdirSync(blobsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isFile() && BLOB_FILE_RE.test(entry.name)) {
      const filePath = path.join(blobsDir, entry.name);
      let size = 0;
      try { size = statSync(filePath).size; } catch { size = 0; }
      valid.set(`sha256:${entry.name.slice('sha256-'.length)}`, { name: entry.name, size });
    } else {
      skipped.push(entry.name);
    }
  }
  return { valid, skipped };
}

export function normalizeModelTag(input) {
  const raw = String(input ?? '').trim();
  const fail = (reason) => ({ ok: false, input: raw, error: reason });
  if (!raw) return fail('empty model name');
  if (raw.includes('\\') || raw.startsWith('/')) return fail('backslashes and absolute paths are not model names');
  const lastSlash = raw.lastIndexOf('/');
  const lastColon = raw.lastIndexOf(':');
  let name;
  let tag;
  if (lastColon > lastSlash) {
    name = raw.slice(0, lastColon);
    tag = raw.slice(lastColon + 1);
  } else {
    name = raw;
    tag = 'latest';
  }
  if (!name || !tag || tag.includes(':')) return fail('invalid name or tag');
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return fail('invalid path segment in model name');
  const first = parts[0];
  const hasRegistryHost = first.includes('.') || first.includes(':') || first === 'localhost';
  let canonicalNoTag;
  if (hasRegistryHost) canonicalNoTag = name;
  else if (parts.length === 1) canonicalNoTag = `${DEFAULT_REGISTRY}/${DEFAULT_NAMESPACE}/${name}`;
  else canonicalNoTag = `${DEFAULT_REGISTRY}/${name}`;
  return {
    ok: true,
    input: raw,
    normalized: `${name}:${tag}`,
    rawName: name,
    tag,
    canonicalNoTag,
  };
}

function normalizeDropList(drop) {
  const values = [];
  const push = (v) => {
    if (typeof v !== 'string') {
      values.push(String(v));
      return;
    }
    for (const piece of v.split(',')) {
      if (piece.trim()) values.push(piece.trim());
    }
  };
  if (Array.isArray(drop)) for (const item of drop) push(item);
  else if (drop !== undefined && drop !== null) push(drop);
  return values;
}

function findMatchingManifests(parsed, manifests) {
  const partsOf = (m) => {
    const segs = m.relPosix.split('/');
    return { tag: segs[segs.length - 1], noTag: segs.slice(0, -1).join('/') };
  };
  const exact = manifests.filter((m) => {
    const { tag, noTag } = partsOf(m);
    return tag === parsed.tag && noTag === parsed.canonicalNoTag;
  });
  if (exact.length) return exact;
  return manifests.filter((m) => {
    const { tag, noTag } = partsOf(m);
    return tag === parsed.tag && (noTag === parsed.rawName || noTag.endsWith(`/${parsed.rawName}`));
  });
}

export function planPrune(root, options = {}) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('A non-empty models root directory is required');
  const resolvedRoot = path.resolve(root);
  const manifestsDir = path.resolve(resolvedRoot, 'manifests');
  const blobsDir = path.resolve(resolvedRoot, 'blobs');
  if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Models root directory does not exist: ${resolvedRoot}`);
  }
  if (!existsSync(manifestsDir) || !statSync(manifestsDir).isDirectory()) {
    throw new Error(`Manifests directory does not exist: ${manifestsDir}`);
  }
  if (!existsSync(blobsDir) || !statSync(blobsDir).isDirectory()) {
    throw new Error(`Blobs directory does not exist: ${blobsDir}`);
  }

  const pruneOrphans = Boolean(options.pruneOrphans);
  const requestedDrop = normalizeDropList(options.drop);
  const scan = scanManifests(resolvedRoot);
  const { valid: blobMap, skipped: skippedFiles } = listBlobFiles(blobsDir);
  const warnings = [...scan.warnings];
  const notFound = [];
  const ambiguous = [];
  const invalidDrop = [];
  const matchedByPath = new Map();

  for (const item of requestedDrop) {
    const parsed = normalizeModelTag(item);
    if (!parsed.ok) {
      notFound.push(parsed.input);
      invalidDrop.push(parsed.input);
      warnings.push(`Invalid --drop model reference ignored: ${parsed.input || '(empty)'} (${parsed.error})`);
      continue;
    }
    const matches = findMatchingManifests(parsed, scan.manifests);
    if (matches.length === 0) {
      notFound.push(parsed.normalized);
      warnings.push(`Requested model not found on disk, nothing matched: ${parsed.normalized}`);
    } else if (matches.length > 1) {
      ambiguous.push({ model: parsed.normalized, manifests: matches.map((m) => m.relPosix) });
      warnings.push(`Ambiguous model reference skipped (matches ${matches.length} manifests): ${parsed.normalized}`);
    } else {
      const m = matches[0];
      matchedByPath.set(m.abs, { input: parsed.input, normalized: parsed.normalized, manifest: m });
    }
  }

  const matchedManifests = [...matchedByPath.values()].sort((a, b) => a.manifest.relPosix.localeCompare(b.manifest.relPosix));
  const droppedAbs = new Set(matchedManifests.map((x) => x.manifest.abs));
  const remainingAfterDropRefs = new Set();
  for (const m of scan.manifests) {
    if (!droppedAbs.has(m.abs)) for (const d of m.digests) remainingAfterDropRefs.add(d);
  }

  const orphans = [];
  let orphanBytes = 0;
  for (const [digest, info] of blobMap) {
    if (!scan.referenced.has(digest)) {
      orphans.push(info.name);
      orphanBytes += info.size;
    }
  }

  const releasedSet = new Set();
  for (const entry of matchedManifests) {
    for (const digest of entry.manifest.digests) {
      if (!remainingAfterDropRefs.has(digest) && blobMap.has(digest)) releasedSet.add(blobMap.get(digest).name);
    }
  }

  const plannedSet = new Set(releasedSet);
  if (pruneOrphans) for (const name of orphans) plannedSet.add(name);
  const plannedBlobs = [...plannedSet].sort();
  const sizeByName = new Map([...blobMap.values()].map((info) => [info.name, info.size]));
  let plannedBytes = 0;
  for (const name of plannedBlobs) plannedBytes += sizeByName.get(name) || 0;

  const plan = {
    ok: true,
    applied: false,
    root: resolvedRoot,
    options: {
      drop: requestedDrop.map((r) => {
        const p = normalizeModelTag(r);
        return p.ok ? p.normalized : r;
      }),
      pruneOrphans,
    },
    manifests: {
      total: scan.manifests.length,
      referencedBlobs: scan.referenced.size,
      unreadable: scan.unreadable,
    },
    matched: matchedManifests.map((x) => ({
      input: x.input,
      model: x.normalized,
      manifest: x.manifest.relPosix,
      digests: [...x.manifest.digests].sort(),
    })),
    notFound: [...new Set(notFound)],
    ambiguous,
    invalidDrop,
    blobs: {
      totalFiles: blobMap.size,
      skippedFiles,
      orphanCount: orphans.length,
      orphanBytes,
      releasedByDropCount: releasedSet.size,
      releasedByDropBlobs: [...releasedSet].sort(),
      toDelete: plannedBlobs,
      toDeleteCount: plannedBlobs.length,
      plannedBytes,
    },
    summary: {
      manifestCount: scan.manifests.length,
      orphanBlobCount: orphans.length,
      orphanBytes,
      plannedBlobCount: plannedBlobs.length,
      plannedBytes,
      skippedBlobFileCount: skippedFiles.length,
      notFoundCount: notFound.length,
    },
    warnings,
  };
  PLANS.add(plan);
  return plan;
}

function blobPathFor(blobsDir, fileName) {
  if (!BLOB_FILE_RE.test(fileName)) throw new Error(`Refusing non-digest blob filename: ${fileName}`);
  const blobsRoot = path.resolve(blobsDir);
  const target = path.resolve(blobsRoot, fileName);
  assertInside(blobsRoot, target, 'blobs directory');
  if (target !== path.join(blobsRoot, fileName)) throw new Error(`Unexpected blob path resolution for ${fileName}`);
  return target;
}

function removeEmptyParents(startDir, stopDir) {
  let current = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  while (current !== stop && isInside(stop, current)) {
    try {
      rmdirSync(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

export function applyPlan(plan, options = {}) {
  if (!PLANS.has(plan)) throw new Error('applyPlan requires a plan object returned by planPrune');
  if (!options || options.confirm !== true) {
    throw new Error('applyPlan requires explicit confirmation: pass { confirm: true } as the second argument');
  }
  if (!plan.options.drop.length && !plan.options.pruneOrphans) {
    throw new Error('Nothing to apply: enable --drop or pruneOrphans');
  }

  const resolvedRoot = path.resolve(plan.root);
  const manifestsDir = path.resolve(resolvedRoot, 'manifests');
  const blobsDir = path.resolve(resolvedRoot, 'blobs');
  const deletedManifests = [];
  const deletedBlobs = [];
  const failed = [];
  const warnings = [...plan.warnings];
  let freedBytes = 0;

  for (const entry of plan.matched) {
    const manifestFile = path.resolve(manifestsDir, ...entry.manifest.split('/'));
    assertInside(manifestsDir, manifestFile, 'manifests directory');
    try {
      unlinkSync(manifestFile);
      deletedManifests.push(entry.manifest);
      removeEmptyParents(path.dirname(manifestFile), manifestsDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        warnings.push(`Manifest disappeared before deletion: ${entry.manifest}`);
      } else {
        failed.push({ kind: 'manifest', path: entry.manifest, code: err.code || 'ERROR', message: err.message });
      }
    }
  }

  const afterScan = scanManifests(resolvedRoot);
  for (const w of afterScan.warnings) if (!warnings.includes(w)) warnings.push(w);

  if (afterScan.unreadable.length > 0) {
    failed.push({
      kind: 'safety',
      path: null,
      code: 'UNREADABLE_MANIFEST',
      message: `Blob deletion skipped because ${afterScan.unreadable.length} remaining manifest(s) could not be parsed`,
    });
  } else {
    const remainingRefs = afterScan.referenced;
    for (const name of plan.blobs.toDelete) {
      let target;
      try {
        target = blobPathFor(blobsDir, name);
      } catch (err) {
        failed.push({ kind: 'blob', path: name, code: 'INVALID_PATH', message: err.message });
        continue;
      }
      const digest = `sha256:${name.slice('sha256-'.length)}`;
      if (remainingRefs.has(digest)) continue;
      let size = 0;
      try {
        const st = lstatSync(target);
        if (!st.isFile()) {
          failed.push({ kind: 'blob', path: name, code: 'NOT_A_FILE', message: 'Blob entry is no longer a regular file' });
          continue;
        }
        size = st.size;
        unlinkSync(target);
        deletedBlobs.push(name);
        freedBytes += size;
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        failed.push({ kind: 'blob', path: name, code: (err && err.code) || 'ERROR', message: (err && err.message) || String(err) });
      }
    }
  }

  const ok = failed.length === 0;
  const result = {
    ok,
    applied: true,
    root: resolvedRoot,
    options: { ...plan.options },
    matched: plan.matched,
    notFound: [...plan.notFound],
    ambiguous: plan.ambiguous,
    plannedBlobs: [...plan.blobs.toDelete],
    blobs: { ...plan.blobs, skippedFiles: [...plan.blobs.skippedFiles] },
    deletedManifests,
    deletedBlobs,
    freedBytes,
    failed,
    summary: {
      deletedManifestCount: deletedManifests.length,
      deletedBlobCount: deletedBlobs.length,
      freedBytes,
      failedCount: failed.length,
      notFoundCount: plan.notFound.length,
    },
    warnings,
  };
  return result;
}

function usageError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

export function parseArgs(argv) {
  const opts = { root: undefined, drop: [], pruneOrphans: false, apply: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const takeValue = (flag, inline) => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw usageError(`${flag} requires a value`);
      return next;
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--prune-orphans') opts.pruneOrphans = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--root' || arg.startsWith('--root=')) opts.root = takeValue('--root', arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined);
    else if (arg === '--drop' || arg.startsWith('--drop=')) opts.drop.push(takeValue('--drop', arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined));
    else throw usageError(`Unknown argument: ${arg}`);
  }
  return opts;
}

export function helpText() {
  return `ollama-safe-prune - Safely preview or remove Ollama model manifests and unreferenced blobs.

Usage:
  ollama-safe-prune [--root <dir>] [--drop <models>] [--prune-orphans] [--apply] [--json]

Options:
  --root <dir>       Ollama models directory. Precedence: --root > OLLAMA_MODELS env >
                     <home>/.ollama/models (never a hardcoded drive path).
  --drop <m1,m2>     Model tag(s) to remove. Repeatable and/or comma-separated.
                     "qwen2.5" means "qwen2.5:latest". Registry-qualified names such as
                     "hf.co/user/repo:tag" are supported. Every subdirectory under
                     manifests/ is scanned, not only registry.ollama.ai/library.
  --prune-orphans    Also include orphan blobs (digest files referenced by NO manifest on disk).
  --apply            Actually delete files. Without this flag, nothing is written or deleted.
                     Requires --drop and/or --prune-orphans.
  --json             Print machine-readable JSON to stdout. Diagnostics and warnings go to stderr.
  -h, --help         Show this help and exit with code 0.

Safety contract:
  - Default mode is read-only dry-run. Use --apply to delete.
  - All manifests anywhere under manifests/ contribute blob references, covering config.digest
    and layers[].digest. Invalid digests (including non sha256:<64 lowercase hex> strings) are
    warned about and never converted to filesystem paths.
  - Only regular files named exactly sha256-<64 lowercase hex> inside blobs/ are candidates.
    Partial downloads (*-partial, *-partial-N) and other non-digest files are skipped and reported.
  - With --drop, only blobs released by the removed manifests are deleted. Pre-existing unrelated
    orphans are deleted only when --prune-orphans is also given.
  - Deletion order: (1) unlink matched manifest files and remove their empty parent folders up to
    (never including) manifests/; (2) re-scan remaining manifests on disk; (3) unlink planned
    blobs that are still unreferenced. Unreadable remaining manifests block all blob deletion.
  - Exit codes: 0 on success or dry-run (also when --drop has notFound entries, which are listed
    in JSON/stderr and never matched loosely); 1 if a deletion fails (EBUSY/EPERM/etc., listed in
    failed with ok:false) or on a fatal error; 2 for command-line usage errors.
  - Windows: before running --apply, quit the Ollama desktop app or run "ollama stop <model>" so
    the daemon does not hold open blob handles (locked files cause EBUSY/EPERM and exit code 1).

Examples:
  # Preview removing qwen2.5:latest and cleaning orphan blobs (no files touched)
  ollama-safe-prune --drop qwen2.5 --prune-orphans

  # Preview a custom registry model as JSON
  ollama-safe-prune --drop hf.co/user/repo:tag --json

  # Apply removal after reviewing a dry run (quit Ollama desktop first)
  ollama-safe-prune --drop model-a:1.0 --prune-orphans --apply

Programmatic use:
  import { planPrune, applyPlan } from './ollama-safe-prune.mjs';
  const plan = planPrune('/path/to/models', { drop: ['qwen2.5'], pruneOrphans: true });
  // const result = applyPlan(plan, { confirm: true });
`;
}

function humanReport(result) {
  const lines = [];
  const tag = result.applied ? 'APPLIED (files deleted)' : 'DRY-RUN (read-only, nothing deleted)';
  lines.push(`Mode: ${tag}`);
  lines.push(`Root: ${result.root}`);
  if (!result.applied) {
    lines.push(`Manifests on disk: ${result.manifests.total} (referencing ${result.manifests.referencedBlobs} unique blobs)`);
    lines.push(`Matched --drop manifests: ${result.matched.length}`);
    for (const m of result.matched) lines.push(`  - ${m.model} -> ${m.manifest}`);
    lines.push(`Orphan blobs on disk: ${result.blobs.orphanCount} (${result.blobs.orphanBytes} bytes)`);
    lines.push(`Blobs planned for deletion: ${result.blobs.toDeleteCount} (${result.blobs.plannedBytes} bytes)`);
    lines.push(`Skipped non-digest/partial entries in blobs/: ${result.blobs.skippedFiles.length}`);
    lines.push(`Planned manifests to remove: ${result.matched.length}`);
  } else {
    lines.push(`Deleted manifests: ${result.deletedManifests.length}`);
    for (const m of result.deletedManifests) lines.push(`  - ${m}`);
    lines.push(`Deleted blobs: ${result.deletedBlobs.length} (${result.freedBytes} bytes freed)`);
    lines.push(`Failed operations: ${result.failed.length}`);
    for (const f of result.failed) lines.push(`  ! [${f.kind}] ${f.path || ''} ${f.code}: ${f.message}`);
  }
  if (result.notFound.length) lines.push(`Not found (ignored): ${result.notFound.join(', ')}`);
  if (result.ambiguous.length) lines.push(`Ambiguous (ignored): ${result.ambiguous.map((a) => a.model).join(', ')}`);
  if (!result.applied && result.warnings.length) lines.push(`Warnings: ${result.warnings.length} (see stderr)`);
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\nRun with --help for usage.\n`);
    if (argv.includes('--json')) process.stdout.write(`${JSON.stringify({ ok: false, applied: false, error: err.message })}\n`);
    return err.exitCode || 2;
  }

  if (opts.help) {
    process.stdout.write(helpText());
    return 0;
  }

  const wantsJson = opts.json;
  try {
    if (opts.apply && !opts.drop.length && !opts.pruneOrphans) {
      throw usageError('--apply requires --drop and/or --prune-orphans (refusing an empty --apply)');
    }
    const root = resolveModelsRoot(opts.root, env);
    const plan = planPrune(root, { drop: opts.drop, pruneOrphans: opts.pruneOrphans });
    const result = opts.apply ? applyPlan(plan, { confirm: true }) : plan;

    for (const w of result.warnings) process.stderr.write(`Warning: ${w}\n`);
    for (const nf of result.notFound) process.stderr.write(`Not found: ${nf}\n`);

    if (wantsJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`${humanReport(result)}\n`);

    return result.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    if (wantsJson) process.stdout.write(`${JSON.stringify({ ok: false, applied: false, error: err.message })}\n`);
    return err.exitCode || 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runCli();
}
