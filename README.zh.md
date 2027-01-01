# ollama-safe-prune

一个零 npm 依赖的 Node.js 命令行工具与库，用于安全删除 Ollama 模型 manifest 并回收不再被引用的 blob 文件。默认永远是只读 dry-run，只有显式传入 `--apply` 才会真正删除。

要求 **Node.js 18 及以上**，只使用 Node 内置模块。

## 为什么按磁盘真相计算引用

Ollama 的模型清单存放在 `manifests/` 下，层文件存放在 `blobs/sha256-<hex>`。不同模型可能共享同一个层或 config blob；`registry.ollama.ai/library` 之外的 registry 或自定义 namespace 下的 manifest 也会引用同一个 `blobs/` 目录中的文件。

本工具不使用任何写死的保留/删除名单，而是**递归扫描 `manifests/` 下所有 manifest 文件**，收集 `config.digest` 与所有 `layers[].digest`，按磁盘上真实存在的引用计算安全性。

## 运行方式

直接在仓库目录运行：

```sh
node ollama-safe-prune.mjs --help
```

或用 npm 全局链接（不会下载任何依赖）：

```sh
npm link
ollama-safe-prune --help
```

## 命令行参数

```text
ollama-safe-prune [--root <dir>] [--drop <models>] [--prune-orphans] [--apply] [--json]
```

| 参数 | 含义 |
|---|---|
| `--root <dir>` | 模型库根目录。优先级：`--root` > 环境变量 `OLLAMA_MODELS` > `path.join(os.homedir(), ".ollama", "models")`。绝不写死盘符路径。 |
| `--drop <m1,m2>` | 要移除的模型 tag。可重复传入或用逗号分隔。无 `:` 简写自动补 `:latest`（如 `qwen2.5` -> `qwen2.5:latest`）。支持 `namespace/model:tag` 以及 `hf.co/user/repo:tag` 等带 registry 的形式。 |
| `--prune-orphans` | 同时清理孤儿 blob：即 `blobs/` 中严格符合 digest 文件名格式、且不被磁盘上**任何** manifest 引用的文件。 |
| `--apply` | 真正执行删除。不带它时任何参数组合都是只读预览。若未给 `--drop` 或 `--prune-orphans`，单独 `--apply` 会被拒绝。 |
| `--json` | 向 stdout 输出机器可读 JSON；所有诊断和警告走 stderr，因此 stdout 可直接 `JSON.parse`。 |
| `-h`, `--help` | 输出帮助并以退出码 0 结束。 |

## 安全契约

1. **默认只读。** 只有 `--apply` 会删除文件。
2. **全 manifest 目录扫描。** 覆盖 `registry.ollama.ai`、`hf.co` 及 `manifests/` 下任意其他 registry / namespace，跨 registry 共享的 blob 不会被当成孤儿。
3. **共享 blob 保护。** 只传 `--drop` 时，只释放被删模型在剩余 manifest 之外不再引用的 blob；历史遗留的无关孤儿 blob 只有同时传 `--prune-orphans` 才清理。
4. **磁盘真相删除顺序。** `--apply` 时：
   - 先 `unlink` 精确命中的 manifest 文件，并向上清理空父目录，最多到 `manifests/` 根目录为止（绝不删 `manifests/` 本身）。
   - 重新从磁盘读取所有剩余 manifest 计算引用集合。若某 manifest 删除失败，它仍在磁盘上，其引用 blob 继续受保护。
   - 只删除计划中、仍不被剩余 manifest 引用、且严格符合 digest 文件名的普通文件。
5. **严格 digest 与文件名校验。**
   - manifest 中的 digest 必须匹配 `^sha256:[a-f0-9]{64}$`；非法值只产生 stderr / `warnings` 警告，绝不拼接成路径。
   - blob 必须是 `blobs/` 内严格名为 `sha256-<64 位小写十六进制>` 的普通文件，并做 `path.resolve` 前缀断言。
   - `sha256-...-partial`、`*-partial-N` 下载临时文件及其他非 digest 文件一律跳过，并计入 `blobs.skippedFiles`。
6. **不可读 manifest 失败关闭。** 删除 manifest 后若发现任何剩余 manifest 无法解析，为防止把它的引用误判为孤儿，将**阻止全部 blob 删除**并记入 `failed`。
7. **打错名字不误伤。** 不存在或有歧义的 `--drop` 名称不做模糊删除，分别列入 `notFound` / `ambiguous`（JSON 与 stderr 均可见）。仅因未命中不会删任何 manifest 或 blob。
8. **Windows 文件占用处理。** 在 Windows 执行 `--apply` 前，建议先退出 Ollama 桌面端或执行 `ollama stop <model>`，避免守护进程持有句柄导致 `EBUSY`/`EPERM`。遇到这类删除失败时会捕获并记录到 `failed` 列表，继续处理其余项目。

## 退出码与失败语义

| 退出码 | 含义 |
|---|---|
| `0` | dry-run 完成，或 `--apply` 全部删除成功。`notFound` 非空时也保持退出码 `0`，并在 JSON 与 stderr 中明确报告。 |
| `1` | 存在删除失败项（`ok: false` 且 `failed` 非空）、因剩余 manifest 不可读而阻止 blob 删除，或发生致命错误。 |
| `2` | 参数用法错误（未知参数、缺少参数值、或裸 `--apply`）。 |

`--json` 模式下即便发生致命错误，stdout 也会输出合法 JSON 错误对象（`{ "ok": false, "applied": false, "error": "..." }`）并返回非零退出码。

## 示例

预览移除 `qwen2.5:latest`（不删任何文件）：

```sh
ollama-safe-prune --drop qwen2.5
```

指定根目录，预览删除两个 tag 加孤儿清理并输出 JSON：

```sh
ollama-safe-prune --root /path/to/models --drop qwen2.5:7b,model-a:1.0 --prune-orphans --json
```

复核 dry-run 后执行删除（先退出 Ollama 桌面端）：

```sh
ollama-safe-prune --drop model-a:1.0 --prune-orphans --apply
```

## 编程接口

```js
import { planPrune, applyPlan } from './ollama-safe-prune.mjs';

const plan = planPrune('/path/to/models', {
  drop: ['qwen2.5', 'hf.co/user/repo:tag'],
  pruneOrphans: true,
});

// 必须显式确认；非 planPrune 返回的 plan 会被拒绝
const result = applyPlan(plan, { confirm: true });
```

其他导出：`normalizeModelTag`、`resolveModelsRoot`、`defaultModelsRoot`、`parseArgs`、`helpText`、`runCli`。

## 测试与 CI

测试全部在系统临时目录中构造假模型库运行：

```sh
npm test
```

GitHub Actions 模板放在 `ci/test.yml`，导入仓库时不会自动触发。需要启用时复制到 `.github/workflows/test.yml`：

```sh
mkdir -p .github/workflows
cp ci/test.yml .github/workflows/test.yml
```

CI 在 `ubuntu-latest` 上测试 Node.js 20 与 22。

## 已知边界

- 非 `sha256` 摘要算法（如果未来出现）不会被识别为可删 blob，只会产生警告。
- 若执行 `--apply` 时 Ollama 正在下载或提供推理服务，被占用的文件可能删除失败（记入 `failed`），或新写入的 manifest 改变引用关系。建议停止 Ollama 后重跑 dry-run 复核。
- `blobs/` 外部若存在同一 inode 的硬链接，只会删除 `blobs/` 内的目录项。

## 许可证

MIT
