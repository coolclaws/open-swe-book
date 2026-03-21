# 第14章 多步骤任务编排

> "Plans are useless, but planning is indispensable." —— Dwight D. Eisenhower

软件工程从来不是一步到位的事情。修复一个 bug 可能需要先理解代码结构、定位问题根源、编写修复方案、运行测试验证、处理测试失败、最终提交代码。Open-SWE 作为一个自主编程 Agent，必须具备将复杂任务拆解为多个步骤并按逻辑编排执行的能力。本章深入分析 Open-SWE 如何基于 LangGraph 的图执行引擎实现多步骤任务编排，以及这种基于图的编排方式相比传统的线性 Agent 循环有哪些优势。

## 14.1 任务执行框架

Open-SWE 在系统提示中定义了一个清晰的任务执行框架，为 Agent 提供了多步骤任务的结构化指导：

```python
# agent/prompt.py
TASK_EXECUTION_FRAMEWORK = """
## Task Execution

For code changes, follow this workflow:
1. **Understand** — Read the issue, explore the codebase, identify relevant files
2. **Implement** — Make the necessary code changes
3. **Verify** — Run related tests, linters, and formatters
4. **Submit** — Commit changes and open a pull request
5. **Comment** — Report back on the originating platform

For non-code tasks:
1. **Answer** — Research and formulate a response
2. **Comment** — Post the answer on the originating platform
"""
```

这个框架的设计体现了一个重要原则：不是由代码强制 Agent 按照固定步骤执行，而是通过提示词引导 Agent 自主规划。Agent 可以根据实际情况灵活调整——例如在验证阶段发现问题后回到实现阶段进行修复。

硬编码的步骤序列会限制 Agent 的灵活性。一个真实的编码任务往往不是线性的：你可能在理解阶段就发现了一个快速修复方案，或者在验证阶段发现需要重新理解问题。通过提示词引导而非代码强制，Agent 获得了必要的自主权来处理这些非线性情况。

### 核心流程

编排循环的每一轮实际执行流程（含中间件插入点）：

```
                                     一次完整的 Agent 运行
  ┌─────────────────────────────────────────────────────────────────┐
  │                                                                   │
  │  HTTP Webhook → webapp.py → langgraph_client.runs.create()       │
  │                                     |                             │
  │                                     v                             │
  │                          ┌──────────────────┐                    │
  │            ┌─────────────| @before_model     |                    │
  │            │ [注入排队消息]| check_message_   |                    │
  │            │             | queue_before_     |                    │
  │            │             | model()           |                    │
  │            │             └────────┬─────────┘                    │
  │            │                      │                               │
  │            │                      v                               │
  │            │             ┌──────────────────┐                    │
  │            │             | LLM 推理          |                    │
  │            │             | (claude-opus-4-6) |                    │
  │            │             └────────┬─────────┘                    │
  │            │                      │                               │
  │            │             ┌────────v─────────┐                    │
  │            │             | @after_model      |                    │
  │            │  [防止空消息] | ensure_no_empty_ |                    │
  │            │             | msg()             |                    │
  │            │             └────────┬─────────┘                    │
  │            │                      │                               │
  │            │             has_tool_calls?                           │
  │            │               /           \                           │
  │            │             Yes            No (任务完成)              │
  │            │              │              │                         │
  │            │   ┌──────────v──────┐       │                        │
  │            │   | Tool Execution  |       │                        │
  │            │   | (并发执行多个   |       │                        │
  │            │   |  工具调用)      |       v                        │
  │            │   └────────┬────────┘  ┌───────────────┐            │
  │            │            │           | @after_agent   |            │
  │            │   ┌────────v────────┐  | open_pr_if_   |            │
  │            │   |ToolErrorMiddle-|  | needed()       |            │
  │            │   |ware: 异常→     |  | (安全网)        |            │
  │            │   |ToolMessage     |  └───────────────┘            │
  │            │   └────────┬────────┘                               │
  │            └────────────┘ (循环)                                  │
  └─────────────────────────────────────────────────────────────────┘
```

### 模块关系

中间件按执行顺序及其职责如下：

| 执行阶段 | 中间件 | 职责 |
|---------|--------|------|
| @before_model | `check_message_queue_before_model` | 注入排队中的用户消息 |
| @after_model | `ensure_no_empty_msg` | 防止空轮次导致图意外终止 |
| 工具执行阶段 | `ToolErrorMiddleware` | 捕获工具异常，转为结构化错误消息 |
| @after_agent | `open_pr_if_needed` | 安全网：确保未提交的变更不会丢失 |

**设计取舍：** Open-SWE 选择了 prompt-guided（提示词引导）的任务框架，而非 code-enforced（代码强制）的固定步骤序列。提示词引导的优势在于灵活性——Agent 可以根据实际情况跳过步骤、回溯或重新规划；劣势在于 Agent 可能偏离预期流程。代码强制的方式可以提供更强的确定性和可审计性，但会剥夺 Agent 处理非线性任务的能力。Open-SWE 通过中间件（如 `ensure_no_empty_msg` 和 `open_pr_after_agent`）在关键边界上施加硬约束，在两者之间取得平衡：核心流程由 LLM 自主决策，关键安全网由代码保障。

## 14.2 LangGraph 的图执行模型

Open-SWE 的核心编排逻辑建立在 LangGraph 之上。与传统的 ReAct（Reasoning + Acting）循环不同，LangGraph 将 Agent 的执行流程建模为有向图（directed graph），其中节点代表操作，边代表状态转换。

在 `agent/server.py` 中，`create_deep_agent()` 内部构建的图结构如下：

```python
# 文件: agent/server.py L44-65（核心初始化）
from deepagents import create_deep_agent

return create_deep_agent(
    model=make_model("anthropic:claude-opus-4-6", temperature=0, max_tokens=20_000),
    system_prompt=construct_system_prompt(
        repo_dir,
        linear_project_id=linear_project_id,
        linear_issue_number=linear_issue_number,
        agents_md=agents_md,
    ),
    tools=[
        http_request,    # HTTP API 调用
        fetch_url,       # 网页内容获取
        commit_and_open_pr,    # Git 提交 + PR 创建
        linear_comment,        # Linear 平台评论
        slack_thread_reply,    # Slack 线程回复
        github_comment,        # GitHub Issue/PR 评论
    ],
    backend=sandbox_backend,  # 注入沙箱，提供文件和 Shell 工具
    middleware=[
        ToolErrorMiddleware(),             # 工具错误捕获
        check_message_queue_before_model,  # @before_model
        ensure_no_empty_msg,               # @after_model
        open_pr_if_needed,                 # @after_agent
    ],
).with_config(config)
```

Deep Agents 框架基于 LangGraph 的 `StateGraph` 构建 Agent 图，内置了文件操作和 Shell 执行工具（通过 `backend=sandbox_backend` 注入），并通过中间件系统在关键节点插入行为。

这种图结构的核心优势在于它的可组合性和可中断性。每个节点执行后，LangGraph 会自动保存状态检查点，使得执行可以在任意节点后暂停、恢复，甚至回滚。

**设计取舍：为什么用 Deep Agents 框架而不直接构建 LangGraph 图？**

直接构建 LangGraph 图需要手动实现：工具注册与绑定、文件操作工具、Shell 执行工具、工具调用的并发执行、状态检查点等基础设施。Deep Agents 框架将这些通用能力封装为 `create_deep_agent()` 一行调用，让 Open-SWE 专注于业务逻辑（系统提示、自定义工具、中间件）。代价是对特定框架的依赖——如果 Deep Agents API 发生破坏性变更，需要跟进适配。但在快速迭代阶段，这种"换可维护性为开发速度"的取舍是合理的。

## 14.3 编排循环的内部机制

Open-SWE 的编排循环远不止简单的"思考-行动"交替。在每次模型调用之前和之后，都有中间件（middleware）插入额外的处理逻辑：

```python
# agent/server.py
async def get_agent(config: dict) -> CompiledGraph:
    # ... 初始化代码 ...

    tools = [
        execute_tool,
        fetch_url,
        http_request,
        commit_and_open_pr,
        linear_comment,
        slack_thread_reply,
        github_comment,
    ]

    middleware = [
        check_message_queue_before_model,  # @before_model
        ensure_no_empty_msg,               # @after_model
        ToolErrorMiddleware(),             # 工具错误处理
        open_pr_after_agent,              # @after_agent
    ]

    agent = get_deep_agent(
        model=model,
        tools=tools,
        middleware=middleware,
        system_prompt=system_prompt,
        recursion_limit=1000,
    )
    return agent
```

编排循环的每一轮实际执行顺序如下：

1. **before_model 中间件**：检查消息队列，注入新的用户消息
2. **模型推理**：基于当前状态决定下一步行动
3. **after_model 中间件**：验证模型输出，确保包含工具调用
4. **工具执行**：执行模型请求的工具调用
5. **工具错误处理**：捕获并格式化工具执行错误
6. 回到第 1 步，直到模型决定结束

这个循环的关键在于它不是一个简单的 while 循环——它是一个有状态的图执行，每一步都有明确的状态转换和错误处理。

## 14.4 中间件如何影响编排流程

中间件是 Open-SWE 多步骤编排的核心差异化特性。让我们深入看两个关键中间件如何改变编排行为。

### 空消息防护

`ensure_no_empty_msg` 中间件确保 Agent 永远不会产生"空轮次"——即既没有文本输出也没有工具调用的响应：

```python
# agent/middleware/ensure_no_empty_msg.py
@after_model
def ensure_no_empty_msg(state, config):
    last_message = state["messages"][-1]

    # 检查是否有内容或工具调用
    has_content = bool(extract_text_content(last_message.content))
    has_tool_calls = bool(last_message.tool_calls)

    if has_tool_calls:
        return None  # 有工具调用，正常继续

    # 检查是否已完成任务（之前已提交 PR 或发送消息）
    recent = get_every_message_since_last_human(state["messages"])
    already_done = (
        check_if_model_already_called_commit_and_open_pr(recent)
        or check_if_model_messaged_user(recent)
    )

    if has_content and already_done:
        return None  # 有内容且任务已完成，允许结束

    if not has_content:
        # 注入 no_op 工具调用，防止空轮次
        return inject_no_op_tool_call(state)
    else:
        # 有内容但没有工具调用且任务未完成
        # 注入 confirming_completion 工具调用
        return inject_confirming_completion(state)
```

在多步骤编排中，空轮次是一个危险的问题。如果 Agent 产生了一个既没有文本也没有工具调用的响应，LangGraph 的图执行引擎会将其视为终止条件——因为没有后续节点可以触发。通过注入 `no_op` 或 `confirming_completion` 工具调用，中间件确保图的执行不会意外终止。

### 消息队列检查

`check_message_queue_before_model` 中间件在每次模型推理前检查是否有新的用户消息到达：

```python
# agent/middleware/check_message_queue.py
@before_model
async def check_message_queue_before_model(state, config):
    store = config["configurable"]["store"]
    thread_id = config["configurable"]["thread_id"]
    namespace = ("queue", thread_id)

    queued_items = await store.alist(namespace)
    if not queued_items:
        return None

    new_messages = []
    for item in sorted(queued_items, key=lambda x: x.created_at):
        blocks = await _build_blocks_from_payload(item.value)
        new_messages.append(HumanMessage(content=blocks))
        await store.adelete(namespace, item.key)

    return {"messages": new_messages}
```

这个中间件使得编排流程变得"响应式"——Agent 不是盲目地执行预定计划，而是在每一步都能接收新的输入并调整行为。这在实际场景中非常有价值：用户可能在 Agent 工作过程中通过 Slack 补充需求。

## 14.5 工具调用的顺序与并行

Open-SWE 支持模型在单次响应中请求多个工具调用。LangGraph 的工具节点（tool node）负责处理这些调用：

```python
# LangGraph 工具节点的执行逻辑（概念示意）
async def tool_node(state):
    tool_calls = state["messages"][-1].tool_calls
    results = []

    for tool_call in tool_calls:
        tool = find_tool(tool_call["name"])
        try:
            result = await tool.ainvoke(tool_call["args"])
            results.append(ToolMessage(
                content=result,
                tool_call_id=tool_call["id"],
            ))
        except Exception as e:
            # ToolErrorMiddleware 在这里介入
            results.append(ToolMessage(
                content=json.dumps({"error": str(e)}),
                tool_call_id=tool_call["id"],
                status="error",
            ))

    return {"messages": results}
```

模型可以决定何时进行顺序工具调用（一次只请求一个工具），何时进行并行工具调用（一次请求多个工具）。例如：

- **顺序调用**：先搜索代码库找到相关文件，然后读取找到的文件——第二步依赖第一步的结果
- **并行调用**：同时读取三个已知的配置文件——这三个操作互不依赖

Agent 通过 LLM 的推理能力自主决定调用模式，而不是由编排逻辑硬编码。这种灵活性是基于图的编排相比固定流水线的重要优势。

## 14.6 错误处理与自我修复

在多步骤任务中，错误处理至关重要。Open-SWE 的 `ToolErrorMiddleware` 确保任何工具执行错误都不会中断整个编排流程：

```python
# agent/middleware/tool_error_handler.py
class ToolErrorMiddleware(AgentMiddleware):
    """将工具执行错误转换为结构化的错误消息，
    而不是让异常终止 Agent 运行。"""

    async def awrap_tool_call(self, request, handler):
        try:
            return await handler(request)
        except Exception as e:
            logger.exception(
                "Error during tool call handling; request=%r",
                request,
            )
            data = _to_error_payload(e, request)
            return ToolMessage(
                content=json.dumps(data),
                tool_call_id=_get_tool_call_id(request),
                status="error",
            )
```

当工具调用失败时，错误信息以 `ToolMessage` 的形式返回给模型。模型看到错误后可以采取修复措施——比如换一种方式执行命令、修改传入的参数，或者选择不同的工具。这形成了一个"尝试-失败-修复"的自我修复循环。

在传统的程序中，未处理的异常会终止整个进程。但在 Agent 系统中，工具失败是预期行为的一部分——就像人类程序员遇到编译错误时会查看错误信息并修正代码一样。将异常转换为消息，让模型有机会"学习"并自我修复，是构建鲁棒 Agent 的关键模式。

## 14.7 安全网中间件：open_pr_after_agent

`open_pr` 中间件是一个 `@after_agent` 装饰的安全网，确保 Agent 的工作成果不会丢失：

```python
# agent/middleware/open_pr.py
@after_agent
async def open_pr_after_agent(state, config):
    # 1. 检查 Agent 是否已经成功调用了 commit_and_open_pr
    messages = state["messages"]
    pr_params = _extract_pr_params_from_messages(messages)

    if pr_params and pr_params.get("success"):
        return None  # Agent 已成功提交 PR，无需干预

    # 2. 检查沙箱中是否有未提交的变更
    sandbox = get_sandbox(config)
    has_changes = await check_uncommitted_changes(sandbox)
    has_unpushed = await check_unpushed_commits(sandbox)

    if not has_changes and not has_unpushed:
        return None  # 没有变更需要提交

    # 3. 自动提交并创建 PR
    thread_id = config["configurable"]["thread_id"]
    branch = f"open-swe/{thread_id}"

    await sandbox.execute(f"git checkout -b {branch}")
    await sandbox.execute("git add -A")
    await sandbox.execute('git commit -m "Changes by Open-SWE agent"')
    await sandbox.execute(f"git push origin {branch}")

    # 创建 GitHub PR
    pr_url = await create_github_pr(config, branch)
    return {"pr_url": pr_url}
```

这个中间件在整个 Agent 执行完成后运行，检查是否有"遗漏"的工作成果。这种设计模式在编排系统中非常常见——在主流程结束后添加补偿逻辑（compensating action），确保系统的最终状态满足业务需求。

## 14.8 状态转换与条件路由

LangGraph 的图模型允许基于状态的条件路由。在 Open-SWE 的执行图中，模型节点的输出决定了下一步的方向：

```python
# LangGraph 图的条件路由（概念示意）
def should_continue(state):
    last_message = state["messages"][-1]

    # 如果模型产生了工具调用，继续执行工具
    if last_message.tool_calls:
        return "tools"

    # 如果没有工具调用，执行结束
    return "end"

graph = StateGraph(AgentState)
graph.add_node("model", model_node)
graph.add_node("tools", tool_node)
graph.add_conditional_edges(
    "model",
    should_continue,
    {"tools": "tools", "end": END},
)
graph.add_edge("tools", "model")
```

这种显式的状态转换模型使得编排逻辑清晰可审计。相比隐式的 while 循环，图模型让你能够精确地看到每一步转换的条件和目标。

## 14.9 子 Agent 编排

Open-SWE 的 Deep Agents 框架支持子 Agent 的生成和编排，实现更高级的任务分解：

```python
# Deep Agents 子 Agent 编排（概念示意）
# 主 Agent 可以使用 spawn_subagent 工具创建子 Agent
# 子 Agent 在独立的上下文中执行
# 子 Agent 完成后返回结果给主 Agent

# 使用场景：
# - 并行修复多个独立的 bug
# - 同时在不同文件中进行相关修改
# - 研究子任务（如查找 API 文档）与实现主任务并行
```

子 Agent 编排将多步骤任务从单一的线性序列扩展为一棵任务树。主 Agent 充当"项目经理"，将工作分配给子 Agent "开发者"，然后整合结果。每个子 Agent 独立运行在自己的图执行实例中，拥有独立的状态和上下文。

## 14.10 中间结果如何影响后续决策

在多步骤编排中，一个关键能力是让中间结果影响后续的决策。Open-SWE 通过消息历史（message history）实现这一点——每次工具调用的结果都被追加到对话历史中，模型在下一次推理时可以看到所有之前的结果。

```python
# 中间结果影响决策的典型场景
# 第 1 步：Agent 运行测试
# execute("python -m pytest tests/test_auth.py -v")
# 结果：3 个测试通过，1 个测试失败（test_token_refresh）

# 第 2 步：Agent 根据失败的测试调整策略
# 模型看到测试失败信息，决定先读取 test_token_refresh 的代码
# read_file("tests/test_auth.py")

# 第 3 步：Agent 理解了测试的期望行为，修改实现代码
# edit_file("src/auth.py", ...)

# 第 4 步：Agent 重新运行失败的测试
# execute("python -m pytest tests/test_auth.py::test_token_refresh -v")
```

这种基于消息历史的"记忆"机制简单而有效。Agent 不需要显式的任务计划数据结构——LLM 通过阅读完整的对话历史，自然地理解上下文并做出合理的下一步决策。

## 14.11 图执行的可观测性优势

基于图的编排相比传统 Agent 循环的另一个优势是可观测性。LangGraph 的每个节点执行都会生成结构化的 trace 数据：

```python
# LangGraph 自动生成的 trace 数据结构
{
    "run_id": "abc123",
    "graph_name": "agent",
    "steps": [
        {"node": "model", "duration_ms": 3200, "tokens": {"input": 5000, "output": 800}},
        {"node": "tools", "duration_ms": 1500, "tool_name": "execute"},
        {"node": "model", "duration_ms": 2800, "tokens": {"input": 6200, "output": 600}},
        # ...
    ]
}
```

这种结构化的 trace 数据让你能够精确分析编排过程中的每一步：哪一步花费了最多时间、哪些工具调用最频繁、模型在哪些节点消耗了最多 token。这些信息对于优化编排策略至关重要——我们将在第 16 章详细讨论可观测性。

## 14.12 编排循环的错误预算与降级策略

生产级编排系统必须对各种异常情况有明确的应对策略：

```
异常类型              处理策略                     实现位置
─────────────────────────────────────────────────────────────────
工具执行抛出异常      → ToolMessage(status=error)  ToolErrorMiddleware
沙箱连接断开          → 重新创建沙箱后重试          server.py _recreate_sandbox
LLM 返回空消息        → 注入 no_op 工具调用         ensure_no_empty_msg
消息队列注入失败      → 静默跳过（at-most-once）    check_message_queue
Agent 未提交变更      → @after_agent 自动提交        open_pr_if_needed
超过 1000 步递归上限  → 强制终止，LangGraph 抛出    recursion_limit=1000
LLM API 超时/限流     → LangSmith SDK 内置重试       deepagents 框架层
```

这个分层的错误处理策略确保了：单个工具失败不会中断 Agent → Agent 超步数时安全终止 → 即使 Agent 崩溃，已完成的文件变更也不会丢失（安全网 PR）。

**设计取舍：为什么不在 `open_pr_if_needed` 中检查变更质量（如运行测试）再提交？**

安全网中间件（`@after_agent`）的触发时机是 Agent 已经结束（无论是正常完成还是异常终止）。在此时运行测试有两个问题：第一，Agent 可能已经因为递归超限或沙箱断开而终止，此时再运行测试可能失败（不是代码质量问题，而是环境问题）；第二，安全网的目标是"保存进度"，不是"确保质量"——提交一个未通过测试的 PR 作为草稿（draft），至少保留了工作成果，让人类可以在此基础上继续。在这里加质量门控会增加安全网本身失败的风险，违背了"安全网应该尽可能简单可靠"的原则。

## 本章小结

Open-SWE 的多步骤任务编排建立在 LangGraph 的图执行引擎和 Deep Agents 框架之上，通过 `create_deep_agent()` 一行调用获得了完整的图执行基础设施。编排循环由四层中间件增强：`@before_model` 的消息队列检查（`check_message_queue_before_model`）实现了运行中的需求注入，`@after_model` 的空消息防护（`ensure_no_empty_msg`）防止图意外终止，`ToolErrorMiddleware` 将工具异常转为可恢复的错误消息，`@after_agent` 的安全网（`open_pr_if_needed`）确保变更不会丢失。工具注册通过 `tools=[...]` 列表完成（6 个自定义工具 + Deep Agents 内置文件/Shell 工具），`backend=sandbox_backend` 将所有文件和 Shell 操作绑定到隔离的沙箱环境。分层错误处理策略（从单个工具失败到 Agent 整体崩溃的完整覆盖）是生产级 Agent 可靠性的关键保障。这种设计使得每一步编排都是可审计的、可恢复的，为构建生产级的自主编码 Agent 提供了坚实的架构基础。
