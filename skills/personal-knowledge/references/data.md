# 本机知识数据

以 `node <技能目录>/scripts/kb.mjs --help` 查看七个命令。参数路径用引号传递。stdout 为一个 JSON 对象，包含 `status`、`data` 和 `issues[]`。退出码 0 表示完成，1 表示操作错误，2 表示输入无效，3 表示待核或待补。单条理由给出 `code`、`message` 及可提供的 `ref`。

## 项目与原卡

`register` 创建 `registry/projects/<id>.json`，字段为 `id, roots[], subscriptions[], tasks[]`。仓库项保留 `{worktree, gitCommonDir}`。同一项目可登记多个工作树。获授权的卡维护者追加任务指针，绑定 `taskId, card, cardRoot, versions, authorization`。其中 `versions` 记录需求、文档、计划版本 ID，已形成的版本均须填入。路径均为绝对路径。

 `FileRef` 由 `path` 和原文件字节的 64 位小写 `sha256` 组成。任务授权引用卡所在 `.tmp/<任务ID>/` 下的记录。任务授权正文提供项目 ID、任务 ID、原卡和承载根，并明确允许的组件根、证据根以及增量和候选写权限。对应本次真实批准记录填写，保留原始授权依据供人工复读。合成示例中的尖括号在使用时换成实际绝对路径。

```json
{
  "projectId": "example",
  "taskId": "task-01",
  "card": "</workflow/.tmp/task-01/dispatch.json>",
  "cardRoot": "</workflow>",
  "roots": ["</workflow>", "</product>"],
  "evidenceRoots": ["</workflow/.tmp/task-01>", "</product>"],
  "capture": true,
  "candidate": true
}
```

为既有卡追加 `knowledge`，保留原有任务、会话和签回字段。完整流程用 `schema: 1, mode: "workflow"`，绑定 `taskId, projectId, cardRoot`。各组件填 `{id, worktree, gitCommonDir, commit}`，Git 提交用完整哈希。显式非 Git 组件的后两项填 null。 `versions` 含 `requirements`、已形成的 `docs` 和 `plan`，各项含 `id, files: [FileRef]`，另有 `acceptanceIds[]`。 `stage` 绑定 `{current, outcome, basis: [FileRef]}`，阶段为 1–7。 `supervisor` 保留实际 `hostId, threadId`。 `packages[id]` 含 `role, activeAttempt, attempts`。每次尝试用数字键，保留 `hostId, threadId, basis, receipt`。 `basis` 绑定产物 ID 与实际组件提交，结构为 `{versions, commits}`。 `receipt` 指向原业务回合 `{turnId, file: FileRef}`。已推送阶段在 `stage.basis` 追加远端核对回执，正文含 `verifiedCommit, localCommit, remoteCommit, remoteRef, remote, checkedAt`，三项提交一致并绑定被验组件。阶段顺序和签回继续由调度和原监工核对。

单阶段设 `mode: "single"`、`supervisor: null`、`stage.current: null`，只登记当前工作包及原请求。无宿主会话标识时该次尝试中的 `hostId, threadId` 可用 null。

完整流程须从原派单的 `packages[包]` 核对当前 `attempt, hostId, threadId` 及 `receipts[turnId]`。单阶段有原派单及签回时同样复读已有记录。原签回以文本存放时，签回文件须与原文本字节一致。缺项交原负责人补证。阶段 7 的完成状态应在 `stage.basis` 引用有效联调包的现场验收回执。

## 增量、确认与合并

`capture` 接受任务目录内的输入文件。无新增的输入为 `{"kind":"no_new","used":[],"findings":[]}`。条目引用用 `{id,revision}`。一条发现填 `topic, summary, keywords[], conditions[], counterexamples[], invalidWhen[], acceptanceIds[], appliesTo, sources[], proposedVisibility`。 `appliesTo` 含 `versions[], environment` 及可选 `runtimeCheck`。替代时增加 `supersedes: {id,revision}` 并在范围核对正文保存原因。

证据项含 `type, locator, checkedAt`。日期用 RFC 3339。 Git 定位含 `{component,commit,path,anchor}`，定位可用行号或文件中实际存在的符号。本机文件定位用 FileRef 或 `{file:FileRef,anchor}`。提交中的测试入口可用 `code` 类型，执行的测试另用实际执行回执。其他类型包括 `decision`、`offline_test`、`isolated_sample`、`historical_field`、`deployment`、`runtime`、`field_acceptance`、`external_ref`。分别核对当时条件。

一条复合发现须保有支撑它的全部来源。可以独立成立的结论分别记录。当前代码类证据在本次查询工作树核对相关文件，其他工作树中未改动的文件可以复用。历史现场证据仍按原提交与原条件回查。长期 Git 出处采用经核对的相对路径、安全符号或行号，整行原文可转换为行号。受限路径或修订说明交负责人复核。

增量落在原卡旁的 `kb/<包>/<尝试>/<摘要>.json`。原负责人确认精确摘要和覆盖内容。卡维护人向有效尝试的 `captures[]` 追加 `{file,confirmation,replaces?,scopeReview?}`，另更新 `activeCapture`。 `confirmation` 含实际确认回合 `turnId` 和文件 FileRef。确认文件可用含精确摘要的原会话正文，或用 `{packageId,attempt,captureSha256,hostId,threadId}` 绑定本人确认。换增量时用 `replaces` 指向上份摘要，保留完整有效发现。原包明确撤回未登记文件时，可追加 `dismissedCaptures[]` 项 `{file,reason,basis:FileRef}`。

文档负责人将范围核对记录作为 `scopeReview` FileRef 加入登记。该记录的 JSON 正文含 `captureSha256, visibility[], redacted, authorization, reason`，其中 `authorization` 是任务指针中的授权 FileRef，`redacted: true` 表示已复读并核对脱敏，`reason` 记录依据。建议将原批准及人工复读的位置一并保存在该记录中。项目、个人、共享的长期保留均须有对应范围。合并中需留下候选时还须核对任务候选授权。

## 个人规则和共享投影

个人必守规则由用户明确确认。 `registry/personal.json` 的 `rules[]` 中可登记 `{id,active,authorization}`。授权正文保存于 `registry/`，含 `ruleId, confirmed: true, instruction: FileRef`，按原指令的适用范围可附 `projects[]` 与 `roles[]`。指令原文保存在同一登记区。检索的 `rules[]` 返回适用原文及定位。个人长期事实另需范围核对记录的 `personalAuthorization`，正文含 `projectId, taskId, captureSha256, approved:true, retain:true`。可附明确获准的 `projects[]` 和 `roles[]`。未指定项目列表时仅在原项目内可见。

共享主题发布清单为 `registry/shared/<topic>.json` 的 `{topic,active,authorization}`。授权如放在发布项目内，清单同时填 `projectId`。发布授权正文包含 `projectId, topic, active:true, approved:true, publish:true`。消费项目登记的 `subscriptions[]` 包含 `{topic,active,authorization}`，其授权正文使用消费项目 ID 和 `subscribe:true`。两份授权可分别放于对应项目授权目录或知识根的 `registry/`。文档负责人的核对记录须包含单独编写、复核过的 `projections[]`，每项只用 `topic, summary, conditions, counterexamples` 和可选 `keywords`。发布和查询会实时复核双向权限。共享侧只给出投影修订定位，来源映射保存在私有处理区。

同一发现的项目事实和共享投影分别比对。某范围出现相斥结论时，该范围的检索与索引暂停显示对应修订。已核实且内容一致的共享投影继续可查。核对后的替代可用对应的当前 `id/revision` 提交。项目和共享修订来自同一发布并有现行授权时，可据其已绑定的来源一并替代。原确认及冲突记录留在私有区。

## 落盘与恢复

知识根与业务仓库分离，根及派生索引限制当前账户访问。项目长期项写至 `library/projects/<项目>/<条目>/<修订>.{md,json}`，个人和共享使用 `library/personal/` 和 `library/shared/<主题>/`。任务知识留在 `receipts/` 的任务范围。稳定元数据包含正文摘要。当前修订按完整发布的元数据和正文选取，被替代的旧修订可回查。长期项仅提交到 `library/` 的独立本地 Git 库。候选、任务卡、原始回执、来源映射、索引和事务意图留在该 Git 库外。确认长期正文已经脱敏，保持独立知识库无远端。

写入占用知识根的 `.write-lock`。增量合并先持久化意图，发布正文与元数据并核对摘要，再核对本地 Git、写处理记录和重建索引。索引故障时，检索从稳定文件重新核查当前授权和来源。活进程持锁时等待其结束。持锁进程停止后，获授权的负责人可运行 reconcile。文件落盘版本与意图不符时保留现场并在原任务中记录冲突。

孤立意图按原包、尝试和处理键保留。获授权的 `reconcile` 可继续处理目标及事实范围独立的有效增量。新修订的正文写好、元数据尚未发布时，查询继续使用原有效修订。已发布的当前修订完整性受损时，该条目暂停显示。原任务、发布授权及处理摘要可核时，可从本地知识 Git 恢复一致的字节。

项目长期条目的私有来源映射保存组件、业务签回、增量和原负责人确认的引用，由修订元数据的摘要绑定。原卡归档后，登记指针、保留授权、确认、增量和全部支撑来源均可独立复读时，项目内查询可继续使用该条目。支撑来源可用稳定 Git 定位或获准留存的本机 FileRef，按提交和文件摘要分别复核。任务接续仍需要原卡。要撤销归档后仍有效的授权，撤下任务登记或更新已绑定的授权与范围核对正文。查询立即收紧可见范围，索引可重建。

隔离测试可用显式 `--root` 及 `KB_TEST_FAIL_AT` 在 `after-intent`、`after-body`、`after-publish`、`after-record` 或 `before-index` 注入中断。恢复前清除注入值。各知识命令均保持原卡和业务回执只读。
