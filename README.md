# agent-workflow

通用流程 + 项目级 git 动作 + 可视化流程编辑器，支持 Claude Code 与 Codex。

- **流程通用**：`doc-first`、`lite`、`hotfix`、`dev-docs`、`ppt` 是 v2 单链流程；`graph-demo` 演示 v3 图流程（条件分支、并发、回环）。流程只声明阶段和动作槽位，不写死任何项目的 git 规则。
- **git 动作项目化**：每个项目用 `.claude/flows/profile.yaml` 决定「哪个阶段做什么」——commit、push、MR 的时机和规范全部由项目定义。
- **可视化编辑**：内置本地 HTML 编辑器，编辑线性流程或 v3 图流程、勾选 hook、配置 git 动作，直接写回 YAML。

## 支持环境

仅复制入口 `node scripts/install-workflow.mjs "<skills-dir>"` 需要 **Node.js 18 或以上**。完整安装和项目初始化使用 Bash，接入 Git 门禁的项目需要 Git。

| 环境 | 安装入口 | 1.0.0 验证范围 |
| --- | --- | --- |
| macOS（Apple Silicon） | Node.js 仅复制，或 Bash 完整安装与项目初始化 | 已用 Node.js 24.22.3 和 macOS 自带 Bash 3.2 验证技能复制、含空格和中文的路径、项目初始化与本地图流程。Codex 在两套隔离配置中都发现了 1.0.0 随附的两个技能 |
| macOS（Intel） | 与 Apple Silicon 相同 | 待实机验证 |
| Linux | Node.js 仅复制，或 Bash 完整安装与项目初始化 | 仓库的 PR CI 配置使用 Ubuntu 和 Node.js 22。1.0.0 的完整安装与 Agent 加载待验证 |
| 原生 Windows（PowerShell / CMD） | Node.js 仅复制 | 待实机验证。完整安装和项目初始化走 Bash 环境 |
| Windows 上的 WSL / Git Bash | Node.js 仅复制，或在 Bash 环境中试跑完整入口 | 待分别验证，技能装入当前运行 Agent 的环境 |

macOS 离线测试覆盖 Codex 和 Claude Code 配置目录的文件复制。Codex 已通过技能发现验证，Claude Code 的实际加载和执行待验。真实项目的部署与跨电脑联调按各项目的目标环境验收。

## 快速开始

```bash
git clone https://github.com/wuruiwork/agent-workflow.git
cd agent-workflow

./install.sh                                              # 安装 skills / flows / CLI
./scripts/init-project.sh ~/projects/foo doc-first        # 给项目接入流程
./scripts/open-editor.sh --project ~/projects/foo         # 打开编辑器调整 profile
```

`install.sh` 默认安装大部分组件，在终端里只让你多选两件事：
**agent**（Claude Code / Codex）和**代码托管平台**（GitLab / GitHub / Gitee）。
安装系统依赖前会先询问；非交互场景用 `--yes`，或用 `--agents` / `--hosts` 直接指定。

只有 `open-editor.sh` 不带 `--project` 时才是编辑共享流程；接入项目后要带 `--project` 才能编辑该项目的 profile。

然后在项目里对 Claude 说「走文档先行流程」，或使用 `/flow-runner doc-first`。

## 新电脑接入试点

使用 Node.js 18 或以上版本，从仓库根目录执行仅复制入口。以下命令可以在隔离目录中试装，路径中的空格保留在引号内。

```sh
node scripts/install-workflow.mjs "./新电脑 配置/skills"
```

脚本复制以下四个技能，无需安装系统包或登录托管平台。

| 技能 | 用途 |
| --- | --- |
| [personal-dev-workflow](skills/personal-dev-workflow/SKILL.md) | 按依赖派发需求、文档、复审、实施和测试任务 |
| [technical-doc-templates](skills/technical-doc-templates/SKILL.md) | 生成 Markdown 接口契约、Markdown 后端实现文档和 HTML 速查页 |
| [personal-doc-review](skills/personal-doc-review/SKILL.md) | 按目标读者试读，找出冗余、难以定位的条件和容易误解的步骤 |
| [personal-knowledge](skills/personal-knowledge/SKILL.md) | 只读查询本地知识、核对交接、按授权保存发现并补办遗漏 |

全新配置和同版重装可直接使用目标技能目录。脚本先预检全部技能。遇到同名异版或同名符号链接时保留目标并报错。复制中途失败时清理本次创建的技能目录。其他流程、CLI 和插件仍用上面的 Bash 入口安装。

### 升级已定制的本机配置

1. 核对已验证的远端提交和宿主实际加载的技能、指引路径。先在空目录试装四个技能，再用现有定制的隔离副本演练合并和回退。离线演练时，知识命令一律传隔离目录 `--root <绝对路径>`。
2. 真实写入前，保存需变更的技能及指引的路径、原存在状态、文件 SHA-256 和可恢复副本。把流程技能的改动逐项合入本机版本，在全局指引追加知识短入口。保留已有的归档、发布和工位版本登记规则，以及原有专用技能和链接。
3. 复读合并后的文件，用新会话核对宿主实际加载的版本、知识入口、角色查询、监工交接及原有指引。冲突或中断时记录已写文件、实际摘要和可用恢复点。
4. 回退时用快照恢复本机技能和全局指引，按原存在状态清除本次新增入口。保留原任务卡、业务回执和已核实的知识。获授权者可从有效条目重建派生索引。

全局指引可追加以下短入口。

> 涉及已有经验或任务接续时，读取当前宿主加载的 `personal-knowledge`。普通咨询只读查证。开发流程的接单、交付与补录按 `personal-dev-workflow` 执行，知识写入沿用原任务授权。

### 使用个人开发流程

技能加载后，说「走开发流程」即可启动完整分工。主会话负责调度，独立监工跟踪派单和交付证据。只需需求审查时，可单独指定这一阶段。

在 Codex 桌面端，可以把以下偏好保存在 `~/.codex/AGENTS.md` 中。调度沿用同一监工，返工回到原工作包聊天。

> 以后我说「走开发流程」，就为监工和各工作包新建侧栏独立聊天，按角色表分配模型和推理强度，允许调度在这些聊天里交接、跟进和安排返工。

文档负责人交审前先自查。独立复审人（`doc-review`）在同一次复审中检查**技术正确性**和**可读性**。调用方能否找到接入条件，联调人员能否看清变更，维护人员能否定位实现，都要用成品验证。两项均通过才确定实施计划。文档改动后，复审人重新核对新版。

也可以单独使用文档技能。

- 编写接口文档时，`technical-doc-templates` 默认生成 `<任务名>-api-contract.md`、`<任务名>-backend-implementation.md` 和 `<任务名>-api-quick-reference.html`。
- 说「用 `$personal-doc-review` 看看这份文档，现场人员能照着做吗？」即可只读审稿。需要改稿时直接说「精简这份操作说明，保留限制和失败处理」。

每个任务生成的 Markdown、HTML 和验收材料放在 `.tmp/<任务名>/`，由 Git 忽略。用户决定何时生成、保留哪些文件及如何发布。仓库内的文档更新集中在 README、AGENTS 等长期维护的说明。[本仓库约定](AGENTS.md)

普通咨询可用 `prepare` 查询当前项目的可见证据。完整流程用同一入口核对原卡和有效工作包，先交业务签回，再按授权记录发现或「无新增」。换聊沿用原监工、既有工作包和被验版本。单阶段沿用当前会话，按授权留候选。知识待补和业务阶段各有凭据。[知识接单与接续](skills/personal-dev-workflow/references/multi-session.md#knowledge-handoff)

实施计划确定后，先在项目的基准分支执行 `git pull --ff-only`，再开任务分支。提交正文写明改动原因、主要变化和已执行的验证。代码复查和离线验证通过后，推送任务分支，并用该远端提交作为部署依据。按项目约定的权限部署后，再进行联调和现场验收。

`graph-demo` 用于试跑并行汇合、返工和轨迹校验。试点覆盖隔离配置中的复制、初始化和本地状态流转。

## 按会话角色使用固定模型与推理级别

Codex 的内置会话配置由 [session-models.json](skills/personal-dev-workflow/references/session-models.json) 维护。

- `gpt-6.2-sol / medium` 对应 `dispatch`、`requirements`、`documentation`、`offline-test`、`deployment`。
- `gpt-6.2-sol / high` 对应 `implementation`。
- `gpt-6.2-astra / high` 对应 `supervisor`、`doc-review`、`code-review`、`integration`。

在本仓库根目录查询实施会话。使用已安装技能时，把脚本路径换成宿主实际加载的 `personal-dev-workflow` 目录下的同名脚本。

```bash
node skills/personal-dev-workflow/scripts/resolve-session-model.mjs implementation --host codex --project .
```

要为项目长期覆盖某个角色，在项目的 `.claude/flows/session-models.json` 添加该宿主和角色的完整组合。例如将 Codex 实施会话设为以下组合。其他宿主按相同结构配置各自支持的角色组合。

```json
{
  "codex": {
    "implementation": {
      "model": "gpt-6.2-astra",
      "reasoning_effort": "high"
    }
  }
}
```

单次任务明确指定的字段用 `--model` 或 `--reasoning-effort` 传入，剩余字段沿用角色固定值。确认宿主支持该组合后，用两个原生参数启动。已有会话先核对作用域和实际配置再接续。[角色与派单回执](skills/personal-dev-workflow/references/multi-session.md#派单与交接) · [流程调度](skills/flow-runner/SKILL.md#独立会话派单)

## 仓库结构

| 路径 | 说明 |
|---|---|
| `install.sh` | 安装 Node.js、Claude Code、skills、flows，并合并插件配置 |
| `scripts/install-workflow.mjs` | 把个人开发流程、技术文档模板、可读性审查和本地知识技能复制到指定目录 |
| `skills/` | Claude Code 与 Codex 共用技能，包含流程执行、代码审查、个人开发流程、技术文档模板、文档审查与本地知识 |
| `flows/` | 通用流程：`doc-first`、`lite`、`hotfix`、`dev-docs`、`ppt`，以及 v3 示例 `graph-demo`；含各流程的 `flow.yaml`、`policy.yaml`、阶段文档和项目模板；两个 agent 共用 |
| `editor/` | 可视化流程编辑器（本地 Node 服务 + 单页 HTML，无需构建、无外部依赖） |
| `examples/profile.yaml` | 项目级 git 动作档案示例 |
| `scripts/init-project.sh` | 把 profile、skillgate 策略和 `.gitignore` 条目写入目标项目 |
| `scripts/open-editor.sh` | 启动编辑器并自动打开浏览器 |
| `scripts/workspace.sh` | 创建 / 列出 / 删除工作区（缓存区） |
| `scripts/archive-retention.mjs` | 计算/执行归档保留策略；默认只报告，测试见同名 `.test.mjs` |
| `docs/glab-setup.md` | Gitee / GitLab / GitHub token、glab 安装与 `glab auth login` 完整说明 |
| `docs/editor-fields.md` | 编辑器所有字段的中文说明（由 `editor/fields.mjs` 生成） |

## Claude Code 与 Codex

- `install.sh` 会把同一份 skills 和 flows 复制到选中的 agent 目录：
  `~/.claude/skills`、`~/.codex/skills`、`~/.claude/flows`、`~/.codex/flows`。
- `flow-runner` 查找流程的顺序：项目 `.claude/flows/` → `$CLAUDE_CONFIG_DIR/flows/`（默认 `~/.claude/flows/`）→ `$CODEX_HOME/flows/`（默认 `~/.codex/flows/`）。
- Codex 的 skills 与 Claude 同格式（`SKILL.md` + `name`/`description`），复制过去即可用。
- 插件（`document-skills`、`ppt-master`）只配置 Claude Code；Codex 使用复制过去的 skills。
- 登录检查：Claude Code 自动检查 `claude` 可执行文件；Codex 使用 `codex login status`，未登录时提示 `codex login`。

## 字段说明

- 编辑器「字段说明」标签和所有悬浮提示都来自 `editor/fields.mjs`。
- 完整中文文档：`docs/editor-fields.md`，修改说明后运行 `npm run docs:fields` 重新生成。

## 工作区（缓存区）

编辑器所有写入都进工作区，发布仓库保持只读、干净：

- 位置：仓库内 `workspaces/<name>/`（已加入 `.gitignore`），可用 `AGENT_WORKFLOW_WORKSPACES` 改根目录。
- 结构：

  ```
  workspaces/<name>/
    skills/        # 新建 / 导入 / 从仓库复制的 skill
    flows/         # 修改或新建的流程（同名覆盖仓库流程）
    profile.yaml   # 未连接项目时保存的 profile
  ```

- 创建时会自动写入一份 `profile.yaml`（来自 `examples/profile.yaml`，含默认 flows、commit 规则和两级 MR 目标）。
- 仓库的 skills/flows 会直接出现在编辑器里（只读）；需要修改时保存或「复制到工作区」即可生成工作区覆盖版本。
- 编辑器左侧选择或新建工作区；未选择时仓库只读，不能保存流程或 skill。
- 命令行管理：

  ```bash
  ./scripts/workspace.sh new myws      # 创建
  ./scripts/workspace.sh list          # 列出
  ./scripts/workspace.sh path myws     # 打印路径
  ./scripts/workspace.sh remove myws   # 删除（交互确认）
  ```

- 仓库里的 skill 需要点「复制到工作区」后才能编辑。
- 安装时叠加工作区内容（先装仓库版本，再用工作区同名内容覆盖）：

  ```bash
  ./install.sh --workspace <name> --agents claude,codex --yes
  ```

## 项目选择流程

共享仓库提供全部流程，但不同项目适用的流程不同（`ppt`、`dev-docs` 只对特定项目有意义）。
项目通过 `.claude/flows/profile.yaml` 的 `flows` 决定启用哪些：

```yaml
flows: [doc-first, lite, hotfix]
```

- 列表存在：`flow-runner` 只提供这些流程；点名列表外的流程会停止并列出可用项。
- 不写或留空：使用所有已安装流程。
- 初始化项目时可以直接指定：`./scripts/init-project.sh <dir> doc-first,lite,hotfix`
- 编辑器「项目配置」里可以勾选。

## 流程与 git 动作怎么配合

流程只声明「哪里需要动作」：

```yaml
# flows/doc-first/flow.yaml
checkpoints: [stage_end, finish]
stages:
  - id: implement
    hooks: [stage_end]
  - id: archive
    hooks: [stage_end, finish]
```

项目决定「动作怎么做」：

```yaml
# <project>/.claude/flows/profile.yaml
bindings:
  implement: { stage_end: [commit, push] }
  archive:   { stage_end: [commit], finish: [push, mr] }
```

执行顺序：

```
阶段产物完成 → 检查 status → git-action commit → git-action push
            → skillgate phase <stage> → 下一阶段
archive 完成 → commit → skillgate check → push → 创建 MR
```

同一份 `flow.yaml` 在不同项目里可以有不同的提交、推送、MR 时机，不需要分叉流程定义。没有 `profile.yaml` 时所有槽位是 no-op，行为与旧版一致。

归档阶段还会读取 profile 的 `retention.archive` 清理过旧的历史 feature：默认保留最近 20 个以及 180 天内的记录（取并集），至少保留 5 个，`mode: ask`（删除前询问）。详见 [`flows/README.md`](flows/README.md) 的「归档保留策略」。

### 两级 MR 示例

`examples/profile.yaml` 演示了同一个项目里的两个 MR 目标：

```yaml
actions:
  mr:
    targets:
      - id: review            # 工作分支 -> origin/main，每次流程收尾都建
        head: current_branch
        base: origin/main
        when: always
      - id: sync-upstream     # origin/main -> upstream/main
        head: origin/main
        base: upstream/main
        when:
          any:
            - ahead_by: 30    # 领先 30 个提交
            - idle_days: 7    # 或主干安静 7 天
```

`git-action` 按 `targets` 顺序判定，每个目标独立幂等；没有可合并提交时始终 no-op。

## 图流程（v3）

`version: 3` 的流程用 `edges` 表达顺序，支持条件分支、fan-out/fan-in 和回环；v2 流程完全不受影响。

```yaml
version: 3
edges:
  - { from: brief, to: design }
  - { from: brief, to: research }
  - { from: design, to: tasks }
  - { from: research, to: tasks }
  - { from: review, to: verify, when: pass }
  - { from: review, to: fix, when: fail }
  - { from: fix, to: review, limit: 3 }
```

- `when`：`always`（默认）、`pass` / `fail`（按源阶段产物门禁结果）、`{ status: <value> }`（按产物 frontmatter）。
- `join`：`any`（默认，条件分支汇合）或 `all`（fan-out 汇合）。
- `limit`：边最多被穿越次数；每个环至少要有一条带 `limit` 的边。
- 执行：`flow-runner` 用 skill 自带的 `scripts/flow-state.mjs` 维护 `.skillgate/flow-state.json`，并写出 `<产物目录>/flow-trace.json`。
- 并发：宿主支持按任务设置两个启动参数时，可并发执行已获准委派的 ready 阶段；同一并发组的写集重叠时停止，git 动作由主 runner 串行执行。
- CI：v3 的 `policy.yaml` 不生成线性 `phases` gate，改用 `flow-trace` command gate；新项目运行 `./scripts/init-project.sh` 会安装 `.claude/flows/flow-trace-check.mjs`、`flow-graph.mjs` 和流程快照。

## 可视化编辑器

```bash
./scripts/open-editor.sh                              # 只编辑本仓库的流程
./scripts/open-editor.sh --project ~/projects/foo     # 同时编辑该项目的 profile
./scripts/open-editor.sh --project /path/with spaces/repo   # 含空格路径不用加引号
./scripts/open-editor.sh --port 5000 --no-open        # 指定端口、不自动开浏览器
```

项目路径仍需 `--project`；路径含空格时不用加引号，会被自动合并，也支持 `~`。

功能：

- 顶部流程图：v2 显示阶段名和线性走向，可拖动排序、悬停连线插入、悬停节点删除；v3 显示可编辑 DAG，拖动节点右侧端口连边、点击边设置 `pass` / `fail` / `status` 和回环上限、边上的「＋」插入节点；v2 可一键「转为图流程」。下方功能槽位卡片只负责配置 `type` / 引用 / 产物 / 状态 gate / 人工确认（v3 额外有汇合方式）。
- `type: skill` 的 `ref` 直接从仓库已有 skill 下拉选择；新增 skill 后立即出现在选项里。
- 为每个阶段勾选 hook（`stage_end` / `finish`）。
- 「阶段动作」矩阵：按 阶段 × hook 勾选 `commit` / `push` / `mr`，直接写入 profile 的 `bindings`。
- 每个阶段的 commit 类型。
- 「项目配置」：启用流程、远端、分支正则、commit 类型、禁止提交路径、MR 目标（`always` / 领先提交数 / 空闲天数）。
- 「Skills」：新建、导入文件夹、编辑、删除 skill；导入时会保留目录里的 `references/`、`scripts/` 等文件。所有写入都在当前工作区，仓库 skill 需先「复制到工作区」。
- 「字段说明」：每个字段的中文说明；鼠标移到任意字段标题上也会弹出同样的提示。
- 「高级」：只读预览 `flow.yaml`、`profile.yaml`、生成的 `policy.yaml`，用于检查或下载，不需要手改；测试命令直接在表单里填。
- 地址栏加 `#flow=doc-first` 可以直接定位到某个流程。
- 界面默认英文，右上角可切换中文；也可以用 `?lang=zh` / `?lang=en` 指定，选择会记在浏览器里。

新建或导入 skill 后，运行 `./install.sh --agents claude,codex --yes` 同步到 agent 目录。

保存规则：

- 「保存流程」写入本仓库 `flows/<name>/flow.yaml`。
- 「保存 profile」在连接项目后写入 `<project>/.claude/flows/profile.yaml`；未连接时写入 `examples/profile.yaml`。
- 保存会重写文件并丢掉原有注释；生成 `policy.yaml` 后请核对 `tests-pass` 等命令。

## 安装选项

```bash
./install.sh --agents claude,codex        # agent 多选
./install.sh --hosts gitlab,github        # 托管平台多选
./install.sh --workspace myws             # 叠加工作区 skills/flows
./install.sh --yes                        # 全部，自动确认依赖安装
./install.sh --no-input                   # 非交互：跳过缺失依赖，只复制文件
./install.sh --dry-run                    # 只打印操作
./install.sh --force                      # 覆盖已有 skills/flows，重装 CLI
./install.sh --link                       # 用符号链接代替复制，仓库改动立即生效
./install.sh --no-node                    # 跳过 Node.js
./install.sh --no-claude                  # 不安装 Claude Code
./install.sh --no-codex                   # 不安装 Codex
./install.sh --no-gitlab                  # 不安装/检查 glab
./install.sh --no-github                  # 不安装/检查 gh
./install.sh --no-gitee                   # 不显示 Gitee 指引
./install.sh --no-skills                  # 跳过 skills 复制
./install.sh --no-flows                   # 跳过流程复制
./install.sh --no-plugins                 # 跳过 Claude Code 插件配置
CLAUDE_CONFIG_DIR=/custom/dir CODEX_HOME=/custom/codex ./install.sh
```

agent：`claude`、`codex`；托管平台：`gitlab`、`github`、`gitee`。
其余组件（Node.js、skills、flows、插件）默认安装。

## 要求

- Node.js ≥ 18（`install.sh` 会尝试通过 brew 或 apt 安装）
- Claude Code（`install.sh` 会通过 npm 安装）
- Codex CLI（可选，`install.sh` 会通过 `npm install -g @openai/codex` 安装）
- `git`
- [`glab`](https://gitlab.com/gitlab-org/cli)（GitLab；`install.sh` 会尝试通过 brew / apt 安装并检查 `glab auth status`）
- [`gh`](https://cli.github.com/)（GitHub；`install.sh` 会尝试通过 brew / apt 安装并检查 `gh auth status`）
- [`gitee`](https://gitee.com/oschina/gitee-cli)（Gitee 官方 CLI；`install.sh` 会通过 npm 安装并检查 `gitee auth status`）
- token 与登录步骤见 [docs/glab-setup.md](docs/glab-setup.md)；对应平台可用 `--no-gitlab` / `--no-github` / `--no-gitee` 跳过
- 门禁依赖 [`@reneza/skillgate`](https://github.com/renezander030/skillgate)，由 `flow-runner` / `npx` 自动调用

## 常见问题

**没有 profile 会怎样？**
所有 hook 都是 no-op，流程只做阶段推进，不提交、不推送、不建 MR。

**保存后注释没了？**
编辑器用 YAML 解析/序列化，注释不保留。需要逐行注释的场景请直接手改 YAML；编辑器仍可打开读取。

**插件没有出现？**
首次安装后在 Claude Code 里运行 `/reload-skills` 或重启会话。
