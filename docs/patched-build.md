# Orca 1.4.302 + service-bot 补丁构建（patched build）

本文件说明 fork `HeathCHEN/orca` 的补丁栈、release 分支、验证与打包/部署/回退流程。
约定：**`main` 只做官方镜像**，不放我们的提交；每个补丁一个 feature 分支；`release/*` 只通过
`--no-ff` 合并推进（版本号/构建号、以及仓库级 CI/文档等非产品代码可直提，见 §7）。
本仓库公开：不提交 token、私钥、SSH 密码或 systemd-creds 内容。

## 1. 基线与仓库

| 项             | 值                                                                                  |
| -------------- | ----------------------------------------------------------------------------------- |
| 上游           | `stablyai/orca`                                                                     |
| fork（origin） | `git@github.com:HeathCHEN/orca.git`                                                 |
| 基线 tag       | `v1.4.302`（annotated tag object `1b250d51e7ad1941dbac2bd0e5139ab010ccb843`）       |
| 基线 commit    | `e83ff258fc5826a63feb2948c9f6f9b7800d029a`（当前生产基线）                          |
| Node / pnpm    | Node `24.22.3` / pnpm `12.18.0`（`packageManager` 钉住，corepack 解析）             |
| 生产部署       | `/opt/orca/current` → `/opt/orca/closecat-1.4.302-m2`（orcad `0.1.0+9fcad8ec72af`） |

官方已到 `v1.4.305`（`03d73f1932d9edb85841a0f37ae602948c528900`）。本仓库当前**不**升级生产；
305 只做了本地 scratch 演练，见 §6。

## 2. 补丁栈（唯一可信来源，先核对 SHA-256）

服务器归档 `/root/orca-patches/`；本地核对用的副本在仓库外
`E:\localRepo\orca-fork-build\patches\`。

| #   | 文件                            | 字节    | SHA-256                                                            | 应用基线                                          |
| --- | ------------------------------- | ------- | ------------------------------------------------------------------ | ------------------------------------------------- |
| 1   | `layer1-service-bot-base.patch` | 100,792 | `cad412b8d2772c85cb6913289fcf9658da3cb03ebc549daa0feaa37ac12a524a` | `v1.4.302`                                        |
| 2   | `layer2-fixed-target.patch`     | 3,503   | `bf0406cec46af1808bcb4a8b10f81d1570eb04d06fa4665dc11e4b0d3fab2e52` | layer1 之上                                       |
| 3   | `merged-multibot.patch`         | 138,520 | `e822a8355b345178a6d66bb6a12cb1654576f8f64d1ff000b76f5cdd697654f9` | **`v1.4.302` 之上（累积 diff，勿叠在 1+2 之后）** |

**重要修正**：`merged-multibot.patch` 虽然名字像增量，但它是对 `v1.4.302` 的**累积** diff
（16 文件，+3402/−5，包含 layer1+layer2 的全部内容）。在 layer1+layer2 的树上
`git apply --check` 会失败（`patch does not apply` / 新文件已存在）。因此：

- 分支 `scb/3-multibot` = `v1.4.302` + `merged-multibot.patch`；
- 分支 `scb/2-fixed-target` = `v1.4.302` + layer1 + layer2（中间可编译状态）；
- 最终部署树 = `scb/3` 的树 = `v1.4.302` + merged。

三层合计 16 个文件：11 个新增 `src/main/external-conversations/service-bot-*.ts`，
5 个官方文件被改：

- `config/scripts/test-runtime/sqlite-admission/vitest-node-runtime-files.mjs`
- `src/main/backend/core-runtime-activation.ts`
- `src/main/bots/bot-conversations.ts`
- `src/main/bots/bot-run-message-body.ts`
- `src/main/worker-threads/worker-thread-roles.ts`

## 3. 分支与 tag

| 分支                     | commit                                     | 父提交     | tree                                       | 内容                   |
| ------------------------ | ------------------------------------------ | ---------- | ------------------------------------------ | ---------------------- |
| `scb/1-service-bot-base` | `91b1aa99c8e209258451a75f8a87781edeb7050b` | `e83ff258` | `df9a752ac18f58f3c7b0018bf0c6ee074fb54409` | layer1                 |
| `scb/2-fixed-target`     | `72654ce9536d030e54ebeba71aaf1264a3e46eda` | `91b1aa99` | `6d54d4c5b5bde2f80ef0ab133e6c91e16798c9e9` | layer1+2               |
| `scb/3-multibot`         | `0f72c25f19ae8acae9c15b8ea28a22d52093bd45` | `72654ce9` | `13f2c12ea9403a2dea0456abcc422b873337b993` | merged（累积，最终树） |
| `release/1.4.302`        | `09724bb43c5361ff5cf68e09d0ecd2ad12171e00` | 合并提交   | `13f2c12e…`                                | 依次合并 1→2→3         |
| tag `v1.4.302-scb.1`     | annotated → `09724bb43c…`                  | —          | `13f2c12e…`                                | 首个 scb 发布点        |

release 上的合并提交（`--no-ff`，保留来路）：`b026f816f5`（scb/1）、`41916f366b`（scb/2）、
`09724bb43c`（scb/3）。tag 点之后 `release/1.4.302` 另有一组仓库级 infra 提交（本文件 + CI），
产品树不变，发布树仍以 tag `v1.4.302-scb.1`（`09724bb43c`）为准。

树的独立复算（在仓库外 clean worktree 从 `v1.4.302` 重打补丁）：

```
layer1                → df9a752a…  == scb/1 tree
layer1+layer2         → 6d54d4c5…  == scb/2 tree
v1.4.302 + merged     → 13f2c12e…  == scb/3 tree == release tree
```

## 4. 验证

本地（Windows）用 Node `24.22.3`、pnpm `12.18.0`、`pnpm install --frozen-lockfile`：

| 树                        | tsc（`pnpm run typecheck:tsc`，node+cli+web+bot-evals） | vitest（3 个 service-bot 测试文件） |
| ------------------------- | ------------------------------------------------------- | ----------------------------------- |
| `scb/3-multibot`          | exit 0                                                  | 34 passed, 8 skipped（42 total）    |
| `release/1.4.302`         | exit 0                                                  | 34 passed, 8 skipped（42 total）    |
| `scratch/v1.4.305-rebase` | exit 0                                                  | 34 passed, 8 skipped（42 total）    |

8 个 skip 来自 `service-bot-socket.test.ts` 的 `describe.skipIf(process.platform !== 'linux')`
（Unix domain socket 语义测试只在 Linux 执行）。在 Linux（CI `ubuntu-24.04`）上这 8 个会执行，
即目标 **42/42**。Windows 本地无法覆盖这部分；Linux CI（`ubuntu-24.04`，Node 24.22.3）
实测 **42/42 通过**。

日志（仓库外构建目录）：`E:\localRepo\orca-fork-build\logs\`
（`scb3-tsc.log`、`scb3-vitest.log`、`release-tsc.log`、`release-vitest.log`、
`305-tsc.log`、`305-vitest.log`、`*-install.log`）。

## 5. 构建与打包

服务器产物是 orcad server tarball（`orca-server-*-linux-x64.tar.gz`），由 `build:orcad-template`

- `pack-orcad-server-artifact.mjs` 生成（与 `.github/workflows/orca-server-artifact.yml` 一致；
  仓库没有名为 `pack` 的 package.json 脚本，pack 即该脚本）：

```bash
pnpm install --frozen-lockfile
pnpm run build:orcad-template --targets linux-x64-glibc
pnpm run build:packages
SOURCE_DATE_EPOCH="$(git log -1 --format=%ct)" \
  node config/scripts/orcad-distribution/server-artifact/pack-orcad-server-artifact.mjs \
    --template out/orcad-template --target linux-x64-glibc \
    --expected-runtime node --out-dir out/orca-server
```

产物：`out/orca-server/orca-server-linux-x64.tar.gz`（顶层目录 `orca-server-1.4.302-linux-x64`）
与同名 `.sha256`。可选 `pnpm run build:orcad` 只构建开发用 daemon 包，不在部署路径上。

产物与部署映射（本次生产基线，`scb/3` 树重建应得到同一 orcad 版本）：

| 项                         | 值                                                                 |
| -------------------------- | ------------------------------------------------------------------ |
| 源码树                     | `13f2c12ea9403a2dea0456abcc422b873337b993`（= `v1.4.302-scb.1`）   |
| tar sha256                 | `8a727a6b7b59a5ac01bad975d8158b51f783058abc28fd79107a5f0938c4d21e` |
| tar 大小                   | `69,092,740` B（`orca-server-linux-x64.tar.gz`）                   |
| orcad 完整版本             | `0.1.0+9fcad8ec72af`                                               |
| 部署目录                   | `/opt/orca/closecat-1.4.302-m2`（`/opt/orca/current` 指向它）      |
| 旧版本目录（回退用，不删） | `/opt/orca/orca-server-1.4.302-linux-x64`                          |

## 6. 升级到官方新版本（演练：v1.4.305）

1. `git fetch upstream --tags`，从新 tag 建 scratch 分支。
2. 按序重放三个补丁提交（`git cherry-pick 91b1aa99 72654ce9 0f72c25f`，或
   `git rebase --onto <new-tag> v1.4.302 scb/3-multibot`）。`merged-multibot` 是累积 diff，
   不要把它再叠到 layer1+2 后；重放的是三个**提交**，不是三个 patch 文件。
3. `pnpm install --frozen-lockfile` → `pnpm run typecheck:tsc` → 42 项定向测试
   （Linux 上应 42/42）。重点人工复核 `core-runtime-activation.ts` 的自动合并结果。
4. 通过后 `git merge --no-ff scb/3-…` 进 `release/<ver>`，打 tag `v<ver>-scb.1`。
5. 构建 + pack（§5），记录新 tar sha256 与 orcad 版本。
6. 侧装到**新目录** `/opt/orca/closecat-<ver>-mN`，不覆盖旧目录；停机窗口内
   `systemctl stop orca-server` → `ln -sfn <新目录> /opt/orca/current` → `systemctl start orca-server`。
7. 验收：`journalctl -u orca-server -n 200` 无 `[service-bot] listener disabled:`；
   `ss -xl | grep /run/orca-service-bot` 出现各 listener 的 `service-bot.sock`；
   错误 token 403 / 正确 token 正常；真实消息回环。

**v1.4.305 演练结果（本地 scratch，不推送、不部署）**

- `scratch/v1.4.305-rebase` 从 `03d73f19` 起：`46a76918`、`e16d58b2`、`c98e3e78`（三个提交）。
- 上游 302→305 共 733 个 commit、4,588 文件（+218,840/−29,148）；但补丁改的 5 个官方文件中
  只有 2 个被上游改动：`core-runtime-activation.ts`（10+/16−）和
  `vitest-node-runtime-files.mjs`（+3，位于另一处 hunk）。
- **文本冲突：0 个文件 / 0 个冲突块**。三次 cherry-pick 都自动合并成功；自动合并点：
  `core-runtime-activation.ts` ×3、`vitest-node-runtime-files.mjs` ×1。冲突性质：无（都是
  纯上下文/不同 hunk，非语义冲突）。
- 语义验证：305 scratch 上 `pnpm run typecheck:tsc` exit 0；42 项测试 34 passed + 8 Linux-only
  skipped（Windows 本地），与 302 基线一致。305 改了 `startOrcadStats`/`exposeRuntime`/
  `startOrcadSchedulers` 的签名与调度器返回值，但 service-bot 插入块位于 `relay.start(rpc)`
  之后、不依赖这些签名，自动合并结果正确。
- 预计工时：重放 + 安装 + 类型/测试 ≈ 0.5 小时；人工复核 auto-merge + 真实回环 + 上线
  ≈ 0.5–1 天。补丁侧成本几乎为零。
- 建议：**补丁栈不是升级瓶颈**，风险在上游 733 个 commit 本身。若 305 有生产需要的修复，
  现在升级成本很低（走 §6 流程即可）；否则建议再等一版（v1.4.306），保持生产 302 不动。

## 7. CI 与仓库约定

- `.github/workflows/patched.yml`：push / PR 到 `release/**`、`scb/**` 时跑
  Node 24.22.3 + `pnpm install --frozen-lockfile` + 定向测试（当前 45 项：42 项基线 +
  `scb/4-steer` 新增 3 项）+ 类型检查；只用只读
  `contents: read`，无 secrets。CI 的类型检查覆盖 `src/packages/process-host`（先直接编译
  类型，绕开上游 `build:packages` 包装脚本的 120s 编译硬超时）与 `config/tsconfig.node.json`
  （main 进程，即补丁触及面）。原生 tsc 在该项目上约需 7 GiB，托管 runner 上实测会被取消
  （疑似内存压力），故 CI 使用仓库自带的 typecheck runner（Linux 上自动选 tsrs，与上游 CI
  一致）；
  本地仍以全量 `pnpm run typecheck:tsc`（node+cli+web+bot-evals）为准。
- GitHub 只运行**被推送分支里存在**的 workflow。因此 CI 文件随 `release/1.4.302` 分发；
  新建 `scb/*` feature 分支时应从 release 当前头切出（或先合入该 infra 提交），
  否则该分支上的 push 不会触发 CI。
- `main` 只同步官方（sync fork），不放我们的提交；feature 分支一个补丁一条；
  `release/*` 通过 `--no-ff` 合并推进，除版本号/构建号与仓库级 CI/文档外不手改产品代码。
- 公开仓库：`service-bot.d` 只保留已有 bot ID/路径样例，不新增敏感信息。

## 8. 回退

1. `systemctl stop orca-server` → `ln -sfn /opt/orca/orca-server-1.4.302-linux-x64 /opt/orca/current`
   → `systemctl start orca-server`（旧目录始终保留，绝不覆盖）。
2. profile DB 迁移是单向的：升级前备份
   `/home/orca/.config/orca/profiles/local-default/profile-state.db*` 与 `service-bot/`，
   降级且 DB 不兼容时用备份恢复。
3. 回退只切软链和重启；`service-bot.d/*.json`、`/run/orca-service-bot/` 账本与旧版本目录都保留。

## 9. 并发构建与构建目录纪律

同一 release 在同一时间只能有一条构建线，且不同线不得共用构建目录：

- 每条线使用独立目录：`/root/_orca-build/<line>-<sha>`（例如 `audit-scb2-00fd689a`，
  或 `<line>/<sha>/`），不共用 clone、`node_modules` 或 worktree；`scb/2`、`scb/4`、
  `scb/5` 等各自独立。
- 构建前必须确认目录属于本线：`git status` 无 WIP（仅允许 out/ 等构建产物）、
  `git rev-parse --abbrev-ref HEAD` 与 `git rev-parse HEAD` 是本线预期的提交、
  `git branch -vv` 和 `git reflog -5` 无陌生分支或 checkout。发现别人的分支或未提交改动时，
  直接换新目录，**不要 reset / checkout 掉别人的改动**。
- 构建前后记录：tag / commit / tree、`git status` 快照、tar sha256、orcad 版本；权威对比只采用
  记录齐全、且构建期间无人改动的目录。
- 同一 release 同一时间只允许一条线构建/推送；并行推送会 non-fast-forward，共享目录里的 WIP
  也会被带进产物。
- 实例（2026-12-12）：`scb/2` 的隔离重建目录 `/root/_orca-build/audit/scb2` 与 `scb/5`
  线的 WIP 曾在同一个 clean-room 里重叠，导致一次重建产物丢失 `otherLiveLocked` 守卫
  （tag 源码实际包含该守卫）；改用独立目录重测后，`orcad-server.js` 与 `orcad.js` 均与
  已部署 m3 逐字节一致，剩余差异仅为构建 provenance（见构建对比记录）。

## 10. scb.2 权威重建与部署对账（2026-12-12）

为排除并发构建污染，`v1.4.302-scb.2`（`00fd689a2ffc…`，tree `71666a500fbe…`）在**独立**
目录 `/root/_orca-build/audit/scb2` 从干净 clone 重建（`pnpm install --frozen-lockfile` →
`build:mobile-web` → `build:orcad-template --targets linux-x64-glibc` → pack）：

| 项 | 值 |
|---|---|
| 权威重建目录（留档） | `/root/_orca-build/audit/scb2` |
| tar sha256 | `e9e2ed9afe19b04c5713c76ee339128ff4513edcca4f3bef616d3dad94875a6d` |
| orcad 版本 | `0.1.0+f3717ce0a3da` |
| service-bot 定向测试 | 45/45 passed（Linux） |
| 已部署对照 | `/opt/orca/closecat-1.4.302-m3`，tar `edeccc491e9a…`，orcad `0.1.0+c540fe0503d4` |

逐文件 sha256 对比：两边各 320 个文件，新增 0、删除 0、**变更 6**。其中
`orcad/orcad-server.js`（`b30a2756…`）与 `orcad/orcad.js`（`ae387835…`）**逐字节相同**，
即应用代码（含 `otherLiveLocked` live-turn 守卫）与部署一致。6 处差异及原因：

| 文件 | 差异原因 |
|---|---|
| `orcad/node_modules/node-pty/build/Release/pty.node` | native addon：本机 GCC 14.2.0（BuildID `7db53486…`）vs 部署 GCC 13.3.0（`fd6607b9…`） |
| `orcad/node_modules/node-pty/build/Release/journal-file-lock` | 同上，native/工具链 provenance |
| `orcad/bin/orca-provider-exec` | 静态 helper：GCC 14.2.0（`7e5224b7…`）vs 13.3.0（`514aa3ff…`） |
| `orcad/out/package.json` | 构建时写入 `git rev-parse HEAD`：本次 `00fd689a…` vs 部署构建提交 `3fe6121b…` |
| `VERSION` | 由 orcad 产物哈希派生（含上述 native 与 `out/package.json`） |
| `orcad/.version` | 与 `VERSION` 同源，`0.1.0+f3717ce0a3da` vs `0.1.0+c540fe0503d4` |

结论：**m3 与 tag 的差异只有构建 provenance**（native 工具链/ BuildID、构建提交戳及其派生的
版本字符串），不是代码差异。部署继续使用 m3；不覆盖 `/opt/orca/current`、不重启。

### 部署构建提交 3fe6121b 的来源

`m3` 的 `orcad/out/package.json` 内嵌提交 `3fe6121b1dab…`。该提交位于旧 `merged-m2` 构建线
（父提交 `45f4dd03…`，与 `v1.4.302` 的 `e83ff258…` 无共同祖先），由 server 上的构建树
`/root/closecat-orca-build/merged-m2/orca-1.4.302` 构建（后经 `refs/remotes/lab/scb-4-steer`
fetch 回 `E:\localRepo\orca`）。它与已推送的 `scb/4-steer`（`9db81a37…`）产品代码逐文件相同
（仅一个 0 字节测试文件差异）。该构建树已删除，因此 m3 的提交戳无法用当前 tag 复现，但代码级
可复现（见上表）。

### native 工具链规则

从官方 tag 重建部署版时：

- 统一 native 构建工具链（node-pty、journal-file-lock、provider-exec 用与部署相同的 GCC
  版本，例如部署侧记录的 GCC 13.3.0），或明确接受并记录 provenance 差异；
- 不要把 `VERSION` / `orcad/.version` / `out/package.json` 的哈希不一致误读成代码差异，
  对账前先比较 `orcad-server.js` 与 `orcad.js` 的内容哈希；
- 每次重建记录 tar sha256 与 orcad 版本，并附 `git status`/branch/HEAD 快照。
