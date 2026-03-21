# 第12章 错误处理与重试机制

> "一个系统的健壮性不取决于它是否会出错，而取决于它在出错时如何应对。"
> —— Michael T. Nygard, 《Release It!》

## 引言

在一个涉及 LLM API 调用、远程沙箱执行、GitHub API 交互和多种外部服务集成的系统中，错误是不可避免的。网络超时、API 限流、沙箱连接中断、命令执行失败——任何一个环节都可能出错。Open-SWE 的错误处理设计不是试图消灭错误，而是构建一个能够优雅应对错误的弹性系统。本章将深入分析 Open-SWE 的错误处理模式：`ToolErrorMiddleware` 如何将异常转化为自修复信号、沙箱重建机制如何处理连接中断、重试策略如何应对瞬态故障，以及贯穿整个设计的"让代理从错误中学习"哲学。

## 12.1 核心设计哲学：错误是信息，不是灾难

Open-SWE 错误处理的核心设计哲学可以用一句话概括：**将异常转化为 LLM 可理解的反馈信号，让代理自主决定如何应对**。

传统软件系统中，未处理的异常导致程序崩溃。但在代理系统中，工具执行失败不应该中断整个代理运行——它应该成为代理对话上下文中的一条信息，让 LLM 据此调整策略。

这个理念在 `ToolErrorMiddleware` 中得到了最清晰的体现：

```python
# agent/middleware/tool_error_handler.py
"""Tool error handling middleware.

Wraps all tool calls in try/except so that unhandled exceptions are
returned as error ToolMessages instead of crashing the agent run.
"""

class ToolErrorMiddleware(AgentMiddleware):
    """Normalize tool execution errors into predictable payloads.

    Catches any exception thrown during a tool call and converts it into
    a ToolMessage with status="error" so the LLM can see the failure and
    self-correct, rather than crashing the entire agent run.
    """

    async def awrap_tool_call(self, request, handler):
        try:
            return await handler(request)
        except Exception as e:
            logger.exception(
                "Error during tool call handling; request=%r", request
            )
            data = _to_error_payload(e, request)
            return ToolMessage(
                content=json.dumps(data),
                tool_call_id=_get_tool_call_id(request),
                status="error",
            )
```

### 核心流程

错误从发生到被 Agent 消化的完整链路：

```
+------------+      +-----------+      +---------------------+      +------------------+
| Tool Call  | ---> | Exception | ---> | ToolErrorMiddleware | ---> | ToolMessage      |
| 工具调用   |      | 抛出异常  |      | 捕获并转化          |      | (status="error") |
+------------+      +-----------+      +---------------------+      +------------------+
                                                                          |
                                                                          v
                                       +---------------+      +------------------+
                                       | Retry/Adjust  | <--- | LLM Analysis     |
                                       | 重试或调整策略 |      | 分析错误类型与原因|
                                       +---------------+      +------------------+
```

异常不会导致 Agent 崩溃，而是被转化为 LLM 可理解的结构化消息，由 LLM 自主决定下一步行动（重试、换方法、或报告错误）。

### 模块关系

错误处理体系按职责分为三个层次：

```
+-------------------------------------------------------+
|  ToolErrorMiddleware（最外层异常捕获网）                  |
|  捕获所有工具异常 -> 转化为 ToolMessage(error)           |
+-------------------------------------------------------+
|  业务级错误处理                                          |
|  - Git 操作：输出截断 + PR 冲突回退                      |
|  - 沙箱连接：自动重建 + 哨兵值并发控制                    |
|  - 消息队列：静默失败，不中断 Agent                      |
+-------------------------------------------------------+
|  底层 SDK 重试                                          |
|  - LLM API：指数退避 + 抖动（LangChain 内置）            |
|  - 沙箱 SDK：连接重试（提供商内置）                       |
+-------------------------------------------------------+
```

每一层处理不同粒度的错误，上层保障 Agent 运行不中断，中层处理业务逻辑特有的故障模式，底层应对瞬态网络问题。

**设计取舍：** 将工具异常"吞掉"并转化为 ToolMessage 看似违反了"不要吞异常"的编程最佳实践，但在 Agent 系统中这是正确的选择。传统系统中异常向上传播是因为没有能够理解并处理错误的"智能调用者"；而 Agent 系统中 LLM 正是这样的智能调用者——它能阅读错误消息、推断根因、选择替代方案。代价是调试变得更困难（异常不再直接暴露给系统开发者），因此 `logger.exception()` 的配合使用至关重要，确保完整堆栈追踪仍然记录在日志中。

这个设计决策反映了代理系统与传统系统的根本差异。在传统系统中，错误通常意味着需要人类干预——查看日志、修复代码、重新部署。但在代理系统中，LLM 具有推理能力，它可以：

1. **理解错误原因**：阅读错误消息并推断出根本原因。
2. **选择替代方案**：如果一种方法失败了，尝试另一种方法。
3. **修复自身错误**：如果是自己生成的代码有 bug，修改后重试。
4. **知道何时放弃**：如果错误是不可恢复的，报告给用户而非继续尝试。

将异常"吞掉"并转化为 ToolMessage 的做法看似违反了"不要吞异常"的编程最佳实践，但在代理上下文中，这正是正确的做法——LLM 就是那个能理解并处理错误的"高层调用者"。

## 12.2 错误载荷的结构化设计

`_to_error_payload` 函数将异常转化为结构化的 JSON 数据，包含错误信息、错误类型和状态：

```python
# agent/middleware/tool_error_handler.py
def _to_error_payload(
    e: Exception, request: ToolCallRequest | None = None
) -> dict[str, str]:
    """Convert an exception to a structured error payload.

    Includes the error message, exception type, and optionally
    the tool name for context.
    """
    data: dict[str, str] = {
        "error": str(e),
        "error_type": e.__class__.__name__,
        "status": "error",
    }
    tool_name = _extract_tool_name(request)
    if tool_name:
        data["name"] = tool_name
    return data
```

这个结构包含三个关键字段：

- **`error`**：人类和 LLM 都可读的错误描述。
- **`error_type`**：异常类的名称（如 `TimeoutError`、`RuntimeError`、`FileNotFoundError`），帮助 LLM 判断错误的类别。
- **`name`**：触发错误的工具名称，帮助 LLM 确定是哪个工具失败了。

### 为什么包含 error_type

错误类型对 LLM 的决策至关重要。`TimeoutError` 意味着可以通过增加超时时间重试；`FileNotFoundError` 意味着需要检查文件路径；`PermissionError` 意味着可能需要 `chmod` 或使用不同的路径。通过提供结构化的错误类型，LLM 可以做出更精确的应对决策，而不仅仅是"重试一次看看"。

## 12.3 工具名称提取的防御性编程

提取工具名称的代码展示了防御性编程的典范。`ToolCallRequest` 的内部结构可能随框架版本变化，代码通过多种路径尝试提取名称：

```python
# agent/middleware/tool_error_handler.py
def _get_name(candidate: object) -> str | None:
    """Extract a tool name from various object types."""
    if not candidate:
        return None
    if isinstance(candidate, str):
        return candidate
    if isinstance(candidate, dict):
        name = candidate.get("name")
    else:
        name = getattr(candidate, "name", None)
    return name if isinstance(name, str) and name else None


def _extract_tool_name(request: ToolCallRequest | None) -> str | None:
    """Try multiple attribute paths to find the tool name."""
    if request is None:
        return None
    for attr in ("tool_call", "tool_name", "name"):
        name = _get_name(getattr(request, attr, None))
        if name:
            return name
    return None
```

这段代码依次尝试 `request.tool_call`、`request.tool_name` 和 `request.name` 三个属性路径，每个路径都处理了值可能是 `str`、`dict` 或对象的情况。

这种"多路径探测"的模式在框架代码中特别有价值。LangGraph 和 LangChain 框架在快速迭代中，内部数据结构可能在不同版本间有细微变化。通过穷举可能的属性路径而非硬编码单一路径，代码获得了对框架版本变化的弹性。即使 `ToolCallRequest` 的结构在未来版本中改变，只要新属性名在已知路径列表中，代码仍然能正常工作。

## 12.4 沙箱连接中断与自动重建

沙箱是远程的云端容器，网络中断、容器超时、提供商故障都可能导致连接丢失。Open-SWE 实现了自动检测和重建机制：

```python
# agent/server.py
from langsmith.sandbox import SandboxClientError

# 在尝试使用缓存的沙箱时检测连接故障
if repo_owner and repo_name:
    try:
        repo_dir = await _clone_or_pull_repo_in_sandbox(
            sandbox_backend, repo_owner, repo_name, github_token
        )
    except SandboxClientError:
        logger.warning(
            "Cached sandbox is no longer reachable for thread %s, "
            "recreating sandbox",
            thread_id,
        )
        sandbox_backend, repo_dir = await _recreate_sandbox(
            thread_id, repo_owner, repo_name,
            github_token=github_token
        )
```

`_recreate_sandbox` 函数完成了完整的重建流程：

```python
# agent/server.py
async def _recreate_sandbox(
    thread_id: str,
    repo_owner: str,
    repo_name: str,
    *,
    github_token: str | None,
) -> tuple[SandboxBackendProtocol, str]:
    """Recreate a sandbox and clone the repo after a connection failure.

    Clears the stale cache entry, sets the SANDBOX_CREATING sentinel,
    creates a fresh sandbox, and clones the repo.
    """
    # 1. 清除过期的缓存条目
    SANDBOX_BACKENDS.pop(thread_id, None)

    # 2. 设置 "创建中" 哨兵值，防止并发创建
    await client.threads.update(
        thread_id=thread_id,
        metadata={"sandbox_id": SANDBOX_CREATING},
    )

    try:
        # 3. 创建新的沙箱
        sandbox_backend = await asyncio.to_thread(create_sandbox)

        # 4. 重新克隆仓库
        repo_dir = await _clone_or_pull_repo_in_sandbox(
            sandbox_backend, repo_owner, repo_name, github_token
        )
    except Exception:
        logger.exception("Failed to recreate sandbox after connection failure")
        # 5. 失败时重置哨兵值
        await client.threads.update(
            thread_id=thread_id,
            metadata={"sandbox_id": None},
        )
        raise

    return sandbox_backend, repo_dir
```

沙箱重建机制体现了"优雅降级"（graceful degradation）的设计原则。当检测到沙箱不可达时，系统不是直接报错终止，而是尝试创建新的沙箱并恢复工作环境。虽然代理之前在旧沙箱中安装的依赖和做的中间修改会丢失（新沙箱是全新的环境），但至少代理可以继续工作，而不是完全卡住。

`SANDBOX_CREATING` 哨兵值的使用是一个巧妙的并发控制机制。在分布式环境中，同一个 thread 的多个请求可能同时到达。哨兵值确保只有一个请求会创建沙箱，其他请求会通过 `_wait_for_sandbox_id` 等待创建完成。

## 12.5 并发等待与超时保护

当一个请求检测到沙箱正在创建中时，它需要等待创建完成。`_wait_for_sandbox_id` 实现了带超时的轮询等待：

```python
# agent/server.py
SANDBOX_CREATION_TIMEOUT = 180  # 3 分钟
SANDBOX_POLL_INTERVAL = 1.0  # 每秒轮询一次

async def _wait_for_sandbox_id(thread_id: str) -> str:
    """Wait for sandbox_id to be set in thread metadata.

    Polls thread metadata until sandbox_id is set to a real value
    (not the creating sentinel).

    Raises:
        TimeoutError: If sandbox creation takes too long.
    """
    elapsed = 0.0
    while elapsed < SANDBOX_CREATION_TIMEOUT:
        sandbox_id = await get_sandbox_id_from_metadata(thread_id)
        if sandbox_id is not None and sandbox_id != SANDBOX_CREATING:
            return sandbox_id
        await asyncio.sleep(SANDBOX_POLL_INTERVAL)
        elapsed += SANDBOX_POLL_INTERVAL

    raise TimeoutError(
        f"Timeout waiting for sandbox creation for thread {thread_id}"
    )
```

3 分钟的超时和 1 秒的轮询间隔是经过权衡的参数：

- **3 分钟超时**：沙箱创建通常需要几十秒，3 分钟留出了足够的余量来应对提供商的偶发延迟。
- **1 秒轮询**：频率足够高以快速检测到创建完成，又不会对元数据存储造成过大的查询压力。

## 12.6 Git 操作的错误处理

Git 操作有其特有的错误模式。Open-SWE 的 `_run_git` 函数通过检查退出码并截断输出来处理错误：

```python
# agent/utils/github.py
def _run_git(sandbox_backend, repo_dir: str, git_command: str) -> str:
    full_command = f"cd {shlex.quote(repo_dir)} && git {git_command}"
    result = sandbox_backend.execute(full_command)

    if result.exit_code != 0:
        raise RuntimeError(
            f"Git command failed (exit code {result.exit_code}): "
            f"{result.output[:200] if result.output else ''}"
        )
    return result.output
```

输出截断到 200 个字符是一个重要的防御措施。某些 Git 操作（如 `git diff` 在大规模变更时）可能产生数兆字节的输出。如果将全部输出包含在错误消息中，可能会消耗大量内存并超出 LLM 的 context window。

PR 创建时的冲突处理展示了更精细的错误恢复逻辑：

```python
# agent/utils/github.py（概念性示意）
async def create_github_pr(
    repo_owner, repo_name, github_token,
    title, head_branch, base_branch, body
):
    """Create a draft PR with fallback to finding existing PR."""
    try:
        # 尝试创建新 PR
        response = await _github_api_post(
            f"/repos/{repo_owner}/{repo_name}/pulls",
            json={
                "title": title,
                "head": head_branch,
                "base": base_branch,
                "body": body,
                "draft": True,
            },
            token=github_token,
        )
        return response["html_url"]
    except Exception as e:
        if "already exists" in str(e).lower():
            # PR 已存在，查找并返回已有 PR
            existing = await _find_existing_pr(
                repo_owner, repo_name, github_token, head_branch
            )
            if existing:
                return existing["html_url"]
        raise
```

PR 冲突是代理工作流中的常见场景——代理可能在之前的尝试中已经创建了 PR，再次调用时不应该报错，而应该找到并返回已有的 PR。这种"先尝试，遇到冲突则回退到查找"的模式比"先检查再创建"更加健壮，因为后者存在检查与创建之间的竞争条件（Time of Check to Time of Use, TOCTOU）。

## 12.7 中间件链的错误传播

Open-SWE 的中间件按照注册顺序执行：

```python
# agent/server.py
middleware=[
    ToolErrorMiddleware(),
    check_message_queue_before_model,
    ensure_no_empty_msg,
    open_pr_if_needed,
]
```

`ToolErrorMiddleware` 被放在第一位是有意为之——它作为最外层的异常捕获网，确保任何中间件或工具执行中的未处理异常都不会泄漏到代理运行的顶层。

`check_message_queue_before_model` 中间件的错误处理展示了另一种模式——静默失败而非传播异常：

```python
# agent/middleware/check_message_queue.py（错误处理逻辑概要）
@before_model
async def check_message_queue_before_model(state, runtime):
    """Check for queued messages before model call.

    Errors are logged but not propagated — missing a queued message
    is less harmful than crashing the agent.
    """
    try:
        store = get_store()
        if store is None:
            logger.debug("No store access, skipping message queue check")
            return None

        # 从 store 中获取排队的消息...
        pending = await store.get(namespace, key)
        if pending:
            # 处理消息并注入到代理状态
            await store.delete(namespace, key)
            return {"messages": [formatted_message]}

    except Exception:
        logger.exception("Error checking message queue")
        return None  # 静默失败，不中断代理运行
```

并非所有错误都需要同等对待。消息队列检查失败意味着代理可能错过一条中间反馈消息，但代理仍然可以基于原始任务描述继续工作。如果将这个错误传播出去导致代理崩溃，损失远大于错过一条消息。这种"按错误严重程度分级处理"的策略是弹性系统设计的关键原则。

## 12.8 重试策略与指数退避

虽然 Open-SWE 自身的代码中没有显式的指数退避实现（它依赖于 LLM API 客户端和沙箱 SDK 内置的重试逻辑），但理解这些底层重试机制对于理解系统的整体弹性至关重要。

LLM API 调用的重试由 LangChain 的模型客户端处理：

```python
# agent/utils/model.py（概念性示意）
def make_model(model_name: str, temperature: float = 0, max_tokens: int = 20_000):
    """Create an LLM model instance with built-in retry logic.

    The underlying LangChain client handles:
    - Rate limiting (429 responses) with exponential backoff
    - Server errors (500/502/503) with retry
    - Network timeouts with retry
    """
    return init_chat_model(
        model_name,
        temperature=temperature,
        max_tokens=max_tokens,
    )
```

指数退避的典型实现模式如下：

```python
# 指数退避的标准模式（通用示意）
import asyncio
import random

async def retry_with_backoff(
    func,
    max_retries: int = 5,
    base_delay: float = 1.0,
    max_delay: float = 60.0,
):
    """Retry a function with exponential backoff and jitter.

    Args:
        func: Async function to retry.
        max_retries: Maximum number of retry attempts.
        base_delay: Initial delay in seconds.
        max_delay: Maximum delay cap in seconds.
    """
    for attempt in range(max_retries):
        try:
            return await func()
        except (TimeoutError, ConnectionError) as e:
            if attempt == max_retries - 1:
                raise
            # 指数退避 + 随机抖动
            delay = min(base_delay * (2 ** attempt), max_delay)
            jitter = random.uniform(0, delay * 0.1)
            await asyncio.sleep(delay + jitter)
```

### 为什么需要抖动（jitter）

指数退避中的随机抖动是为了避免"惊群效应"（thundering herd）。如果多个代理实例同时遇到 API 限流并都在相同的延迟后重试，它们的重试请求会再次同时到达，导致又一轮限流。随机抖动打散了重试的时间点，减少了并发冲突。

## 12.9 断路器模式（Circuit Breaker）

虽然 Open-SWE 代码中没有显式的断路器实现，但沙箱重建机制实际上体现了断路器的思想：

```python
# agent/server.py（断路器模式的隐式实现）
# 正常状态：使用缓存的沙箱后端
sandbox_backend = SANDBOX_BACKENDS.get(thread_id)

if sandbox_backend:
    try:
        # "闭合"状态：正常使用
        repo_dir = await _clone_or_pull_repo_in_sandbox(
            sandbox_backend, repo_owner, repo_name, github_token
        )
    except SandboxClientError:
        # "断开"状态：检测到故障，切换到重建路径
        sandbox_backend, repo_dir = await _recreate_sandbox(
            thread_id, repo_owner, repo_name,
            github_token=github_token,
        )
        # 重建成功后回到"闭合"状态
        SANDBOX_BACKENDS[thread_id] = sandbox_backend
```

概念上，这段代码实现了三个状态的转换：

1. **闭合（Closed）**：使用缓存的沙箱后端，正常执行操作。
2. **断开（Open）**：检测到 `SandboxClientError`，放弃当前后端。
3. **半开（Half-Open）**：创建新沙箱并尝试克隆仓库，如果成功则回到闭合状态。

## 12.10 让代理从错误中学习

Open-SWE 最深层的错误处理哲学是"让代理从错误中学习"。当工具返回错误时，LLM 不仅可以理解错误本身，还能从错误模式中学习调整策略：

```python
# 典型的自修复对话流程

# LLM 第一次尝试：路径错误
# -> execute("cd /repo && python -m pytest tests/test_auth.py")
# -> 返回: {"error": "FileNotFoundError: tests/test_auth.py", ...}

# LLM 分析错误后调整策略：先确认文件位置
# -> ls("tests/")
# -> 返回: test_authentication.py, test_api.py, ...

# LLM 第二次尝试：使用正确的文件名
# -> execute("cd /repo && python -m pytest tests/test_authentication.py")
# -> 返回: All tests passed
```

这个流程之所以可能，正是因为 `ToolErrorMiddleware` 将 `FileNotFoundError` 转化为了 LLM 可读的错误消息，而非让代理直接崩溃。错误消息中的 `error_type: FileNotFoundError` 和 `error: tests/test_auth.py` 给了 LLM 足够的信息来推断正确的下一步操作。

这种设计的核心洞察是：**LLM 的强项不在于第一次就做对，而在于根据反馈快速调整**。一个经过良好训练的 LLM 在看到 `FileNotFoundError` 后会立即想到使用 `ls` 来确认正确的文件名，看到 `TimeoutError` 后会考虑增加超时参数，看到 `SyntaxError` 后会检查自己生成的代码有无语法错误。

将错误视为反馈信号而非终止条件，让 Open-SWE 的代理具备了类似于人类开发者的"调试能力"——遇到问题，分析原因，尝试修复，验证结果。这种能力是自主编程代理最核心的价值之一。

## 12.11 日志与可观测性

Open-SWE 使用 Python 的标准 `logging` 模块在错误处理的每个关键节点记录日志：

```python
# agent/middleware/tool_error_handler.py
logger = logging.getLogger(__name__)

# 在异常捕获时记录完整的堆栈追踪
logger.exception("Error during tool call handling; request=%r", request)

# agent/server.py
# 在关键操作点记录信息
logger.info("Creating new sandbox for thread %s", thread_id)
logger.warning("Cached sandbox is no longer reachable for thread %s", thread_id)
logger.exception("Failed to create sandbox or clone repo")
```

`logger.exception` 的使用确保了即使异常被 `ToolErrorMiddleware` 吞掉，完整的堆栈追踪仍然记录在日志中，便于开发者事后分析。与 LangSmith 的集成提供了更高层次的可观测性——每个工具调用的输入、输出、延迟和错误都可以在 LangSmith dashboard 中追踪。

## 错误处理的关键设计取舍

**设计取舍：ToolErrorMiddleware 为什么把异常转为 ToolMessage 而非直接 raise？**

直接 raise 会让 LangGraph 的图执行引擎感知到异常并终止整个 Agent 运行——这对单次工具失败来说代价太高。但将所有异常都转为"可恢复信号"（ToolMessage with status="error"）也有风险：某些异常（如 OOM 或沙箱被强制销毁）是不可恢复的，LLM 可能会在一个永远失败的工具上无限重试。Open-SWE 通过两层保护解决这个问题：ToolErrorMiddleware 处理可恢复的工具异常，递归限制（1000 步）作为不可恢复情况的终极安全阀。

**设计取舍：沙箱重建使用哨兵值（`SANDBOX_CREATING`）而非锁（`asyncio.Lock`）协调并发？**

`asyncio.Lock` 是 Python 协程并发的标准互斥机制，更直接易理解。但在 Agent 的使用场景下，哨兵值有两个优势：第一，`SANDBOX_CREATING` 状态是持久化在字典中的（即使 async 上下文切换也不会丢失），而 Lock 在异常情况下可能死锁；第二，哨兵值允许等待者通过轮询（`while SANDBOX_BACKENDS[id] == SANDBOX_CREATING`）来等待，每次等待间隙可以检查超时条件（`SANDBOX_CREATION_TIMEOUT`），这比 Lock 的阻塞等待更灵活。代价是需要手动实现等待逻辑，代码比 `async with lock:` 更复杂。

**设计取舍：为什么对 Git 命令输出截断为 200 字符而非让 LLM 看到完整错误？**

完整的 Git 错误输出（特别是网络错误时的详细 SSL 栈追踪）可能有数千行，会占用大量 context window。截断为 200 字符的目的是：保留错误类型和关键信息（通常在前几行），同时控制 token 消耗。

```python
# 文件: agent/utils/github.py L15-22（截断逻辑）
def _run_git(sandbox_backend, repo_dir: str, command: str) -> ExecuteResponse:
    result = sandbox_backend.execute(f"cd {repo_dir} && {command}")
    if result.exit_code != 0:
        raise RuntimeError(
            f"Git command failed (exit code {result.exit_code}): "
            f"{result.output[:200] if result.output else ''}"  # 截断为 200 字符
        )
    return result
```

200 字符足以包含"fatal: repository '...' not found"或"error: failed to push some refs"这类关键错误信息，让 LLM 理解失败原因并采取相应措施。

**设计取舍：为什么错误消息的 `status="error"` 字段比 `content` 中的文本更重要？**

LLM 在解析 ToolMessage 时，主要依赖 `content` 字段的文本内容来理解发生了什么。但 `status="error"` 字段是给 LangGraph 框架用的元数据——框架可以基于此字段做路由决策（例如，在测试模式下遇到工具错误时立即终止）。区分"人看的内容"（content 文本）和"机器看的元数据"（status 字段）是工具接口设计的良好实践，两者服务于不同的消费者。

## 本章小结

本章深入分析了 Open-SWE 的错误处理与重试机制。`ToolErrorMiddleware`（`agent/middleware/tool_error_handler.py`）是整个错误处理体系的核心，它将任何工具执行异常转化为 LLM 可理解的结构化 ToolMessage（`status="error"`），使代理能够自主分析和应对失败。沙箱连接中断通过 `_recreate_sandbox()`（`agent/server.py`）自动重建，并发创建通过哨兵值 `SANDBOX_CREATING` 和轮询等待机制协调。Git 操作的错误处理通过截断输出（200 字符）防止内存溢出（`agent/utils/github.py` 的 `_run_git`），PR 冲突通过 `_find_existing_pr` 优雅回退。中间件按严重程度分级处理错误——关键错误（工具执行失败）被转化为反馈信号，非关键错误（消息队列检查失败）被静默吞掉。底层提供了指数退避 + 随机抖动的重试机制防止"惊群效应"。整个设计的核心哲学是"让代理从错误中学习"——错误不是终止条件，而是驱动代理自我修正的反馈信号。
