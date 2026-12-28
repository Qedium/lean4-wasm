<h3>简体中文 | <a href="ON-DEMAND.en.md">English</a></h3>

# 全量 Mathlib 的按需加载与分块规划

本文件记录「浏览器内 Lean 需要多少 Mathlib、如何只下载当前证明用到的部分」的实测结论与实现。
规划器位于 [`scripts/mathlib-on-demand.ts`](../scripts/mathlib-on-demand.ts)，运行时加载器位于
[`scripts/assets/mathlib-loader.mjs`](../scripts/assets/mathlib-loader.mjs)。

## 1. 约束：为什么 wasm32 不能直接全量

Lean 的 `.olean` 同时保存声明、证明项、编译期 IR 与语言服务器元数据。Lean FRO 在
[Optimizing Lean Libraries using the Module System](https://sebasti.a.nullri.ch/files/google2025.pdf)
给出的 Mathlib 全量构建体积为 4.5 GB 磁盘、270 MB 压缩传输，其中：

| 作用域 | 体积 |
| --- | ---: |
| public scope（下游 import 默认可见） | 1.9 GB |
| 元程序执行的 IR（`.ir`） | 0.2 GB |
| LSP 元数据（`.olean.server` / `.ilean`） | 0.1 GB |
| private scope（仅编译自身模块时需要） | 2.8 GB |

wasm32 的线性内存上限是 4 GiB（[Memory64 提案](https://github.com/WebAssembly/memory64/blob/main/proposals/memory64/Overview.md)），
即使只装 public scope 也几乎占满地址空间，更不用说 Lean 运行时堆、栈与 wasm 代码段。
Memory64 已随 Chrome 133 / Edge 133 正式发布（[Chrome Platform Status](https://chromestatus.com/feature/5070065734516736)），
Firefox 需要较新版本，Safari 仍在开发；因此本仓把**全量 Mathlib**放在实验性 wasm64，
把**教学常用战术闭包**留在 wasm32 生产入口。

## 2. 规划：把 import 图切成依赖有序的分块

`mathlib-on-demand.ts` 只读 `.lean` 源文件，不调用 Lean 工具链，因此可以在廉价 runner 上对
7000+ 模块做确定性规划：

1. 用 [`mathlib-slice.ts`](../scripts/mathlib-slice.ts) 的 `indexSources` / `readImports`
   扫描每个模块头部的 `import` / `public import`；
2. `selectModules` 求多根传递闭包（`roots` 模式）或直接取全量（`full` 模式）；
3. `topologicalOrder` 做后序 DFS，得到「依赖优先」的模块顺序，并记录每个模块的最长依赖深度；
4. `planChunks` 按字节上限贪心切块。后序保证依赖只会落在当前或更早的分块，
   因此 `chunks[].dependsOn` 天然无环，运行时按分块序号加载即可；
5. 输出 `mathlib-ondemand-index.json`（可再压成 `.zst`）与 `summary.md` / `summary.json`。

索引结构（schema = 1）：

```json
{
  "schema": 1,
  "mode": "full",
  "chunkBytes": 33554432,
  "modules": {
    "Mathlib.Tactic.Ring": {
      "chunk": "chunk-0003",
      "bytes": 8192,
      "imports": ["Mathlib.Algebra.Basic"],
      "depth": 12
    }
  },
  "chunks": [
    { "id": "chunk-0000", "modules": ["..."], "bytes": 33554432, "dependsOn": [] }
  ],
  "stats": { "moduleCount": 8712, "chunkCount": 3, "maxDepth": 178 }
}
```

## 3. 实测数据（Mathlib v4.36.0 源码）

在 GitHub Actions 上运行 [`mathlib-ondemand-plan`](../../.github/workflows/mathlib-ondemand-plan.yml)
工作流（run [47124295531](https://github.com/Qedium/lean4-wasm/actions/runs/47124295531)），
拉取 Mathlib v4.36.0 及其 Lake 依赖后实测：

- 全量（Mathlib + Batteries / Aesop 等依赖）**10035** 个模块，内部 import 边 **35677** 条，
  最长依赖链 **184**；
- `.lean` 源码共 **101.54 MiB**；全量索引 JSON **2.8 MiB**，zstd 后 **239 KiB**；
- 32 MiB 分块上限下切成 **4** 块（29.98 / 32.00 / 31.99 / 5.57 MiB），分块依赖严格有序；
- 教学高频战术闭包（六大战术 + `Mathlib.Data.Real.Basic` + 依赖包）**1014** 个模块，
  源码 **8.92 MiB**，索引 JSON **205 KiB** / zstd **23 KiB**，最长依赖链 **58**。

这与官方预编译缓存口径下的「189 模块基线 + 832 增量 = 1021 个产物模块」几乎一致，
说明源码图规划的闭包可以直接用于产物打包。

仅统计 Mathlib 库本体（不含 Batteries / Aesop 等依赖）时的分块扫描：

| 分块上限 | 分块数 | 最大深度 |
| ---: | ---: | ---: |
| 4 MiB | 24 | 178 |
| 8 MiB | 12 | 178 |
| 16 MiB | 6 | 178 |
| 32 MiB | 3 | 178 |

单个战术根在 Mathlib 库本体内的源码闭包：

| 根模块 | 闭包模块数 |
| --- | ---: |
| `Mathlib.Tactic.Ring` | 476 |
| `Mathlib.Tactic.Linarith` | 566 |
| `Mathlib.Tactic.NormNum` | 544 |
| `Mathlib.Tactic.Positivity` | 655 |
| `Mathlib.Tactic.FieldSimp` | 470 |
| `Mathlib.Data.Real.Basic` | 529 |

对照此前用官方预编译缓存实测的 `mathlib-core-tactics` 包：相对 189 模块基线新增 832 个模块，
原始 591.90 MiB、zstd-19 后 122.39 MiB。源码闭包与产物闭包的口径差异来自 Batteries / Aesop
与 `.olean.private` 等产物；两者都说明**教学子集只需要全量的十分之一量级**。

## 4. 运行时：按 import 闭包拉取分块

`mathlib-loader.mjs` 是零依赖的浏览器 ES 模块：

```js
import { createMathlibLoader } from './assets/mathlib-loader.mjs';

const loader = createMathlibLoader(index, {
  async fetchChunk(chunk) {
    const response = await fetch(`/mathlib/${chunk.id}.zst`);
    return zstdDecompress(await response.arrayBuffer());
  },
  async onChunk(chunk, bytes) {
    // 解包后写入 Emscripten MEMFS，例如 /root/.elan/lib/lean/...
    await unpackIntoMemfs(chunk, bytes);
  },
});

await loader.ensure(['Mathlib.Tactic.Ring']);
// 只下载 chunk-0000 / chunk-0001 等闭包涉及的分块，其余保持远端
```

- `plan(imports)` 返回闭包模块、所需分块与缺失模块，不会触发网络；
- `ensure(imports)` 按分块序号顺序加载，同一分块只下载一次，并发调用共享 in-flight Promise；
- `prefetch(imports)` 与 `ensure` 共用缓存，前端可在用户输入时提前预取；
- `onProgress` 暴露 `{ chunk, loaded, total, modules }`，可直接驱动加载条；
- `AbortSignal` 可取消长加载。

配合 [`package-wasm64-extensions.ts`](../scripts/package-wasm64-extensions.ts) 的 zstd 分片与
SHA-256 索引，可把「基础 Init/Std/Lean」「mathlib 基线」「教学战术扩展」「全量分块」做成
可组合的资产层，按需拼装。

## 5. 与 wasm32 / wasm64 的关系

- **wasm32 生产入口**：面向全平台兼容与学校机房托底，默认加载 `Init` + 按需 `Std` / `Batteries`（并规划按需接入 `Aesop`、`Plausible`、`Qq`、`Duper` 等轻量教学与程序验证库），避免 4 GiB 地址空间被全量 Mathlib 撑爆；`mathlib-core-tactics` 扩展的 189 模块基线 + 832 增量已由 `spike-wasm64` 的 `core-tactics` 模式验证。
- **wasm64 实验入口**：Memory64 链接上限已提升至 **16 GiB**（`-sMAXIMUM_MEMORY=17179869184`），不再受 4 GiB 限制，可直接复用官方 64 位预编译缓存按 `import` 闭包分片按需加载**全量 Mathlib 4（10,035 模块 / 130 分片）**（`mathlib-full`，已发布至 Cloudflare R2 与魔搭镜像）；private scope 只在编译对应模块自身时需要，因此下游按需场景无需全量拉取。

## 6. 复现与后续

```bash
# 本地（在 wasm-foundry/ 下）
node scripts/mathlib-on-demand.ts \
  --mathlib-root work/mathlib --mode full \
  --chunk-bytes 33554432 --out work/ondemand/full

# 云端：手动运行 mathlib-ondemand-plan 工作流，产物保留 7 天
```

本分支的云端验证：

- [`wasm-foundry checks`](https://github.com/Qedium/lean4-wasm/actions/runs/47123885750)：类型检查、
  lint、格式、242 个单测（含覆盖率阈值）、文档/清单一致性与 actionlint 全部通过；
- [`mathlib-ondemand-plan`](https://github.com/Qedium/lean4-wasm/actions/runs/47124295531)：在 8 分钟内
  完成 v4.36.0 全量源码拉取与全量 / 战术闭包两份索引，产物含 `mathlib-ondemand-index.json(.zst)`。

后续工作：

1. 在 CI 中用官方预编译缓存（`lake exe cache get`）以**真实 `.olean` 字节**重跑规划器，
   校准源码体积与产物体积的比例；
2. 把模块系统（Lean 4.27 起稳定）的 public / private scope 纳入分块键，
   默认只下载 public scope，按需再取 private；
3. 引入内容寻址与 HTTP 缓存头（`Cache-Control: immutable`），让重复访问零下载；
4. 评估按 `depth` 分层预取的收益，避免一次性预取过多分块。
