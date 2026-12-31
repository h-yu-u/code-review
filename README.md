# Code Review

**Review once. Learn between commits.**

一个面向 Git 提交、与 Agent 供应商解耦的 Code Review Harness。受 Heuristic Learning（启发式学习）启发：把审查中可验证的反馈沉淀为可版本化策略和案例，而不是让同一次提交反复进入审查、修复循环。

## 快速开始

需要 Node.js 24+ 和 Git；不需安装运行时依赖。默认使用本机已安装并登录的 Codex CLI。

```bash
git clone https://github.com/h-yu-u/code-review.git
cd code-review
npm test
npm link
# 在任意 Git 项目目录中：
review run HEAD
# 或直接指定被检查的仓库
review run HEAD --repo /path/to/project --agent claude
```

`review run` 不修改业务代码，不提交、不推送、不发布评论；在终端输出 JSON 报告。Git 首次提交以空树为基线，其他提交默认与第一父提交比较，也支持 `--base SHA`。读取 Git 对象而非当前工作树，报告以 base + head 为键，已完成报告不会因更换策略或 Agent 重跑。执行失败不生成成功报告；并发执行有租约保护。每个仓库的记录存于 Git common dir 下的 `code-review.sqlite`，不会进入提交。

**离线试用**（只运行内置冲突标记检查，不调用模型）：

```bash
review run HEAD --agent rules
```

这是独立的 rules-only 报告，也会按相同键缓存。若想执行一次正式 Agent 审查，请不要在同一 base/head 先运行 rules-only。MVP 有意不提供覆盖已完成报告的 force 参数。

## 接入 Agent

可通过 `--agent codex|claude|opencode|rules` 切换内置 Reviewer，或者将配置保存在 `~/.config/code-review/config.json`，也可显式传 `--config /path/config.json`：

```json
{
  "agents": {
    "reviewer": {"provider": "claude", "timeoutMs": 180000},
    "learner": {"provider": "codex"}
  }
}
```

内置接入使用本机 CLI 的非交互模式，认证、模型和用量仍由相应平台管理。配置不得从未受信任的被审仓库自动加载。自定义进程支持 `provider: "custom"`、`command`、`args`；使用绝对脚本路径（或相对调用目录的 `./` 路径）。详见 [Agent 协议](docs/agent-protocol.md)。

**隐私与权限**：内置/自定义模型可能将选中的 diff 内容发送到它们的服务端。仅审查有权传输的代码；敏感文件名过滤不等于完整的密钥扫描。本地报告不上传。Runner 在临时目录运行，仅传入受限的 Git 快照内容，不提供原仓库路径或执行测试的工具。Codex 使用 read-only 模式；Claude 禁用工具；OpenCode 配置拒绝权限。MVP 不提供独立 OS 级强隔离，自定义进程、用户已有 CLI hooks/config 仍需信任；不要将其当作恶意代码审查沙箱。

## 如何学习

```bash
review feedback REPORT_ID FINDING_ID confirmed --note "已核实触发条件"
review feedback REPORT_ID FINDING_ID false-positive --note "原有权限检查覆盖该分支"
review feedback REPORT_ID FINDING_ID deferred --note "待后续确认"

review learn --out candidate.json
review evaluate --cases private-cases.json --candidate candidate.json --split dev
review evaluate --cases private-cases.json --candidate candidate.json --split holdout
review run NEW_COMMIT --policy candidate.json
```

人工反馈以明确原因记录，未处理意见不视为误报。Learner 收集已确认/误报的反馈，提出新版本规则配置及审查指令，**不会直接改变现行策略**。将人工审核的历史修复前后代码、反例与漏检案例按缺陷族分组写入评测集；评测器对候选与现行策略逐案比较，统计 TP/FP/FN、precision、recall、耗时及无效意见，候选至少改善一项且不退化才可建议晋升。最终仍由人确认；真实 holdout 不交给学习者、多次试验应保留新盲测集。

`examples/cases.json` 和 `examples/mock-agent.mjs` 仅供离线冒烟，公开示例不是独立盲测。参见 [数据与评测](docs/evaluation.md)。

## 架构

```text
 Git commit → Snapshot Builder → Policy + Rules / Agent Adapter
                                           ↓
                                  Evidence Verifier
                                           ↓
                              SQLite Review Report
                                           ↓
                                 Adjudicated Feedback
                                           ↓
                              Learner → Candidate JSON
                                           ↓
                      Independent Evaluation → Human adoption
```

| 目录 | 职责 |
| --- | --- |
| src/git.ts | 基线、提交快照、变更行与预算控制 |
| src/adapters.ts | Agent 进程生命周期、协议与事件归一化 |
| src/rules.ts / settings.ts | 可执行规则注册与策略、常量配置 |
| src/verify.ts | 结构化校验、源码锚点与确定性去重 |
| src/review.ts / store.ts | 单次审查、报告、幂等租约、用户反馈 |
| src/evaluate.ts | 标注案例校验与策略对比 |
| tests/ | 单元及真实 CLI/自定义进程的集成测试 |

## MVP 边界

- 当前仅审查有限大小的普通 UTF-8 变更文件及其提交前后内容；删除、超出预算、敏感路径等显式标记跳过。无全仓 AST 调用图、深度跨文件搜索、二进制或依赖运行。
- 精确源码锚点校验并不证明缺陷语义真实。报告用于辅助人审，不能保证无 Bug。仅一个内置确定性规则；候选策略只能修改提示词和已注册规则开关，不能自产执行代码。
- 本地数据录入和回放已实现；尚未接入 GitHub/企业 Webhook、自动历史修复挖掘、ACP/HTTP 远端适配、自动策略发布或生产效益评测。
- 主流 Agent CLI 命令及输出解析按官方协议实现；真实模型认证/计费与各版本行为需在使用者环境验证。自定义进程和 rules-only 不依赖外部模型。

### 提交后自动触发（可选）

默认手动执行，不自动安装 Git hook。如需本机在每次 commit 之后发起审查，可将下面作为已有 post-commit hook 的一个步骤（不要覆盖团队已有 hook）：

```sh
# .git/hooks/post-commit，确保已安装 review CLI
review run HEAD
```

这是同步审查，会延长提交命令返回时间；审查失败不会撤销 Git 已完成的提交。暂不自动发布评论或阻塞合并。在 CI 中可直接调用 `review run HEAD --repo "$PWD"`，需自行配置被审仓库权限和 Agent 认证。
