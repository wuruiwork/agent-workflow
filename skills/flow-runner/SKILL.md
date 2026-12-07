---
name: flow-runner
description: >
  流程调度器。只负责选择流程、创建 feature 目录、安装/切换 skillgate 策略、按流程清单调度阶段、
  按项目 profile 在阶段边界调用 git-action 执行提交/推送/MR，并调用 skillgate 推进 phase；
  不写 brief/设计/任务内容，不写代码、不审查、不验证、不自己拼 git 命令。
  当用户要求“走文档先行流程”“按流程做”“启动/继续 doc-first”，或需要把多个 skill 串成流程时使用；
  小型项目/小改动走 lite（plan-code），线上缺陷走 hotfix，Word/PDF 开发文档走 dev-docs，项目 PPT 走 ppt。
  普通单文件修改、只想单独跑某个阶段（直接用对应 skill）时不要使用。
---
# 流程调度器（flow-runner）

## 职责边界

**只负责：**
- 根据用户意图选择流程（`<flows>/<flow>/flow.yaml`，解析规则见「流程目录解析」）。
- 创建 feature 目录和 `current` 符号链接。
- 把流程的 skillgate 策略安装为项目的 `.skillgate/done.yaml`（或按用户确认切换）。
- 按 flow.yaml 顺序调度阶段：`type: doc` 读取阶段文档，`type: skill` 调用对应 skill。
- 按 flow.yaml 的 `hooks` 和项目 profile 的 `bindings` 调用 `git-action` 执行阶段动作。
- 在每个阶段结束后调用 `skillgate phase <刚完成的阶段>`，由 skillgate 判定能否推进。
- 停止在人工确认点，向用户报告状态。

**不负责：**
- 不写 brief、设计、任务清单、审查报告、验证报告。
- 不写代码、不跑测试、不做代码审查、不归档。
- 不自己执行 git 命令；提交、推送、创建 MR 只能经 `git-action` 按项目 profile 执行。
- 不手动修改 `.skillgate/phase` 或 `.skillgate/done.yaml` 来让门禁通过。
- 不替代阶段 skill 的职责和模板。

## 输入

- 流程名（如 `doc-first`）或自然语言需求。
- 当前项目根目录（git 仓库）。
- 可选 feature slug；未提供时按 `YYYY-MM-DD-<kebab-name>` 生成。

## 前置条件

- 当前目录是 git 仓库。
- Node.js ≥18，可用 `npx`。
- 项目有或允许创建 `.skillgate/done.yaml`。
- 流程目录存在：按「流程目录解析」能找到 `<flow>/flow.yaml`。
- 可选：项目 `.claude/flows/profile.yaml` 定义启用的流程（`flows`）、git 动作与阶段绑定；不存在时所有槽位 no-op。
- `dev-docs` 需要官方 `docx` skill 和 `soffice`；`ppt` 需要 `ppt-master` skill、`soffice`、`pdftoppm`。

## 流程目录解析

按以下顺序查找流程目录，命中即用；下文 `<flows>/<flow>/` 均指这个结果：

1. 项目内 `.claude/flows/<flow>/`（项目覆盖）
2. `$CLAUDE_CONFIG_DIR/flows/<flow>/`（默认 `~/.claude/flows/<flow>/`）
3. `$CODEX_HOME/flows/<flow>/`（默认 `~/.codex/flows/<flow>/`）

`install.sh` 会把同一份流程同时装到选中的 agent 目录；项目覆盖仍然是最高优先级。

## 项目启用的流程

不同项目适用的流程不同（例如 `ppt`、`dev-docs` 只对特定项目有意义），由项目自己决定启用哪些：

```yaml
# <project>/.claude/flows/profile.yaml
flows: [doc-first, hotfix]
```

- 列表存在：只能选择列表内的流程；用户点名列表外的流程时停止，列出已启用流程，不自动启用。
- 列表不存在或为空：可选用所有已安装流程（向后兼容）。
- 列表里的流程找不到对应目录：报告缺失，不自动安装；由用户决定是否更新 agent-workflow。

## 启动

1. **选流程**
   - 先读取项目 `.claude/flows/profile.yaml` 的 `flows`，把可选流程限制在启用列表内（规则见「项目启用的流程」）。
   - `$ARGUMENTS` 以流程名开头时直接用该流程；不在启用列表内则停止并列出可用流程。
   - 否则根据请求判断：
     - 单模块、预计 ≤3 个文件、不需要独立的 brief/design/tasks → `lite`（plan-code 负责设计 + 实现，设计需用户确认）。
     - 跨模块、需要分阶段确认 → `doc-first`。
     - 线上缺陷、需要先复现定位 → `hotfix`。
     - 需要交付 Word/PDF 开发文档 → `dev-docs`（官方 docx skill + LibreOffice）。
     - 需要项目演示文稿/PPT → `ppt`（ppt-master skill）。
     - 需要条件分支 / 并发 / 回环 → 项目提供的 v3 图流程（如 `graph-demo`；是否可用以项目 `profile.flows` 为准）。
   - 无法判断时只问一个问题：“走哪条流程：doc-first、lite、hotfix、dev-docs、ppt，还是项目里的某个 v3 图流程？”
   - 当前仓库同时只允许一个活跃流程；切换前必须得到用户确认。

2. **建 feature 目录**

   以 flow.yaml 的 `artifacts` 为准。例如 doc-first 的 `artifacts: docs/specs/current`：

   ```bash
   mkdir -p docs/specs/<feature>
   ln -sfn <feature> docs/specs/current
   ```

   hotfix 同样使用 `docs/specs/current`。产物必须在 git 跟踪范围内，CI 才能校验；不要放进 `.tmp` 或被 `.gitignore` 忽略。

3. **安装策略**
   - `.skillgate/done.yaml` 不存在：复制 `<flows>/<flow>/policy.yaml`。
   - 已存在且与目标策略不同：先判断是否包含项目自有 gate（文档治理、git 规范等）。有自有 gate 时**合并**流程 gate，保留原有 id 和内容，不要整文件覆盖；没有自有 gate 时才展示差异并询问是否切换。
   - 复制或合并后检查 `tests-pass`：如果还是模板里的 TODO 占位命令，询问用户项目的测试命令并替换；不要保留必然失败的占位。
   - 不得为了让某个门禁通过而删改策略内容。

4. **查看状态**
   - 先读取 flow.yaml 的 `version`。
   - `version < 3`：按下面的 v2 单链逻辑执行。

     ```bash
     npx --yes @reneza/skillgate@0.16.0 phase
     ```

     `.skillgate/phase` 记录的是**最近完成的阶段**；没有该文件表示还未完成任何阶段，从 flow.yaml 的第一个 stage 开始。
   - `version >= 3`：不要用 `skillgate phase`，改用「执行循环（v3 图流程）」里的 `flow-state status`。

## 执行循环（v2 单链）

> `version >= 3` 的流程不要使用本节，改用「执行循环（v3 图流程）」。

1. 确定待执行阶段：`cat .skillgate/phase` 得到最近完成的阶段；flow.yaml 中它的下一个 stage 就是当前要做的阶段。没有 marker 时从第一个 stage 开始。
2. 在 flow.yaml 中找到该 stage。
3. 执行：
   - `type: doc`：读取 `<flows>/<flow>/<ref>`，按文档执行。
   - `type: skill`：调用 `ref` 对应的 skill（Claude Code 用 `Skill` 工具；Codex 读取并执行该 skill 的 `SKILL.md`）。
     - 该阶段 `approval: true` 时，先读产物当前 `status`，按「审批阶段的两遍执行」决定本次是设计轮还是实现轮。
     - `df-implement` 或已有任务卡的阶段按「按任务执行阶段」逐项调度。需要独立会话时按「独立会话派单」启动。
   - 调用 `plan-code` 时，要求它把设计文档写到 `docs/specs/current/00-plan.md`；设计轮传 `PLAN_ROUND=design` 并要求 `status: draft`，实现轮传 `PLAN_ROUND=implement` 并要求完成后 `status: implemented`。如果它写到 `.tmp`，复制到目标路径。
4. 阶段产物完成后的处理：
   - 检查产物路径和 frontmatter 状态。
   - `approval: true` 的 `type: doc` 阶段：产物为草案时停止并询问用户；用户确认后只把 frontmatter `status` 改为 `approved`，不改正文。
   - `approval: true` 的 `type: skill` 阶段：设计轮产物为 `draft` 时停止并询问用户，不执行钩子、不推进 phase；用户确认后只把 `status` 改为 `approved`，立即重新进入同一阶段执行实现轮。
   - 实现轮产物达到阶段门禁，并核对相关独立会话的配置回执及异常处置后，才继续执行钩子和 `skillgate phase`。
5. 执行阶段钩子：
   - 读取项目 `.claude/flows/profile.yaml`（`profile.local.yaml` 覆盖本机差异）；不存在时跳过本步骤，行为与旧版一致。
   - 取 flow.yaml 中该 stage 的 `hooks`；每个 hook 必须是 flow.yaml 顶层 `checkpoints` 声明过的值。
   - 对每个 hook，在 profile 的 `bindings.<stage>.<hook>` 取动作列表，按顺序对每个动作调用 `Skill(git-action)`，传入 `ACTION`、`STAGE`、`FLOW`、`FEATURE`。
   - 任一动作失败：原样报告并停在当前阶段，不推进 phase、不自动重试、不跳过。
   - 没有 profile、没有绑定或动作为空：no-op，继续。
6. 标记该阶段完成：

   ```bash
   npx --yes @reneza/skillgate@0.16.0 phase <刚完成的-stage-id>
   ```

   注意：参数是**刚完成的阶段**，不是下一个阶段。skillgate 会重新校验该阶段及其之前所有阶段的门禁。
   - exit 0：进入 flow.yaml 的下一个阶段。
   - exit 2：报告缺失的门禁，停在当前阶段；不得手动写 `.skillgate/phase`。
7. 最后一个阶段（archive）完成后：

   ```bash
   npx --yes @reneza/skillgate@0.16.0 check
   ```

   全部通过后执行该 stage 的 `finish` 钩子（典型绑定是 push + mr）；没有绑定则提示用户可以 `git push`。push 时由 hook / CI 再次校验。

### 按任务执行阶段

- `df-implement` 读取已批准的 `20-tasks.md`，选出依赖已满足的具体任务 ID 并传给阶段 skill。根据每项任务的状态、配置和回执逐项调度，达到实现阶段的完成条件后汇总并推进。返工按审查指出的任务 ID 执行。`plan-code` 实现轮按已批准的 `00-plan.md` 区分普通实现步骤和独立会话项，后者同样传具体会话 ID。委派时一并传入本次尝试编号和可写范围，返回后由阶段负责人汇总。
- 普通单会话步骤继续在当前会话调用 skill。独立会话按各卡的生效范围和组合启动，同一阶段已分配不同组合的任务须在不同会话执行。任务有明确配置要求时，接续已有会话前须用宿主证据核对配置，并确认该会话可承担此任务。阶段仍由主 runner 推进。
- 同一阶段内共享任务清单或实现记录的任务按依赖顺序串行执行。恢复时先核对任务状态、会话和已有回执。运行中的任务等待或接续原会话，已完成工作只接续验收及后续动作。必保配置有未决项时暂缓受影响的验收，其余独立工作可继续。

### 独立会话派单

按主要职责确定角色。调度、需求、文档、独立文档复审分别用 `dispatch`、`requirements`、`documentation`、`doc-review`。实施或返工、独立代码复查、离线验证分别用 `implementation`、`code-review`、`offline-test`。环境部署用 `deployment`，联调与现场验收用 `integration`。只有新建调度会话时才读取并应用 `dispatch`，当前 runner 会话配置继续沿用。

1. **按角色查表。** 从已批准的任务、会话项或明确的阶段委派生成稳定的任务 ID 和写入范围。写明角色 ID、生效范围和用户明确指定的字段，普通派单记录查表结果与来源。已有任务卡和会话以已核对的配置和尝试接续。
   - 从宿主实际发现的 `personal-dev-workflow` 技能目录，或工作流仓库的 `skills/personal-dev-workflow` 中找 `scripts/resolve-session-model.mjs` 与 `references/session-models.json`。项目覆盖目录缺这两个文件时转向已安装技能或仓库源。
   - 运行 `node "<技能目录>/scripts/resolve-session-model.mjs" <role> --host <实际宿主> --project "<项目根目录>"`，按需传入用户明确指定的 `--model <ID>` 和 `--reasoning-effort <level>`，其余字段直接用角色固定值。项目的 `.claude/flows/session-models.json` 可覆盖宿主与角色的完整组合。若仅安装相应业务技能，仍可从项目表取该宿主角色的组合后逐项应用用户指定值，或沿用已知角色已明确指定的完整配置。缺值、未知角色、配置错误或宿主无法使用该组合时记录并暂停该项派单。
2. **提交原生参数。** 在已有授权、依赖和阶段门禁满足后，确认宿主启动工具能同时显式设置两项参数。缺任一设置能力时暂停该项派单并记录限制。调用前追加尝试编号和请求，在原生调用中传入所选组合，随后记录提交参数、调用证据、会话标识或启动结果。工具拒绝或失败时保留错误，结果不明时先核查是否已有会话。恢复同一会话沿用其尝试。改派或换配置时重新检查目标宿主，追加尝试并关联前次及原因，移交剩余工作和已有证据。
3. **记录回执。** 调度将任务 ID、尝试编号、会话标识、请求值及宿主可信运行元数据中的实际值写回任务记录。各字段无证据时记 `未知`。两项相等且均有证据记 `一致`。任何已知项不同记 `不符`，附请求和实际值，评估影响后重派或按已获授权的例外接续。缺证据且未发现差异记 `不可核实`，确认未启动记 `未启动`。调用参数和执行者自述不能单独证明实际值。保留产物、自检等业务回执，必保配置须经核实或明确处置后才能验收。

### 审批阶段的两遍执行

`approval: true` 的 `type: skill` 阶段用两遍执行同一个阶段；`.skillgate/phase` 只在实现轮完成后推进。

| 轮次 | 判断依据 | 传给 skill | 产物状态 | runner 行为 |
|---|---|---|---|---|
| 设计轮 | 产物不存在，或 `status: draft` 且用户尚未确认 | `PLAN_ROUND=design`：只出设计，不写代码 | `draft` | 展示设计、请求用户确认；不执行 `task_end` / `stage_end`，不推进 phase |
| 实现轮 | `status: approved`（或用户本轮明确确认） | `PLAN_ROUND=implement`：按已确认文档实现 | `implemented` | 检查产物后执行阶段钩子，再 `skillgate phase <stage>` |

- 用户确认时，runner 只修改 frontmatter 的 `status: draft` → `approved`，不改正文；随后重入同一阶段。
- 恢复会话时按产物状态续跑：`draft` → 先问用户是否确认；`approved` → 进入实现轮，接续剩余工作；`implemented` → 先按计划逐项核对独立会话的配置回执。已知不符须记录重派结果或获准的例外，必保配置核实或明确处置后才继续阶段钩子和 `phase`。使用已有产物和自检证据，避免重复实现。
- 设计轮禁止写功能代码；实现轮要求 `status` 已为 `approved`，否则退回设计轮等待确认。
- 未声明 `approval: true` 的 `type: skill` 阶段保持一遍执行。

### 归档清理

`archive` 阶段必须执行阶段文档中的「清理」清单：清理本 feature 和 `.tmp/` 下的临时文件、重复草稿、旧版本与构建/导出中间产物；保留流程产物、`INDEX`、被 README/AGENTS/docs/ 引用的文件和最终交付物。删除 tracked 文件前先列出路径和原因并等用户确认（`mode: auto` 除外，见「归档保留策略」）；未确认时保留，不阻塞归档。清理后重新执行 `skillgate check`；因删除导致门禁失败时恢复文件并报告，不得绕过门禁。清理结果写入归档完成输出，并在 `stage_end` 提交中体现（如有删除）。不得以清理为由删除流程产物或改写归档结论。

### 归档保留策略

归档清理完成后，按项目 profile 的 `retention.archive` 处理历史 feature；字段缺省时使用默认值。

```yaml
retention:
  archive:
    keep_latest: 20   # 至少保留最近 N 个已归档 feature
    keep_days: 180    # 至少保留最近 N 天内归档的 feature
    min_keep: 5       # 无论如何至少保留 N 个
    mode: ask         # ask | report | auto
```

- 作用范围：flow.yaml 的 `archive` 目录（如 `docs/specs`、`docs/deliverables`、`presentations`），不含 `current` 符号链接和 INDEX 文件。
- 候选必须同时满足：目录已被 git 跟踪且工作区干净（无未提交/未跟踪文件）；`00-*.md` 主文档 frontmatter 有 `archived: YYYY-MM-DD`（找不到时扫描目录内其他 `.md`）；不是 `current` 指向的 feature；不在最近 `keep_latest` 个已归档 feature 中；归档日期早于 `keep_days` 天；未被 README.md、AGENTS.md 或 `docs/`（不含归档目录和 INDEX）引用。
- 永不清理：`current` 指向的 feature、未归档 feature、缺少 `archived` 字段的 feature、工作区不干净的 feature、保留数量低于 `min_keep` 时、用途不明确或无法确认是否必要的文件。缺少 `archived` 时先补归档字段，不要猜测。
- `mode`：
  - `report`：只列出候选，不删除。
  - `ask`（默认）：列出候选路径、归档日期和原因，等用户确认后删除。
  - `auto`：项目显式启用后自动删除候选；删除前仍打印清单。
- INDEX：删除前必须存在 `INDEX.md`，且每个候选都能在 INDEX 找到对应行；缺失时拒绝删除并报告。不删除行；把状态改为 `purged`，保留原归档日期，并在摘要后追加 `（docs 已于 YYYY-MM-DD 清理）`。
- 删除后运行 `skillgate check`；失败时用 `git restore` 恢复被删目录并报告，不得绕过门禁。
- 完成输出记录：保留数量、清理数量、跳过数量及原因。
- agent-workflow 仓库内可用 `node scripts/archive-retention.mjs --project <dir> --flow <flow>` 预演候选；目标项目没有该脚本时按本节规则手工执行。

## 执行循环（v3 图流程）

`version: 3` 的流程以 `edges` 为唯一顺序来源，可能包含条件分支、fan-out/fan-in 和回环。runner 不自己推算图，统一调用本 skill 自带的 `scripts/flow-state.mjs`。

### 状态脚本与文件

- 脚本：`<本 skill 目录>/scripts/flow-state.mjs`（Claude Code 安装后通常是 `~/.claude/skills/flow-runner/scripts/flow-state.mjs`；Codex 在 `~/.codex/skills/...`）。
- 本地状态：`.skillgate/flow-state.json`（不提交）。
- 执行轨迹：`<flow.artifacts>/flow-trace.json`（提交，供 CI 校验）。
- 由状态脚本写入这两个文件。用 `status` 查询当前状态，可读取执行轨迹核对历史访问。不要手改文件，也不要用 `skillgate phase` 推进 v3 流程。
- 常用命令（`<flow.yaml>` 是按「流程目录解析」找到的文件，`<project>` 是项目根目录）：

  ```bash
  node <skill>/scripts/flow-state.mjs status   --flow <flow.yaml> --project <project>
  node <skill>/scripts/flow-state.mjs start    --flow <flow.yaml> --project <project> --stage <id>
  node <skill>/scripts/flow-state.mjs complete --flow <flow.yaml> --project <project> \
    --stage <id> --outcome pass|fail --changed <path1,path2> [--parallel-group <group>]
  ```

  所有命令输出 JSON；`status` 返回 `ready` / `active` / `finished` / `visits`。

### 执行循环

1. **读取状态**
   - 运行 `status`。没有状态文件时会自动初始化。
   - 将 `ready` 视作待启动，`active` 视作已执行 `start`、待接续或待完成。用阶段 ID 和本次访问序号（`visits[<stage>] + 1`，未访问过从 1 算）关联调度记录。任务清单尚不存在时，可在项目约定的当前 feature 工作记录中先建阶段委派卡。调度记录由主 runner 维护。
   - 根据 `flow-trace.json` 的 `events`（`stage`、`visit`、`outcome`）及派单尝试与钩子记录核对已完成访问的 `stage_end`，用 `status` 的 `ready`、`active` 与 `visits` 定位当前访问。回边清除 `completed` 标记后，已完成的访问仍沿用轨迹中的业务结果。依第 6 步补齐确认尚未执行的钩子，再派发依赖该访问的下游阶段。
   - `finished: true`：处理完尚待执行的阶段钩子后进入第 8 步。
   - `ready` 为空且 `active` 为空但未结束：报告卡住（通常是图结构或门禁问题），停止。

2. **决定执行方式**
   - 先按第 4 步接续 `active`，并保留仍在运行的会话与写入范围。只有与它们独立的 `ready` 工作可以先推进。
   - `approval: true` 的阶段由主 agent 串行执行；多个阶段同时 ready 时优先处理审批阶段。
   - 有多个非审批的 ready 阶段时，在获准委派且宿主支持两项原生设置的前提下，按并发组执行。默认最多 4 个（可用环境变量 `FLOW_MAX_PARALLEL` 调整）。每项委派按「独立会话派单」单独检查，确认配置后才进入本次组及 `start`。配置未就绪的委派保留 `ready`，记录阻塞并继续独立工作。
   - 无独立委派或特定配置要求的阶段可在主会话串行执行，包括仅有单个 ready 阶段或宿主没有子 agent 能力的情况。`implement`、`fix` 等有任务卡的阶段按「按任务执行阶段」处理，阶段的图状态仍由主 runner 维护。

3. **回环重入**
   - `ready` 且 `visits[<stage>] > 0` 表示回边重新激活。启动本轮前只把本阶段产物的 frontmatter `status` 重置为 `draft` 一次，在本次访问记录中标记并报告。已 `active` 的同一轮保留现有成果和审批状态。需要换会话时重新检查配置，关联前一次派单。
   - `approval: true` 的文档阶段保持 `active`，直到产物获准。需审批的 skill 按「审批阶段的两遍执行」处理，实现轮达到门禁后才调用 `complete`。

4. **执行阶段**
   - 仅对要执行的 `ready` 阶段调用一次 `start --stage <id>`，成功后才执行阶段或调用宿主启动 worker。`start` 报错时停止该阶段并重新读取图状态核对此次转换；依状态接续，避免重复 `start`。
   - 对 `active` 阶段直接查已有访问记录、宿主会话和回执。运行中则等待或接续同一会话，已返回结果则用同一次回执继续后续检查。主会话执行到审批点时按当前产物状态恢复。记录缺失或启动结果不明时，先核对会话及业务产物；前次是否已启动或完成仍不明时保持阻塞。
   - worker 调用失败时记录启动问题和尝试，阶段保持 `active`。启动结果不明时先确定原会话是否存在。确认未启动、或原会话已停止且无可用结果时，按派单规则追加尝试，从已核对的剩余工作接续同一轮，保持 `active`，不再次 `start`。启动失败、失联和配置回执异常都不能作为业务 `fail` 传给 `complete`。
   - `type: doc`：读取 `<flows>/<flow>/<ref>`，按文档执行。
   - `type: skill`：调用 `ref` 对应的 skill，传入该阶段声明的产物路径；子 agent 场景下让它读取并执行对应 `SKILL.md`。以 `graph-demo` 为例，设计和任务清单分别达到 `done` 与 `approved` 方可实现，返工从 `35-review.md` 取需退回的具体任务，并将本轮实现记录写到 `36-fix.md` 供阶段门禁核对。
   - 子 agent 的边界（必须在 prompt 里写明）：
     - 只做本阶段工作，只写本阶段产物和必要文件；
     - 不写 `.skillgate/flow-state.json`、不写 `flow-trace.json`、不跑 git、不修改其他阶段产物；
     - 不执行 `task_end` 钩子；如果阶段 skill 需要中间提交，让它返回已完成的 task 和路径列表，由主 runner 在整组结束后串行调用 `git-action`（`PARTIAL_SCOPE: true`）；
     - 返回 JSON：`{ taskId, attemptId, outcome, changedPaths, artifactStatus, taskEnds, error }`，可附宿主运行证据的位置。`outcome` 以实际业务产物为依据，调度另行记录会话标识及配置核对结果。
   - 任一 worker 返回即保存业务回执和改动路径，恢复时直接读取。同一并发组内检查写集重叠：两个阶段报告了相同路径 → 立即停止，报告路径并要求用户改为串行或拆分阶段。不要带着重叠写集继续提交。

5. **记录结果**
   - 并发组要等整组拿到有效业务回执并检查写集后再处理，按阶段声明顺序逐个调用 `complete`。本轮若有派单阻塞，保留其余会话的已到回执，恢复后继续使用。恢复时查 `status` 和本次访问记录，只为已有有效业务结果且必保配置已核实或明确处置的 `active` 阶段调用 `complete`。
   - `complete` 会自行校验产物门禁：声明 `pass` 必须真的达到 gate，声明 `fail` 必须确实未达到。失败就停止，不要改参数重试。
   - 调用 `complete` 前在本次访问记录中保存业务结果、改动路径和待执行钩子。`--changed` 传入该阶段实际改动的路径（子 agent 返回值）；并发组用同一个 `--parallel-group` 标记，便于轨迹审计。
   - `complete` 返回新的 `ready` / `finished`；出现错误时原样报告并停止。

6. **执行阶段钩子**
   - 只对 `outcome: pass` 的阶段执行 `stage_end` 钩子；`fail` 只用于走条件边或停止，不提交失败产物。
   - 同一并发组的钩子等整组结束后由主 runner **串行**执行，避免并发 commit/push。
   - 调用 `git-action` 时传 `PARTIAL_SCOPE: true` 和 `SCOPE`：本阶段 `changedPaths` + 本阶段产物 + 结束时的 `flow-trace.json`。
   - 每个钩子调用前登记动作，返回后保存结果和执行证据。恢复时按本次访问的记录和 git 动作证据确认结果，只补执行已确认尚未执行的钩子。证据不足时暂停受影响的下游，已完成的阶段和动作沿用已有结果。
   - 如果流程刚结束、`complete` 返回 `finished: true`，但该阶段没有 commit 绑定：报告「flow-trace.json 尚未提交」，不要静默结束。

7. **继续**
   - 重新运行 `status`，按当前 `ready` 与 `active` 继续第 2 步。

8. **结束**
   - 运行 `npx --yes @reneza/skillgate@0.16.0 check`；未通过就停止并报告。
   - 对每个已完成的终点阶段执行一次 `finish` 钩子（按阶段声明顺序，串行）；没有绑定则提示用户可以 `git push`。
   - 恢复时核对终点钩子记录和已执行动作的证据，从尚未完成的动作接续。
   - 报告 `flow-trace.json` 路径和轨迹事件数；如果它没有被提交，明确列为未完成项。

### v3 门禁说明

- 阶段门禁由 `flow-state complete` 在本地校验，`flow-trace` 的 CI gate 在提交后重放轨迹；不再用 `skillgate phase` 的线性 marker。
- `.skillgate/done.yaml` 仍保留每个阶段的产物 gate、`tests-pass` 和 `archive-indexed`；v3 不生成线性 `phases` gate。
- 终端阶段必须以 `pass` 结束；`fail` 的终点会报错。

## doc-first 阶段表

| 阶段 | 类型 | 执行 | 产物 | 推进条件 |
|---|---|---|---|---|
| brief | doc | `stages/brief.md` | `00-brief.md` | `status: approved` |
| design | doc | `stages/design.md` | `10-design.md` | `status: approved` |
| tasks | doc | `stages/tasks.md` | `20-tasks.md` | `status: approved` |
| implement | skill | `df-implement` | `30-impl.md` | `status: done` |
| review | skill | `code-review` | `35-review.md` | `status: pass` |
| verify | skill | `df-verify` | `40-verify.md` | `status: pass` + 测试命令通过 |
| archive | doc | `stages/archive.md` | `docs/specs/<feature>/` | 归档完成 |

lite 流程（小型项目/小改动）：

| 阶段 | 类型 | 执行 | 产物 | 推进条件 |
|---|---|---|---|---|
| plan | skill | `plan-code`（设计轮 → 用户确认 → 实现轮） | `00-plan.md` | 确认后 `status: implemented` |
| verify | doc | `stages/verify.md` | `40-verify.md` | `status: pass` + 测试命令通过 |
| archive | doc | `stages/archive.md` | `docs/specs/<feature>/` | 归档完成 |

plan 阶段 `approval: true`：设计轮产物为 `draft` 时停在用户确认点；确认后把状态改为 `approved` 并重入同一阶段实现，直到 `implemented` 才执行阶段钩子和 `skillgate phase plan`。

hotfix 流程见 `<flows>/hotfix/flow.yaml`：reproduce → tasks → implement → verify → archive，阶段数量和 doc-first 不同，复用 `df-implement` 和 `df-verify`。

dev-docs 流程（Word/PDF 开发文档）：

| 阶段 | 类型 | 执行 | 产物 | 推进条件 |
|---|---|---|---|---|
| brief | doc | `stages/brief.md` | `00-brief.md` | `status: approved` |
| draft | doc | `stages/draft.md` | `10-draft.md` | `status: approved` |
| review | doc | `stages/review.md` | `20-review.md` | `status: pass` |
| build | doc | `stages/build.md`（调用 `docx`） | `30-doc.docx` | 文件存在 |
| export | doc | `stages/export.md`（LibreOffice） | `40-doc.pdf` | 文件存在 |
| archive | doc | `stages/archive.md` | `docs/deliverables/<feature>/` | 归档完成 |

ppt 流程（设计感更强的 .pptx）：

| 阶段 | 类型 | 执行 | 产物 | 推进条件 |
|---|---|---|---|---|
| brief | doc | `stages/brief.md` | `00-brief.md` | `status: approved` |
| outline | doc | `stages/outline.md` | `10-outline.md` | `status: approved` |
| content | doc | `stages/content.md` | `20-content.md` | `status: done` |
| design | doc | `stages/design.md` | `30-design.md` | `status: approved` |
| build | doc | `stages/build.md`（调用 `ppt-master`） | `40-deck.pptx` | 文件存在 |
| review | doc | `stages/review.md` | `50-review.md` | `status: pass` |
| export | doc | `stages/export.md` | `60-deck.pdf` | 文件存在 |
| archive | doc | `stages/archive.md` | `presentations/<feature>/` | 归档完成 |

所有流程的阶段都可带 `hooks` 槽位，实际执行什么由项目 `.claude/flows/profile.yaml` 的 `bindings` 决定。同一份 flow.yaml 在不同项目里可以有不同（或没有）的提交、推送、MR 时机，不需要分叉流程定义。

## 强制规则

1. **不改状态**：v2 的 `.skillgate/phase` 只能由 `skillgate phase` 写；v3 的 `.skillgate/flow-state.json` 和 `flow-trace.json` 只能由 `flow-state` 脚本写；`.skillgate/done.yaml` 只能由用户确认后切换。
2. **不跳阶段**：v2 的 `skillgate phase` 失败就是失败；v3 的 `flow-state complete` 失败就是失败；都不允许绕过或手改状态文件。
3. **不越权**：`type: skill` 阶段把工作交给对应 skill；不要在本 skill 里重写它的步骤。
4. **不自己执行 git**：runner 不拼 `git add` / `git commit` / `git push`；提交、推送、MR 只能调用 `git-action`，且必须由 profile 绑定驱动。没有 profile 时只提示用户，不替代执行。
5. **人工确认**：brief、design、tasks 三个阶段必须等用户确认后才能改 `approved`；`approval: true` 的 skill 阶段必须先完成设计轮并等待用户确认，才能进入实现轮。
6. **单一活跃 feature**：`current` 符号链接指向当前 feature；切换 feature 前确认旧 feature 已归档或明确暂停。
7. **策略可审计**：切换流程时保留原 `.skillgate/done.yaml` 的 diff，必要时提交到分支。
8. **钩子不改门禁**：`git-action` 成功不等于门禁通过，失败也不能被忽略；钩子只执行动作，不能替代 `skillgate phase`（v2）或 `flow-state complete`（v3）。
9. **钩子顺序固定**：先完成产物门禁检查（v3 的 `complete` 会同时校验并推进状态），再执行 `stage_end` 动作；v2 最后调用 `skillgate phase`；`finish` 动作只在全部门禁通过后执行。
10. **归档清理与保留**：`archive` 阶段必须按阶段文档执行清理，并遵守 `retention.archive`；只删除临时/冗余文件或符合保留策略的历史 feature。删除 tracked 文件前必须让用户确认（`mode: auto` 除外），不得删除流程产物或改写归档结论。
11. **并发不越过门禁**：v3 并发组必须等整组返回、检查写集重叠、逐个 `flow-state complete`，再由主 runner 串行执行钩子；子 agent 不得写状态文件、不得跑 git。

## 完成输出

- 当前流程与 feature；v3 流程注明 `version: 3` 和当前 `ready` / `active` / `visits`。
- 当前阶段与状态。
- 产物路径与状态。
- skillgate 门禁结果（通过/缺失）；v3 的 `flow-trace.json` 路径、事件数、是否已提交。
- git 动作结果：commit sha、推送目标、MR 链接，或 no-op 原因。
- 并发执行结果（如有）：并行组、各阶段 outcome、写集是否重叠。
- 下一步：继续某阶段、等待用户确认、或 `git push`。
- 风险与未决项。
