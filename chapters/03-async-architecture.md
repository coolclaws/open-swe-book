# 第3章 异步架构设计（async/await 的选择）

> "Concurrency is not parallelism." —— Rob Pike

## 为什么编码 Agent 需要异步

在讨论 Open-SWE 的异步架构之前，让我们先理解一个编码 Agent 在实际运行中的时间分布。假设 Agent 处理一个中等复杂度的 Bug 修复任务，典型的操作序列如下：

| 操作 | 类型 | 耗时 |
|------|------|------|
| 调用 LLM 生成计划 | 网络 I/O | 2-5 秒 |
| 读取相关代码文件 | 磁盘 I/O | 1-10 毫秒 |
| 调用 LLM 分析代码 | 网络 I/O | 3-8 秒 |
| 搜索代码库 | CPU + 磁盘 | 50-200 毫秒 |
| 调用 LLM 生成补丁 | 网络 I/O | 5-15 秒 |
| 应用补丁到文件 | 磁盘 I/O | 1-5 毫秒 |
| 运行测试套件 | 子进程 I/O | 5-60 秒 |
| 调用 LLM 分析测试结果 | 网络 I/O | 2-5 秒 |

一个关键洞察浮现出来：Agent 超过 90% 的时间花在**等待**上——等待 LLM API 返回、等待测试进程完成。在同步模式下，CPU 在这些等待期间完全空闲。而在异步模式下，事件循环可以在等待一个 I/O 操作完成的同时启动另一个操作。

Open-SWE 选择 async-first 不是技术时尚，而是基于工作负载特征的理性选择。编码 Agent 是典型的 I/O bound 应用——计算密集型操作（如代码解析）占比极小，绝大部分时间消耗在网络和进程 I/O 上。Python 的 `asyncio` 正是为这类工作负载量身定做的并发模型。

## Python asyncio 基础：Open-SWE 的视角

Python 的 `asyncio` 基于协程（coroutine）和事件循环（event loop）两个核心概念。让我们通过 Open-SWE 中的实际代码来理解它们。

### 协程：可暂停的函数

```python
# open_swe/tools/llm.py
from langchain_openai import ChatOpenAI
from langchain_core.messages import BaseMessage, AIMessage


async def call_llm(
    messages: list[BaseMessage],
    model: str = "gpt-4",
    temperature: float = 0.0,
) -> AIMessage:
    """调用 LLM 并返回响应。

    这是一个协程函数——调用它不会立即执行，
    而是返回一个协程对象，等待 await 时才真正运行。
    """
    llm = ChatOpenAI(model=model, temperature=temperature)
    response = await llm.ainvoke(messages)
    return response
```

当 Python 解释器执行到 `await llm.ainvoke(messages)` 时，它不会阻塞当前线程。相反，它将控制权交还给事件循环，事件循环可以在 LLM 请求飞行中（in-flight）的同时执行其他就绪的协程。当 HTTP 响应返回时，事件循环恢复这个协程的执行，从 `await` 语句之后继续。

### 事件循环：调度中心

```python
# scripts/run_agent.py
import asyncio
from open_swe.agent.main import run_agent


def main():
    """同步入口——创建事件循环并运行异步主函数。"""
    result = asyncio.run(run_agent(
        task="Fix the TypeError in parse_config()",
        repo_path="/tmp/target-repo",
    ))
    print(f"Result: {result}")
```

`asyncio.run()` 做了三件事：创建一个新的事件循环、在其中运行指定的协程直到完成、然后关闭事件循环。在 Open-SWE 的设计中，`asyncio.run()` 只出现在最外层的脚本入口——整个 `open_swe/` 包内部永远不会调用它，因为包内部的代码运行时事件循环已经在运行了。

这个"只在入口处创建事件循环"的原则避免了一个常见的 Python 异步陷阱——嵌套事件循环。如果在一个已经运行的事件循环内部再调用 `asyncio.run()`，Python 会抛出 `RuntimeError: This event loop is already running`。通过在架构层面杜绝这种可能性，Open-SWE 避免了一整类难以调试的错误。

## 异步模式在代码库中的体现

### 核心流程

下面的 ASCII 图展示了 Python asyncio 事件循环驱动 Open-SWE 异步执行的核心流程：

```
+----------------+
|  Event Loop    |
| (asyncio.run)  |
+-------+--------+
        |
        v
+-------+--------+     +------------------+
| Schedule       |     |                  |
| Coroutine      +---->+ await I/O        |
| (e.g. call_llm)|     | (LLM API / disk) |
+----------------+     +--------+---------+
                                |
            [I/O pending]       |
                |               |
                v               |
+---------------+---+           |
| Event Loop runs   |           |
| other ready       |           |
| coroutines        |           |
+---------------+---+           |
                |               |
                v               v
        +-------+--------+-----+------+
        | I/O completes, resume       |
        | original coroutine          |
        +-------+---------------------+
                |
                v
        +-------+--------+
        | Return result  |
        | or schedule    |
        | next await     |
        +----------------+
```

这个循环的关键在于：当一个协程 `await` 某个 I/O 操作时，事件循环不会空转等待，而是切换到其他就绪的协程继续执行。对于 Open-SWE 来说，这意味着在等待 LLM API 响应的 3-8 秒窗口里，事件循环可以同时处理文件读取、日志写入或其他并发的工具调用。

### 模式一：异步工具执行

```python
# open_swe/tools/shell.py
import asyncio


@tool
async def shell_exec(
    command: str,
    repo_path: str,
    timeout: int = 30,
) -> dict[str, str | int]:
    """在仓库目录中执行 Shell 命令。

    使用 asyncio.create_subprocess_exec 代替 subprocess.run，
    确保命令执行不会阻塞事件循环。
    """
    try:
        process = await asyncio.create_subprocess_shell(
            command,
            cwd=repo_path,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(
            process.communicate(),
            timeout=timeout,
        )
        return {
            "stdout": stdout.decode("utf-8", errors="replace"),
            "stderr": stderr.decode("utf-8", errors="replace"),
            "returncode": process.returncode,
        }
    except asyncio.TimeoutError:
        process.kill()
        return {
            "stdout": "",
            "stderr": f"Command timed out after {timeout} seconds",
            "returncode": -1,
        }
```

这段代码展示了 `asyncio` 在子进程管理中的应用。`asyncio.create_subprocess_shell` 创建子进程但不阻塞事件循环——你可以在 `pytest` 运行的 60 秒等待中同时处理其他事务。`asyncio.wait_for` 为异步操作添加超时控制，这对于防止 Agent 卡死在无限循环的测试中至关重要。

超时控制是编码 Agent 的关键安全机制。LLM 生成的代码可能包含死循环、可能触发无限递归、可能等待永远不会到来的输入。没有超时控制的 Agent 在遇到这类问题时会永远挂起。`asyncio.wait_for` 提供了优雅的解决方案——超时后杀死子进程，返回错误信息，让 Agent 可以分析失败原因并尝试修复。

### 模式二：并发工具调用

```python
# open_swe/agent/nodes.py
import asyncio
from langchain_core.messages import ToolMessage


async def tool_node(state: AgentState) -> dict:
    """执行 Agent 请求的工具调用。

    当 Agent 在一次响应中请求多个工具调用时，
    这些调用会被并发执行而非顺序执行。
    """
    last_message = state["messages"][-1]
    tool_calls = last_message.tool_calls

    # 并发执行所有工具调用
    tasks = []
    for tc in tool_calls:
        tool_fn = TOOL_REGISTRY[tc["name"]]
        tasks.append(execute_tool(tool_fn, tc))

    results = await asyncio.gather(*tasks, return_exceptions=True)

    # 将结果转换为 ToolMessage
    tool_messages = []
    for tc, result in zip(tool_calls, results):
        if isinstance(result, Exception):
            content = f"Error: {type(result).__name__}: {str(result)}"
        else:
            content = str(result)
        tool_messages.append(
            ToolMessage(content=content, tool_call_id=tc["id"])
        )

    return {"messages": tool_messages}
```

`asyncio.gather` 是并发执行的核心原语。当 LLM 在一次响应中请求同时读取三个文件时，`gather` 确保三次文件读取并发启动，总耗时等于最慢的那一次（而非三次之和）。`return_exceptions=True` 参数确保一个工具的失败不会取消其他工具的执行——每个工具调用独立处理其错误。

### 模式三：异步上下文管理器

```python
# open_swe/utils/sandbox.py
import asyncio
from contextlib import asynccontextmanager


@asynccontextmanager
async def sandbox_environment(repo_path: str):
    """创建一个隔离的执行环境。

    使用异步上下文管理器确保资源（临时目录、进程）
    在任务完成或异常发生时被正确清理。
    """
    work_dir = await setup_workspace(repo_path)
    try:
        yield work_dir
    finally:
        await cleanup_workspace(work_dir)


async def setup_workspace(repo_path: str) -> str:
    """异步设置工作空间：克隆仓库、安装依赖。"""
    process = await asyncio.create_subprocess_exec(
        "git", "clone", "--depth", "1", repo_path, "/tmp/workspace",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    await process.communicate()
    return "/tmp/workspace"
```

`@asynccontextmanager` 是异步版本的上下文管理器——它确保即使在异步代码中出现异常，资源清理（如删除临时目录、终止子进程）也会被正确执行。这是 Open-SWE 防止资源泄漏的重要机制。

## 与同步方案的对比

为了直观理解异步架构的优势，让我们对比同一段逻辑的同步与异步实现：

```python
# 同步版本（假设的）
def run_agent_sync(task: str, repo_path: str) -> AgentResult:
    """同步版本：每个操作顺序执行。"""
    plan = call_llm_sync(build_plan_prompt(task))      # 阻塞 3 秒
    files = read_files_sync(extract_files(plan))        # 阻塞 10ms
    analysis = call_llm_sync(build_analysis(files))     # 阻塞 5 秒
    patch = call_llm_sync(build_patch_prompt(analysis)) # 阻塞 8 秒
    apply_patch_sync(repo_path, patch)                  # 阻塞 1ms
    test_result = run_tests_sync(repo_path)             # 阻塞 30 秒
    # 总耗时：~46 秒，全部串行
```

```python
# open_swe/agent/main.py
async def run_agent(task: str, repo_path: str) -> AgentResult:
    """异步版本：I/O 操作可以重叠。"""
    graph = build_agent_graph()
    state = AgentState(task=task, repo_path=repo_path, messages=[])
    result = await graph.ainvoke(state)
    return result
    # LangGraph 内部自动处理并发调度
```

在实际的 SWE-bench 评估中，一个任务通常涉及 15-40 次 Agent 循环迭代。如果每次迭代中有 2-3 个工具调用可以并发执行，异步架构的累积时间节省是非常可观的。

## 异步上下文中的错误处理

异步代码的错误处理比同步代码更微妙。Open-SWE 采用了几个关键策略：

### 策略一：结构化异常传播

```python
# open_swe/agent/nodes.py
async def agent_node(state: AgentState) -> dict:
    """Agent 节点：调用 LLM 决定下一步操作。"""
    try:
        response = await call_llm(
            messages=state["messages"],
            model=state.get("model", "gpt-4"),
        )
        return {"messages": [response]}
    except asyncio.TimeoutError:
        # LLM 调用超时——构造一条错误消息让 Agent 重试
        error_msg = AIMessage(
            content="I encountered a timeout. Let me try a simpler approach."
        )
        return {"messages": [error_msg], "error_count": state["error_count"] + 1}
    except Exception as e:
        # 未预期的错误——记录并安全终止
        logger.error(f"Agent node error: {e}", exc_info=True)
        raise
```

异步代码中的异常如果不被捕获，可能会"静默丢失"——特别是在 `asyncio.gather` 或 `asyncio.create_task` 创建的任务中。Open-SWE 的策略是：可恢复的错误（如超时、API 限流）在节点内部处理并转化为 Agent 可理解的消息；不可恢复的错误（如配置错误、网络断开）则向上传播由 LangGraph 框架处理。

### 策略二：取消传播（Cancellation Propagation）

```python
# open_swe/utils/timeout.py
import asyncio


async def run_with_budget(
    coro,
    time_budget: float,
    cleanup: callable = None,
):
    """在时间预算内执行协程，超时则取消。"""
    task = asyncio.create_task(coro)
    try:
        return await asyncio.wait_for(task, timeout=time_budget)
    except asyncio.TimeoutError:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        if cleanup:
            await cleanup()
        raise TimeoutError(f"Operation exceeded {time_budget}s budget")
```

当 Agent 的总执行时间超过预算时，需要优雅地取消所有正在进行的操作。`asyncio.CancelledError` 会沿着 `await` 链传播，确保每一层的 `finally` 块都有机会清理资源。这比粗暴地杀进程要安全得多。

### 策略三：重试与退避

```python
# open_swe/utils/retry.py
import asyncio
import random


async def retry_with_backoff(
    coro_fn,
    max_retries: int = 3,
    base_delay: float = 1.0,
    max_delay: float = 30.0,
):
    """带指数退避的异步重试。

    针对 LLM API 的限流（429）和临时故障（503）。
    """
    for attempt in range(max_retries + 1):
        try:
            return await coro_fn()
        except (RateLimitError, ServiceUnavailableError) as e:
            if attempt == max_retries:
                raise
            delay = min(base_delay * (2 ** attempt), max_delay)
            jitter = random.uniform(0, delay * 0.1)
            logger.warning(
                f"Attempt {attempt + 1} failed: {e}. "
                f"Retrying in {delay + jitter:.1f}s"
            )
            await asyncio.sleep(delay + jitter)
```

LLM API 调用是不可靠的——网络抖动、服务端限流、临时过载都可能导致单次调用失败。指数退避（exponential backoff）加随机抖动（jitter）是分布式系统中处理暂时性故障的标准模式。在异步上下文中，`asyncio.sleep` 不会阻塞事件循环——等待重试的同时，其他协程可以继续执行。

## 异步架构的代价与权衡

公平地说，异步架构也有其代价：

**调试复杂度增加。** 异步代码的调用栈不像同步代码那样线性可追踪。当一个 `await` 抛出异常时，堆栈追踪可能缺少关键的上下文信息。Open-SWE 通过丰富的结构化日志来弥补这一不足。

**心智模型的门槛。** 开发者需要理解协程、事件循环、任务取消等概念，才能安全地编写和修改 Open-SWE 的代码。这是一个不可忽视的入门门槛。

**同步库的兼容性。** 并非所有 Python 库都提供异步 API。当 Open-SWE 需要使用同步库时，必须通过 `asyncio.to_thread()` 将其包装为异步调用，避免阻塞事件循环：

```python
# open_swe/utils/compat.py
import asyncio


async def run_sync_in_thread(fn, *args, **kwargs):
    """将同步函数包装为异步调用。

    使用线程池执行同步代码，不阻塞事件循环。
    适用于没有异步 API 的第三方库。
    """
    return await asyncio.to_thread(fn, *args, **kwargs)


# 使用示例
async def parse_ast(file_content: str):
    """解析 Python AST——ast.parse 是同步的。"""
    import ast
    tree = await run_sync_in_thread(ast.parse, file_content)
    return tree
```

`asyncio.to_thread` 将同步函数放到线程池中执行，从事件循环的视角看它就是一个普通的异步操作。这是 Python 3.9+ 提供的标准桥接方案，比手动管理 `concurrent.futures.ThreadPoolExecutor` 更简洁。Open-SWE 将这个模式封装在 `run_sync_in_thread` 中，统一了整个代码库中同步-异步桥接的方式。

**设计取舍：** Open-SWE 选择 async-first 而非 sync-first 的架构，是一个影响深远的决策。sync-first 方案的优势在于代码更简单直观、调试更容易、对开发者的异步编程经验无要求，并且可以在后期通过线程池或 `concurrent.futures` 逐步引入并发。然而，在一个已经以同步方式构建的代码库中"渐进式"引入异步是极其痛苦的——`async` 的传染性意味着一旦底层函数变为异步，所有调用者都必须跟着改变。Open-SWE 从项目初期就选择 async-first，避免了这种"异步改造"的痛苦。代价是所有贡献者都必须熟悉 `async/await`、`asyncio.gather`、取消传播等概念，入门门槛更高。但考虑到编码 Agent 超过 90% 的时间花在 I/O 等待上，async-first 带来的并发能力不是锦上添花，而是性能的刚需。

### 异步调用链的关键路径

理解 Open-SWE 的异步架构，关键是掌握"同步/异步边界"在哪里：

```
同步世界 (HTTP Webhook 响应)
  │
  │  asyncio.run() 或 FastAPI 的 async endpoint
  ▼
异步世界 (整个 Agent 运行期间)
  │
  ├── await langgraph_client.runs.create(...)   ← 异步 HTTP
  ├── await asyncio.to_thread(sandbox.execute) ← 同步 SDK → 线程池
  ├── await asyncio.to_thread(sandbox.read_file)
  ├── await llm.ainvoke(messages)              ← 原生 async
  └── await asyncio.gather(tool1, tool2, ...)  ← 并发工具调用
  │
  │  BackgroundTask 结束，HTTP 响应早已返回
  ▼
GitHub/Slack/Linear 评论通知 (异步发送)
```

沙箱 SDK 调用（`sandbox.execute`、`sandbox.read_file`）是唯一需要通过 `asyncio.to_thread` 桥接的部分，因为这些 SDK 提供的是同步接口。所有 LangChain/LangGraph 相关的调用（LLM 推理、Store 操作、HTTP 请求）都有原生的 async 版本，可以直接 `await`。

## 性能影响的实际度量

在 SWE-bench 的评估场景中，异步架构的性能优势是可度量的。以下是一组典型的对比数据（概念性）：

```python
# open_swe/evaluation/benchmark.py
async def benchmark_concurrency():
    """测量并发工具调用的性能增益。"""
    files_to_read = ["src/main.py", "src/utils.py", "tests/test_main.py"]

    # 串行读取
    start = asyncio.get_event_loop().time()
    for f in files_to_read:
        await file_read(f, repo_path="/tmp/repo")
    serial_time = asyncio.get_event_loop().time() - start

    # 并行读取
    start = asyncio.get_event_loop().time()
    await asyncio.gather(*[
        file_read(f, repo_path="/tmp/repo")
        for f in files_to_read
    ])
    parallel_time = asyncio.get_event_loop().time() - start

    # 对于本地文件读取：差异微小
    # 对于 LLM API 调用：差异显著（3x-5x 加速）
```

对于本地文件操作，并发的收益较小（毫秒级别）。但对于 LLM API 调用——这是 Agent 运行时的主要瓶颈——并发可以带来 3-5 倍的吞吐量提升。当 Open-SWE 在 SWE-bench 上批量评估数百个实例时，这个加速的累积效果是巨大的。

## 异步架构的关键设计取舍

**设计取舍：为什么使用 `asyncio` 而非多线程（threading）来实现并发？**

Python 的 GIL（全局解释器锁）意味着多线程在 CPU 密集型任务中无法实现真正的并行。但 Agent 的主要瓶颈是 I/O（网络请求、子进程执行），GIL 在 I/O 等待期间会自动释放，多线程也能实现并发。`asyncio` 相比多线程的优势在于：更低的内存开销（协程比线程轻量 100 倍以上）、更显式的并发控制（`await` 是唯一的调度点，没有隐式切换）、更容易推理共享状态（单线程内的协程不存在数据竞争）。代价是 CPU 密集型任务会阻塞事件循环，需要用 `asyncio.to_thread` 转移到线程池（这也是 Open-SWE 的沙箱调用模式）。

**设计取舍：`asyncio.gather` 的并发工具调用 vs. 顺序执行的适用边界？**

并发调用（`asyncio.gather`）减少总等待时间，但增加了错误处理的复杂度：一个工具失败是否应该取消其他工具？依赖关系如何处理（工具 B 需要工具 A 的结果）？Open-SWE 的原则是：**输出相互独立的工具调用可以并发**（如同时读取多个文件、同时搜索多个模式），**有依赖关系的工具调用必须顺序**（如先搜索找到文件路径，再读取该文件）。LLM 在生成工具调用时会自然地将独立调用放在同一轮次，LangGraph 的工具节点并发执行该轮次的所有调用。

**设计取舍：为什么 `@asynccontextmanager` 而非 `try/finally` 直接管理资源？**

`try/finally` 是 Python 的基础资源管理模式，可读性高。但对于沙箱这样的资源（创建可能失败、清理需要确保执行），`@asynccontextmanager` 的优势在于：可以在 `async with` 语句中使用，支持错误传播的同时保证清理；可以方便地封装复杂的设置和清理逻辑；支持嵌套使用（如同时管理多个沙箱）。Open-SWE 的沙箱管理使用上下文管理器模式，确保无论 Agent 因何原因结束，沙箱都会被正确清理，不会产生计费孤儿资源。

**设计取舍：重试策略为什么使用指数退避而非固定间隔？**

LLM API 的限流（rate limit）和 GitHub API 的限速通常在短时间内会恢复，但如果所有被限流的客户端在同一时刻重试，会形成"重试风暴"再次触发限流。指数退避（每次重试等待时间加倍，如 1s→2s→4s→8s）配合随机抖动（jitter）能有效避免重试风暴，让服务器有时间恢复。固定间隔重试的问题是：如果间隔设太短会加剧 API 压力；设太长会不必要地增加等待时间。指数退避是这两个目标的最优平衡点。

## 本章小结

本章深入分析了 Open-SWE 的异步架构设计。编码 Agent 天然是 I/O 密集型应用，`async/await` 使得在等待 LLM 响应和子进程执行的同时可以处理其他任务。代码库中的核心异步模式包括：异步工具执行（`asyncio.create_subprocess_shell`）、并发工具调用（`asyncio.gather`，适用于输出独立的工具）、异步上下文管理器（`@asynccontextmanager`，用于沙箱生命周期管理）。错误处理采用结构化异常传播、取消传播、带指数退避的重试三层策略。异步架构的代价——调试复杂度、心智模型门槛、同步库兼容性——通过结构化日志、封装模式和 `asyncio.to_thread`（沙箱同步 SDK 的桥接方案）得到了有效缓解。
