# ollama-safe-prune

A zero-dependency Node.js CLI and library for safely removing Ollama model manifests and reclaiming unreferenced blob files. Every run is a read-only dry-run unless you explicitly pass `--apply`.

Requires **Node.js 18 or newer**. Uses only Node.js built-in modules.

## Why dry-run first and disk-truth based?

Ollama stores manifests under `manifests/` and content-addressed layers under `blobs/sha256-<hex>`. Several manifests can share the same layer or config blob, and manifests outside `registry.ollama.ai/library` (other registries, custom namespaces) still reference blobs in the same `blobs/` directory.

`ollama-safe-prune` never relies on a fixed keep/drop list. It recursively scans **every manifest file under `manifests/`**, collects `config.digest` and every `layers[].digest`, and computes references from what is actually on disk.

## Install / run

Run directly from a checkout:

```sh
node ollama-safe-prune.mjs --help
```

Or link globally with npm (no npm dependencies will be installed):

```sh
npm link
ollama-safe-prune --help
```

## CLI usage

```text
ollama-safe-prune [--root <dir>] [--drop <models>] [--prune-orphans] [--apply] [--json]
```

| Flag | Meaning |
|---|---|
| `--root <dir>` | Models directory. Resolution order: `--root` > `OLLAMA_MODELS` environment variable > `path.join(os.homedir(), ".ollama", "models")`. No drive path is hardcoded. |
| `--drop <m1,m2>` | Model tags to remove. Repeatable and/or comma-separated. Bare names get `:latest` (`qwen2.5` -> `qwen2.5:latest`). Supports `namespace/model:tag` and registry-qualified names like `hf.co/user/repo:tag`. |
| `--prune-orphans` | Include orphan blobs: digest-named files under `blobs/` referenced by **no** manifest anywhere on disk. |
| `--apply` | Perform deletion. Without it, every combination of flags is strictly read-only. Refuses to run without `--drop` and/or `--prune-orphans`. |
| `--json` | Emit machine-readable JSON on stdout. All diagnostics and warnings go to stderr, so stdout can be passed straight to `JSON.parse`. |
| `-h`, `--help` | Print help and exit with code 0. |

## Safety contract

1. **Dry-run by default.** `--apply` is the only switch that deletes anything.
2. **All manifests protect their blobs.** Recursive scanning covers `manifests/registry.ollama.ai/...`, `manifests/hf.co/...`, and any other registry or namespace under `manifests/`.
3. **Shared blobs survive `--drop`.** With `--drop` alone, only blobs released by the dropped manifests (not referenced by any remaining manifest) are deleted. Pre-existing unrelated orphans are deleted only when `--prune-orphans` is also passed.
4. **Disk-truth deletion order.** On `--apply`:
   - Matched manifest files are unlinked first, and their empty parent directories are removed only up to (never including) the `manifests/` root.
   - Remaining manifests are re-read from disk to build the live reference set. If a manifest deletion failed, that manifest is still on disk and its blobs stay protected.
   - Only planned blob files that match the strict digest filename format and are still unreferenced are unlinked.
5. **Strict digest and filename validation.**
   - Manifest digests must match `^sha256:[a-f0-9]{64}$`. Anything else produces a warning on stderr (and in `warnings`) and is **never** turned into a path.
   - Blob candidates must be regular files named exactly `sha256-<64 lowercase hex>`. Paths are asserted to stay inside `blobs/`.
   - Partial downloads (`sha256-...-partial`, `sha256-...-partial-N`) and unrelated files (`.tmp`, etc.) are skipped and counted in `blobs.skippedFiles`.
6. **Unreadable manifests fail closed.** If any remaining manifest cannot be read or parsed, blob deletion is blocked (and reported in `failed`) so its referenced blobs cannot be mistaken for orphans.
7. **Typos do not delete things.** Unknown or ambiguous `--drop` names never match partially. `notFound` (and `ambiguous`) lists are returned in JSON and printed on stderr; unmatched names cause no manifest or blob deletion by themselves.
8. **File lock errors are contained.** On Windows, quit the Ollama desktop app or run `ollama stop <model>` before `--apply` so the daemon does not hold open handles. `EBUSY`, `EPERM`, and other unlink failures are caught per item, recorded in `failed`, and processing continues for other items.

## Exit codes and failure semantics

| Exit code | Meaning |
|---|---|
| `0` | Dry-run completed, or `--apply` completed with zero failed deletions. A non-empty `notFound` list still exits `0` and is reported in JSON and on stderr. |
| `1` | One or more deletions failed (`ok: false`, `failed` non-empty), unreadable remaining manifests blocked blob deletion, or a fatal error occurred. |
| `2` | Command-line usage error (unknown flag, missing flag value, or bare `--apply` without `--drop` / `--prune-orphans`). |

In `--json` mode, even fatal errors produce a JSON error object on stdout (`{ "ok": false, "applied": false, "error": "..." }`) and exit non-zero.

## Examples

Preview dropping `qwen2.5:latest` (nothing deleted):

```sh
ollama-safe-prune --drop qwen2.5
```

Preview dropping two tags plus orphan cleanup as JSON, using an explicit root:

```sh
ollama-safe-prune --root /path/to/models --drop qwen2.5:7b,model-a:1.0 --prune-orphans --json
```

Apply after reviewing the dry-run (quit Ollama desktop first):

```sh
ollama-safe-prune --drop model-a:1.0 --prune-orphans --apply
```

## Programmatic API

```js
import { planPrune, applyPlan } from './ollama-safe-prune.mjs';

// Read-only analysis
const plan = planPrune('/path/to/models', {
  drop: ['qwen2.5', 'hf.co/user/repo:tag'],
  pruneOrphans: true,
});

// Explicit confirmation is mandatory; plans not produced by planPrune are rejected
const result = applyPlan(plan, { confirm: true });
```

Also exported: `normalizeModelTag`, `resolveModelsRoot`, `defaultModelsRoot`, `parseArgs`, `helpText`, and `runCli`.

## Tests and CI

Run the offline test suite (all fixtures live in temporary directories):

```sh
npm test
```

The GitHub Actions workflow template lives in `ci/test.yml` so it does not auto-activate on import. To enable it in a repository, copy it to `.github/workflows/test.yml`:

```sh
mkdir -p .github/workflows
cp ci/test.yml .github/workflows/test.yml
```

It tests on `ubuntu-latest` with Node.js 20 and 22.

## Known limitations

- Non-`sha256` digest algorithms (if Ollama ever introduces them) are not recognized and are warned about rather than deleted.
- If Ollama is actively downloading or serving a model while `--apply` runs, locked files may fail to unlink (reported in `failed`) or a newly written manifest may change what is referenced. Re-run a dry-run after stopping Ollama.
- Hard links outside `blobs/` are unaffected (unlink removes the link inside `blobs/` only).

## License

MIT
