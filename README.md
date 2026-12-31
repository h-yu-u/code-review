# Code Review

**Review once. Learn between commits.**

一个面向 Git 提交、与 Agent 供应商解耦的 Code Review Harness。受 Heuristic Learning（启发式学习）启发：把审查中可验证的反馈沉淀为可版本化策略和案例，而不是让同一次提交反复进入审查、修复循环。

## 快速开始

需要 Node.js 24+ 和 Git；不需安装运行时依赖（开发期类型检查使用 `npm ci && npm run typecheck`）。默认使用本机已安装并登录的 Codex CLI，并开箱内置从 GitHub 主流开源项目真实修复提交提炼的 **Base v2 双层基线策略**。

```bash
git clone https://github.com/h-yu-u/code-review.git
cd code-review
npm test
npm link
# 在任意 Git 项目目录中：
review run HEAD
# 查看历史审查列表或某次提交的报告与反馈：
review list
review show HEAD
# 或直接指定被检查的仓库
review run HEAD --repo /path/to/project --agent claude
```

`review run` 不修改业务代码，不提交、不推送、不发布评论；在终端输出 JSON 报告。Git 首次提交以空树为基线，其他提交默认与第一父提交比较，也支持 `--base SHA`。读取 Git 对象而非当前工作树，已完成正式 Agent 报告以 base + head 为键缓存，不会因更换策略或 Agent 重跑。执行失败不生成成功报告；并发执行有租约保护。每个仓库的记录存于 Git common dir 下的 `code-review.sqlite`，不会进入提交。

**离线规则审查**（无需模型调用，直接运行内置 10 条跨语言高置信度规则）：

```bash
review run HEAD --agent rules
```

`rules-only` 报告可以随时在同一 `base + head` 上通过正式 Agent（如 `review run HEAD --agent claude`）自动升级为完整审查报告；一旦正式 Agent 审查完成，则保持“每提交只审一次”的幂等性。

## Base v2 双层基线规则（开源项目真实缺陷提炼）

开箱默认策略 `base-2` 由 **10 条近零误报确定性规则** 与 **10 条按语言/变更特征动态挂载的 Scoped Heuristics** 组成，源自 Cypress、Hono、Vitest、PyZX、HTTPX、ProjectDiscovery、Mycelium、Tokio、Miri 等开源仓库的真实 Bug 修复提交（详见 [开源基准出处与评测](benchmarks/PROVENANCE.md)）：

1. **第一层：确定性可执行规则（`policy.rules`，自动剥离注释/字符串并区分生产与测试路径）**
   - 通用：`conflict-marker`（未解决合并冲突）、`hardcoded-credential`（PEM 私钥与高置信度 Token 泄露）、`nan-equality`（JS/TS/Python/Go/Rust 直接 `== NaN` 恒假比较）
   - TS / JS：`async-promise-executor`（`new Promise(async ...)` 吞异步拒绝）、`test-focus-only`（误提交 `.only` 导致 CI 漏跑）、`debugger-statement`（生产遗留 `debugger`）
   - Python：`python-mutable-default`（支持多行/带泛型注解的 `=[]`/`={}`/`=set()` 可变默认参数，豁免 `_cache` 私有缓存）、`python-bare-except-pass`（裸 `except: pass` 吞 `KeyboardInterrupt`/`CancelledError`）
   - Go / Rust：`go-lost-cancel`（`ctx, _ := context.WithTimeout(...)` 丢弃 `cancel` 泄漏定时器）、`rust-underscore-lock`（`let _ = mu.lock()` 立即释放锁守卫）
2. **第二层：按需激活的 Scoped Heuristics（`policy.heuristics`）**
   - 按变更文件后缀与 diff 特征动态筛选最匹配的启发式规则挂载进 Agent 请求（避免数十条全局 Prompt 堆叠造成注意力稀释），覆盖迟到订阅者竞态（`onAbort`）、双索引淘汰失步、配置函数早退跳过后续设置、误删权限/资源释放守卫（`side: "before"`）、Go 非 2xx `resp.Body` 泄漏、Rust `Stream` 结束定时器残留与 panic unwind 状态保护等高发跨语言语义缺陷。

可直接复现从 `baseline-1` 到 `base-2` 的 holdout 对比评测，或用挖掘脚本从任意宽松许可证开源仓库继续扩充案例：

```bash
review evaluate --cases benchmarks/oss-base-cases.json --policy examples/legacy-baseline-1.json --candidate examples/base-2-policy.json --split holdout --agent rules
npm run harvest -- --commit zxcalc/pyzx@f85673e45d92c484f5ab888d4729b496870baeea --file pyzx/linalg.py --split holdout --window 10 --auto-label
```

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

内置接入使用本机 CLI 的非交互模式（兼容 Windows npm `.cmd` 垫片），认证、模型和用量仍由相应平台管理。配置不得从未受信任的被审仓库自动加载。自定义进程支持 `provider: "custom"`、`command`、`args`；支持绝对脚本路径或相对调用目录的 `./`、`../` 路径。详见 [Agent 协议](docs/agent-protocol.md)。

**隐私与权限**：内置/自定义模型可能将选中的 diff 内容发送到它们的服务端。仅审查有权传输的代码；敏感文件名过滤不等于完整的密钥扫描。本地报告不上传。Runner 在临时目录运行，仅传入受限的 Git 快照内容，不提供原仓库路径或执行测试的工具。Codex 使用 read-only 模式；Claude 禁用工具；OpenCode 配置拒绝权限。MVP 不提供独立 OS 级强隔离，自定义进程、用户已有 CLI hooks/config 仍需信任；不要将其当作恶意代码审查沙箱。

## 如何学习

```bash
review feedback REPORT_ID FINDING_ID confirmed --note "已核实触发条件"
review feedback REPORT_ID FINDING_ID false-positive --note "原有权限检查覆盖该分支"
review feedback REPORT_ID FINDING_ID deferred --note "待后续确认"

# 录入人工发现的漏报（例如误删权限校验或未检出的缺陷）：
review miss HEAD --path src/auth.ts --line 42 --side before --category authorization --note "误删管理员校验"

review learn --out candidate.json
review evaluate --cases private-cases.json --candidate candidate.json --split dev
review evaluate --cases private-cases.json --candidate candidate.json --split holdout --line-tolerance 1 --trials 3
review run NEW_COMMIT --policy candidate.json
```

人工反馈按时间顺序收集最近的有效记录（并附带原报告策略版本及周边代码上下文），未处理或 `deferred` 意见不视为误报；`review miss` 可补充漏报（FN）样本。Learner 综合已裁决反馈与漏报提出新版本规则开关、审查指令及按条件触发的 `heuristics`，**不会直接改变现行策略**。评测器支持受控类别同义词归一、可配置行号容差（`--line-tolerance`）与多轮重复试验均值对比（`--trials`），候选至少改善一项且无退化才可建议晋升。参见 [数据与评测](docs/evaluation.md)。

## 架构

```text
 Git commit → Snapshot Builder → Base Rules + Active Scoped Heuristics / Agent Adapter
                                                         ↓
                                                Evidence Verifier
                                                         ↓
                                            SQLite Review Report
                                                         ↓
                                     Adjudicated Feedback + Missed Defects
                                                         ↓
                                            Learner → Candidate JSON
                                                         ↓
                                    Independent Evaluation → Human adoption
```

| 目录 | 职责 |
| --- | --- |
| `src/git.ts` | 基线、提交快照、新增/删除行锚点、大文件带行号 diff 压缩与预算控制 |
| `src/adapters.ts` | Agent 进程生命周期（含跨平台退出清理与 `.cmd` 垫片）、动态启发式挂载与事件归一化 |
| `src/rules.ts` / `settings.ts` | 10 条跨语言确定性规则、Scoped Heuristics 动态筛选、类别同义词归一与策略校验 |
| `src/verify.ts` | 结构化校验、`before`/`after` 双侧源码锚点核验与去重（`deduped` vs `rejected`） |
| `src/review.ts` / `store.ts` | 单次审查、幂等租约、`rules-only` 升级、报告查询、时间序反馈与漏报存储 |
| `src/evaluate.ts` | 标注案例校验、容差最优匹配、多轮策略对比 |
| `scripts/harvest-oss.ts` | 从 GitHub 开源修复提交成对抓取缺陷正例与修复反例（SPDX 许可证校验） |
| `benchmarks/` / `tests/` | 四大生态开源真实缺陷基准集、出处清单与单元/集成测试 |

## MVP 边界

- 当前审查最多 40 个单文件不超过 64KB 的普通 UTF-8 变更文件（含新增、修改、纯删行与整文件删除）；大文件自动压缩为带精确行号的 unified diff 以节省上下文预算，敏感路径、二进制或超出总预算的文件显式标记跳过。无全仓 AST 调用图、深度跨文件搜索或依赖运行。
- 精确源码锚点校验并不证明缺陷语义真实。报告用于辅助人审，不能保证无 Bug。候选策略只能修改提示词、声明式 `heuristics` 触发器和已注册规则开关，不能自产执行代码。
- 本地数据录入、开源样本挖掘、查询和回放已实现；尚未接入 GitHub/企业 Webhook、ACP/HTTP 远端适配或自动策略发布。

### 提交后自动触发（可选）

默认手动执行，不自动安装 Git hook。如需本机在每次 commit 之后发起审查，可将下面作为已有 post-commit hook 的一个步骤（不要覆盖团队已有 hook）：

```sh
# .git/hooks/post-commit，确保已安装 review CLI
review run HEAD
```

这是同步审查，会延长提交命令返回时间；审查失败不会撤销 Git 已完成的提交。暂不自动发布评论或阻塞合并。在 CI 中可直接调用 `review run HEAD --repo "$PWD"`，需自行配置被审仓库权限和 Agent 认证。
