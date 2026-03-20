# 第13章 上下文管理（长任务的 context window）

> "The art of being wise is the art of knowing what to overlook." —— William James

在构建自主编程 Agent 的过程中，上下文窗口（context window）的管理是一个被严重低估的工程挑战。一个典型的软件工程任务可能涉及数十个文件的阅读、多次命令执行、反复的测试与修复循环——这些交互产生的 token 量很容易突破模型的上下文限制。Open-SWE 作为一个基于 LangGraph 构建的异步编码 Agent，必须在有限的 context window 中完成复杂的长时间任务。本章深入探讨 Open-SWE 如何管理上下文、在什么时候截断或压缩信息，以及为什么这些设计决策对 Agent 的可靠性至关重要。

## 13.1 上下文窗口的本质约束

每个大语言模型都有一个固定的上下文窗口大小。以 Claude Opus 为例，其上下文窗口为 200K tokens，但这并不意味着我们可以随意填充。Open-SWE 在模型初始化时设置了明确的 token 限制：

```python
# agent/server.py
model = make_model(
    "anthropic:claude-opus-4-6",
    temperature=0,
    max_tokens=20_000,
)
```

这里的 `max_tokens=20_000` 限制的是模型每次响应的最大输出 token 数，而不是输入上下文的大小。但这个参数的设置本身就反映了一个设计决策：Agent 的每次响应不应该过于冗长，因为过长的输出会迅速消耗后续轮次的可用上下文空间。

为什么这么设计？在长时间运行的编码任务中，Agent 可能需要进行 50 到 100 轮工具调用。如果每轮响应都产生大量 token，累积的对话历史会迅速耗尽上下文窗口。将单次输出限制在 20K tokens，既保证了 Agent 有足够空间进行详细的代码编写和推理，又为后续轮次留出了空间。

### 核心流程

上下文窗口的容量按优先级分配给四个主要消费者：

```
+------------------+  固定开销，每轮对话必须存在
| System Prompt    |  （工作环境 + 任务框架 + 工具定义 + AGENTS.md）
+------------------+
        |
        v
+------------------+  随对话轮次持续增长
| Message History  |  （Human/AI 消息 + 工具调用记录）
+------------------+
        |
        v
+------------------+  单次可能很大（测试输出、文件内容）
| Tool Results     |  （execute / read_file / grep 返回值）
+------------------+
        |
        v
+------------------+  每次响应上限 20K tokens
| LLM Response     |  （代码生成 + 推理 + 工具调用请求）
+------------------+

总量约束：Context Window ≤ 200K tokens
```

System Prompt 占据固定份额，Message History 随轮次累积，Tool Results 是最大的变量来源。LLM Response 设有 `max_tokens=20_000` 的硬上限，确保单次输出不会挤占后续轮次的可用空间。

**设计取舍：** 系统提示的完整性与对话历史空间之间存在根本性矛盾。Open-SWE 选择将 `AGENTS.md` 内容注入系统提示而非作为普通消息传递，确保 Agent 每轮都能"看到"项目规范，代价是压缩了对话历史的可用空间。这是"宁愿牺牲对话长度，也要保证行为一致性"的取舍——对于复杂的软件工程任务，遵循项目规范比记住更多历史消息更重要。Agent 可以通过重新读取文件来弥补遗忘的历史细节，但无法弥补系统提示中缺失的行为规范。

## 13.2 系统提示词的上下文预算

Open-SWE 的系统提示词（system prompt）是上下文窗口中最重要的固定开销。`construct_system_prompt()` 函数动态组装系统提示，包含工作环境说明、任务执行框架、工具定义、代码规范等多个模块：

```python
# agent/prompt.py
def construct_system_prompt(
    working_directory: str,
    linear_project_id: str | None = None,
    linear_team_key: str | None = None,
    agents_md: str | None = None,
) -> str:
    prompt_sections = [
        WORKING_ENVIRONMENT,
        TASK_EXECUTION_FRAMEWORK,
        TOOL_DEFINITIONS,
        CODE_STANDARDS,
        CRITICAL_REQUIREMENTS,
    ]

    if agents_md:
        prompt_sections.append(
            f"## Repository-Specific Guidelines\n\n{agents_md}"
        )

    return "\n\n".join(prompt_sections)
```

这个设计有一个微妙但重要的考量：`AGENTS.md` 文件的内容被动态注入到系统提示中。这意味着如果目标仓库有一个非常大的 `AGENTS.md` 文件，系统提示的 token 开销会显著增加，进而压缩可用于对话历史的空间。

为什么这么设计？将仓库特定的指南放在系统提示中而不是作为普通消息传递，是因为系统提示在每轮对话中都会被模型"看到"，确保 Agent 始终遵循项目规范。这是一种"宁愿牺牲对话历史空间，也要保证行为一致性"的权衡。

## 13.3 消息队列与上下文注入

Open-SWE 的一个独特设计是消息队列机制。当 Agent 正在执行长时间任务时，用户可能通过 Slack、Linear 或 GitHub 发送后续消息。这些消息不会丢失，而是被暂存在 LangGraph 的 store 中：

```python
# agent/middleware/check_message_queue.py
@before_model
async def check_message_queue_before_model(state, config):
    thread_id = config["configurable"]["thread_id"]
    store = config["configurable"]["store"]

    # 从 store 中读取排队的消息
    namespace = ("queue", thread_id)
    queued_items = await store.alist(namespace)

    if not queued_items:
        return None

    # 将排队消息转换为 HumanMessage 注入对话
    new_messages = []
    for item in queued_items:
        blocks = await _build_blocks_from_payload(item.value)
        new_messages.append(HumanMessage(content=blocks))
        # 处理后从队列中删除
        await store.adelete(namespace, item.key)

    return {"messages": new_messages}
```

每条注入的消息都会增加上下文的 token 使用量。`_build_blocks_from_payload` 函数处理多种格式的消息内容，包括文本和图像——图像内容经过 base64 编码后尤其占用大量 token。

为什么这么设计？相比于丢弃用户的后续消息或在任务完成后才处理它们，实时注入机制让 Agent 能够根据新信息调整行为。例如，用户可能在 Agent 实现功能的过程中补充了一个重要的边界条件。这种"中断感知"能力是生产级 Agent 的关键特性。

## 13.4 工具调用结果的上下文成本

在长时间运行的编码任务中，工具调用的结果是上下文膨胀的主要来源。一次 `execute` 命令调用（运行 shell 命令）可能返回大量的终端输出——测试日志、编译错误、文件内容等。

```python
# agent/prompt.py (工具定义片段)
TOOL_DEFINITIONS = """
## Tools

### execute
Run a shell command in the sandbox.
- timeout: Maximum execution time (default 300 seconds)
- Returns: stdout and stderr output

### fetch_url
Retrieve web page content as markdown.
- Returns: Converted markdown content (may be large)
"""
```

系统提示中对工具的使用有严格指导，目的之一就是控制上下文成本：

```python
# agent/prompt.py (代码规范片段)
CODE_STANDARDS = """
## Code Standards
- Never run full test suites — only related tests
- Concise docstrings (1 line preferred)
- Minimal inline comments
"""
```

"Never run full test suites" 这条规则有双重作用：既节省沙箱执行时间，又避免了大量测试输出填充上下文窗口。如果 Agent 运行了一个包含 2000 个测试用例的完整测试套件，输出结果可能就占用了数万 token。

## 13.5 Deep Agents 框架与上下文管理

Open-SWE 构建在 Deep Agents 框架之上，该框架由 LangChain 团队开发，为长时间运行的 Agent 提供了底层的上下文管理支持。Deep Agents 提供的文件操作工具（如 `read_file`、`list_directory`、`search`）在设计上考虑了上下文效率：

```python
# Deep Agents 框架内置工具的设计理念
# 文件读取工具不会一次性返回整个大文件
# 搜索工具返回匹配行及其上下文，而不是整个文件内容
# 目录列表工具提供结构化输出，而不是 ls -la 的原始格式
```

这种工具设计哲学直接影响上下文效率。如果 Agent 需要理解一个 500 行的 Python 文件，逐段读取比一次性加载要高效得多——因为 Agent 可能只需要修改其中的 10 行代码。

## 13.6 递归限制与上下文保护

Open-SWE 设置了 1000 次迭代的递归限制，作为防止 Agent 无限循环的安全阀：

```python
# agent/server.py
agent = get_deep_agent(
    model=model,
    tools=tools,
    middleware=middleware,
    system_prompt=system_prompt,
    recursion_limit=1000,
)
```

这个限制不仅防止了无限循环，也间接保护了上下文窗口。如果没有递归限制，一个陷入循环的 Agent 会持续累积对话历史，最终导致上下文溢出错误或（更糟的是）模型开始"遗忘"早期的重要指令。

为什么是 1000 而不是更小的数字？这个数字反映了复杂软件工程任务的实际需求。修复一个涉及多个文件、需要理解代码库结构、编写代码、运行测试、修复测试失败的问题，可能确实需要数百次工具调用。但 1000 次已经是一个非常保守的上限——超过这个数字几乎肯定意味着 Agent 陷入了某种循环。

## 13.7 状态检查点与上下文恢复

LangGraph 的一个核心特性是状态检查点（state checkpointing）。每次 Agent 执行一步操作后，完整的状态会被持久化存储：

```python
# LangGraph 的检查点机制（概念示意）
# 每个 graph node 执行后自动保存状态
# 状态包括：完整消息历史、工具调用记录、元数据
# 支持从任意检查点恢复执行
```

检查点机制与上下文管理的关系在于：当 Agent 因为某种原因中断（超时、错误、用户请求暂停）后重新启动时，它可以从上次检查点恢复，而不需要从头开始构建上下文。这对于长时间运行的任务至关重要——重新执行所有之前的步骤不仅浪费时间，还可能因为环境变化而产生不同的结果。

## 13.8 沙箱状态作为外部记忆

Open-SWE 的一个精妙设计是将沙箱环境本身作为一种"外部记忆"。Agent 不需要在上下文窗口中记住它之前编辑过的所有文件内容——这些变更已经持久化在沙箱的文件系统中。当 Agent 需要回顾之前的工作时，它可以重新读取文件：

```python
# agent/utils/sandbox_state.py
# 沙箱状态管理：跟踪 sandbox_id 和工作目录
# 持久化沙箱允许跨消息复用
# 如果沙箱不可达，自动重建并恢复仓库
```

```python
# agent/server.py（沙箱复用逻辑）
SANDBOX_BACKENDS: dict[str, Any] = {}

async def _get_or_create_sandbox(thread_id: str, config: dict):
    if thread_id in SANDBOX_BACKENDS:
        sandbox = SANDBOX_BACKENDS[thread_id]
        if await sandbox.is_reachable():
            return sandbox
    # 创建新沙箱或重连
    sandbox = await create_sandbox(sandbox_id=existing_id)
    SANDBOX_BACKENDS[thread_id] = sandbox
    return sandbox
```

为什么这么设计？与其让 Agent 在上下文中维护所有文件变更的完整记录（这会迅速耗尽 context window），不如利用沙箱文件系统作为"真实来源"。Agent 只需要记住它做了什么操作的概要，具体细节可以随时从文件系统中查阅。这是一种经典的"外部存储优于内部记忆"的架构模式。

## 13.9 消息内容规范化

`extract_text_content()` 工具函数处理不同模型 API 返回的消息格式差异，确保消息内容以高效的形式存储在对话历史中：

```python
# agent/utils/messages.py
def extract_text_content(content) -> str:
    if isinstance(content, str):
        return content.strip()

    if isinstance(content, list):
        texts = []
        for item in content:
            if isinstance(item, dict) and "text" in item:
                texts.append(item["text"])
        return " ".join(texts).strip()

    return ""
```

这个看似简单的函数实际上是上下文管理的一个关键组件。通过规范化消息格式，它防止了冗余的元数据（如 content type 标记、空的 image_url 字段等）占用宝贵的上下文空间。

## 13.10 子 Agent 与上下文隔离

Open-SWE 支持通过 Deep Agents 框架生成子 Agent（subagent）来处理并行子任务。每个子 Agent 拥有独立的上下文窗口：

```python
# 子 Agent 编排（概念示意）
# 主 Agent 可以 spawn 子 Agent 处理独立的子任务
# 每个子 Agent 有自己的 context window
# 子 Agent 完成后只返回结果摘要给主 Agent
```

这是一种非常高效的上下文管理策略。假设主 Agent 需要同时修复三个相互独立的 bug，它可以为每个 bug 生成一个子 Agent。每个子 Agent 独立使用自己的 context window 来理解和修复问题，最后只将简洁的结果返回给主 Agent。这样，主 Agent 的 context window 只需要容纳三个结果摘要，而不是三个完整的调试过程。

## 13.11 高效上下文使用的最佳实践

基于 Open-SWE 的设计，我们可以总结出几个 Agent 上下文管理的最佳实践：

1. **工具输出要精简**：设计工具时，返回结构化的、紧凑的结果，而不是原始的大段文本输出。

2. **利用外部存储**：文件系统、数据库、KV store 都可以作为 Agent 的"外部记忆"，避免所有信息都堆积在 context window 中。

3. **子 Agent 隔离**：将复杂任务分解为独立的子任务，每个子任务在自己的上下文空间中执行。

4. **系统提示要精炼**：系统提示是每轮对话都存在的固定开销，因此需要在完整性和简洁性之间取得平衡。

5. **设置合理的递归限制**：防止 Agent 陷入循环导致上下文溢出。

## 本章小结

上下文管理是构建可靠的长时间运行 Agent 的核心工程挑战之一。Open-SWE 通过多种策略来应对这一挑战：精心设计的系统提示控制固定开销，消息队列机制实现新信息的实时注入，工具设计遵循"最小输出"原则以控制上下文膨胀，递归限制防止无限循环导致的上下文溢出，状态检查点支持中断后的高效恢复，沙箱环境作为外部记忆减轻 context window 的压力，子 Agent 机制实现上下文隔离。这些设计共同构成了一个在有限 context window 约束下仍然能够处理复杂、长时间软件工程任务的 Agent 系统。理解这些设计决策，对于构建任何生产级 AI Agent 都具有重要的参考价值。
