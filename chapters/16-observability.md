# 第16章 可观测性与追踪（LangSmith）

> "You can't manage what you can't measure." —— Peter Drucker

自主编程 Agent 的一大挑战是它的行为不透明。一个 Agent 运行了 15 分钟后提交了一个 PR——在这 15 分钟里它做了什么？为什么选择了这种实现方案而不是另一种？每次 LLM 调用花了多少 token、多少时间？如果没有可观测性系统，回答这些问题几乎不可能。Open-SWE 深度集成了 LangSmith 作为其可观测性基础设施，提供了从单次工具调用到完整任务执行的全链路追踪能力。本章详细探讨这套可观测性系统的架构和实践。

## 16.1 为什么 Agent 需要可观测性

传统软件的调试相对直接：查看日志、设置断点、逐步跟踪代码执行。但 Agent 系统的调试面临独特的挑战：

1. **非确定性行为**：同样的输入在不同运行中可能产生不同的输出，因为 LLM 的推理过程具有随机性（即使 temperature=0 也可能有微小差异）
2. **长执行链**：一个任务可能涉及数十到数百次 LLM 调用和工具执行，手动追踪几乎不可能
3. **隐式决策**：Agent 的决策逻辑隐含在 LLM 的推理过程中，不像传统代码那样可以通过 if-else 分支明确看到
4. **成本不透明**：每次 LLM 调用都有 token 成本，不追踪就无法优化

Open-SWE 将 LangSmith 的追踪集成到了 Agent 架构的每一层，从基础设施配置到运行时的 trace URL 分享。

## 16.2 LangSmith 集成的基础配置

Open-SWE 通过环境变量配置 LangSmith 集成：

```python
# .env 配置文件
LANGSMITH_API_KEY=lsv2_pt_xxxxx
LANGSMITH_TENANT_ID_PROD=your-tenant-id
LANGSMITH_TRACING_PROJECT_ID_PROD=your-project-id
LANGSMITH_URL_PROD=https://smith.langchain.com
```

这些环境变量驱动了 trace URL 的生成逻辑：

```python
# agent/utils/langsmith.py
import logging
import os

logger = logging.getLogger(__name__)


def _compose_langsmith_url_base() -> str:
    """组装 LangSmith 追踪 URL 的基础路径。"""
    base = os.environ.get(
        "LANGSMITH_URL_PROD",
        "https://smith.langchain.com",
    )
    tenant_id = os.environ.get("LANGSMITH_TENANT_ID_PROD")
    project_id = os.environ.get("LANGSMITH_TRACING_PROJECT_ID_PROD")

    if not tenant_id or not project_id:
        raise ValueError(
            "LANGSMITH_TENANT_ID_PROD and "
            "LANGSMITH_TRACING_PROJECT_ID_PROD must be set"
        )

    return f"{base}/o/{tenant_id}/projects/p/{project_id}"


def get_langsmith_trace_url(run_id: str) -> str | None:
    """为指定运行生成可分享的追踪 URL。"""
    try:
        base_url = _compose_langsmith_url_base()
        return f"{base_url}/r/{run_id}?poll=true"
    except Exception as e:
        logger.warning(
            "Failed to compose LangSmith trace URL: %s", e
        )
        return None
```

将 LangSmith URL 构造逻辑封装为独立函数，而不是硬编码在各个触发器中，有两个好处：一是复用——Slack、Linear、GitHub 三个触发器都需要生成 trace URL；二是容错——`get_langsmith_trace_url` 优雅地处理了配置缺失的情况，返回 `None` 而不是抛出异常，确保 trace URL 的缺失不会中断 Agent 的正常工作。

## 16.3 追踪数据的层次结构

LangSmith 的追踪系统采用层次化结构来组织数据，与 Open-SWE 的 LangGraph 图执行天然对齐：

```
Run (顶层)
├── Graph Step 1: model_node
│   ├── LLM Call (anthropic:claude-opus-4-6)
│   │   ├── input_tokens: 5200
│   │   ├── output_tokens: 830
│   │   ├── latency_ms: 3400
│   │   └── model_response: {...}
│   └── Middleware: check_message_queue_before_model
│       ├── store.alist() call
│       └── result: no queued messages
├── Graph Step 2: tool_node
│   ├── Tool: execute
│   │   ├── input: {"command": "find . -name '*.py' | head -20"}
│   │   ├── output: "agent/server.py\nagent/prompt.py\n..."
│   │   └── latency_ms: 450
│   └── Middleware: ToolErrorMiddleware
│       └── status: success
├── Graph Step 3: model_node
│   ├── LLM Call
│   │   ├── input_tokens: 6800
│   │   ├── output_tokens: 1200
│   │   └── latency_ms: 4100
│   └── Middleware: ensure_no_empty_msg
│       └── result: has_tool_calls=True, pass
└── ... (更多步骤)
```

这种层次结构意味着你可以在不同粒度上分析 Agent 的行为：

- **宏观层面**：整个运行的总时长、总 token 消耗、最终结果
- **步骤层面**：每个图节点的执行时间、输入输出
- **调用层面**：单次 LLM 调用或工具调用的详细信息

### 核心流程

追踪数据从 Agent 执行到最终呈现的完整链路如下：

```
+-----------------+     +------------------+     +----------------+
| Agent Execution +---->| Callback Handler +---->| LangSmith API  |
| (图节点执行)     |     | (自动收集 trace)  |     | (数据上报)      |
+-----------------+     +------------------+     +-------+--------+
                                                         |
                                                         v
                                                +--------+---------+
                                                | Trace Storage    |
                                                | (持久化存储)      |
                                                +--------+---------+
                                                         |
                                                         v
                                              +----------+------------+
                                              | Dashboard / Analysis  |
                                              | (Web UI / SDK 查询)   |
                                              +-----------------------+
```

### 模块关系

可观测性技术栈的分层结构：

```
┌─────────────────────────────────────────────┐
│            Dashboard / Analysis             │  ← 可视化与查询
│  (LangSmith Web UI, SDK programmatic API)   │
├─────────────────────────────────────────────┤
│            Trace Storage                    │  ← 持久化层
│  (LangSmith 云端存储, 按项目隔离)            │
├─────────────────────────────────────────────┤
│            LangSmith API                    │  ← 数据传输层
│  (HTTPS 上报, 异步批量发送)                  │
├─────────────────────────────────────────────┤
│            Callback Handler                 │  ← 数据采集层
│  (LangChain 自动注入, 零配置)                │
├─────────────────────────────────────────────┤
│            Agent Execution                  │  ← 数据源
│  (LLM 调用 / 工具执行 / 中间件)              │
└─────────────────────────────────────────────┘
```

## 16.4 回调处理器与自动追踪

LangChain 和 LangGraph 通过回调处理器（callback handler）机制自动收集追踪数据。当 Open-SWE 使用 `make_model` 创建模型实例时，LangSmith 的追踪回调会自动注入：

```python
# agent/utils/model.py
from langchain.chat_models import init_chat_model

OPENAI_WEBSOCKET_BASE_URL = "wss://api.openai.com/v1/realtime"

def make_model(model: str, **kwargs):
    """创建带有 LangSmith 追踪的 LLM 实例。"""
    kw = dict(kwargs)
    if model.startswith("openai:"):
        kw["base_url"] = OPENAI_WEBSOCKET_BASE_URL
        kw["use_responses_api"] = True
    return init_chat_model(model, **kw)
```

`init_chat_model` 函数会自动检测 `LANGSMITH_API_KEY` 环境变量。如果存在，所有通过该模型实例的 LLM 调用都会被自动记录到 LangSmith。这意味着开发者不需要在每个调用点手动添加追踪代码——可观测性是"零配置"的。

显式的追踪代码（如 `with tracing_context()`）虽然灵活，但容易遗漏和不一致。通过回调机制自动注入追踪，确保了 100% 的调用覆盖率。对于 Agent 系统来说，这一点尤为重要——一个遗漏的追踪点可能意味着你永远无法理解某次异常行为的原因。

## 16.5 追踪 URL 的分发

Open-SWE 将 trace URL 作为人机协作的重要工具，在任务开始时通过原始触发平台分享给用户：

```python
# agent/webapp.py（Slack 触发器中的 trace URL 分享）
async def handle_slack_trigger(event, config):
    # 创建运行
    run = await langgraph_client.runs.create(
        thread_id=thread_id,
        assistant_id="agent",
        input={"messages": [HumanMessage(content=prompt)]},
        config=config,
    )

    # 生成并分享 trace URL
    trace_url = get_langsmith_trace_url(run["run_id"])
    if trace_url:
        await slack_client.chat_postMessage(
            channel=channel,
            thread_ts=thread_ts,
            text=(
                f"Working on it! "
                f"Track progress: {trace_url}"
            ),
        )
```

用户点击 trace URL 后可以在 LangSmith 的 web 界面中实时观察 Agent 的执行过程。`?poll=true` 参数使得页面会自动轮询更新，无需手动刷新。

## 16.6 性能监控与成本分析

LangSmith 追踪数据的一个重要用途是性能监控和成本分析。每次 LLM 调用都会记录 token 使用量和延迟：

```python
# LangSmith 追踪数据中的性能指标（概念示意）
trace_metrics = {
    "run_id": "run_abc123",
    "total_duration_s": 245.6,
    "total_llm_calls": 38,
    "total_tool_calls": 52,
    "token_usage": {
        "total_input_tokens": 185_000,
        "total_output_tokens": 42_000,
        "total_tokens": 227_000,
    },
    "cost_usd": {
        "input": 2.775,   # $15/M tokens
        "output": 3.150,   # $75/M tokens
        "total": 5.925,
    },
    "latency_breakdown": {
        "llm_time_s": 198.4,       # 80.8% 的时间在等待 LLM
        "tool_time_s": 41.2,       # 16.8% 的时间在执行工具
        "middleware_time_s": 6.0,   # 2.4% 的时间在中间件
    },
}
```

通过分析这些指标，团队可以发现优化机会：

- **LLM 调用次数过多**：可能是 Agent 陷入了不必要的循环
- **单次调用 token 过多**：可能是工具返回了过大的输出
- **工具延迟过高**：可能是沙箱命令执行效率低
- **成本异常**：可能是某些任务的复杂度超出预期

## 16.7 调试失败的运行

当 Agent 产生了不正确的结果时，LangSmith trace 是最重要的调试工具。一个典型的调试流程如下：

```python
# 使用 LangSmith SDK 程序化地分析失败的运行
from langsmith import Client

ls_client = Client()

# 获取最近失败的运行
runs = ls_client.list_runs(
    project_name="open-swe-production",
    filter='and(eq(status, "error"), gt(start_time, "2025-01-01"))',
    limit=10,
)

for run in runs:
    print(f"Run: {run.id}")
    print(f"  Error: {run.error}")
    print(f"  Duration: {run.end_time - run.start_time}")
    print(f"  Steps: {len(run.child_runs)}")

    # 分析每一步的详细信息
    for step in run.child_runs:
        if step.error:
            print(f"  Failed step: {step.name}")
            print(f"    Input: {step.inputs}")
            print(f"    Error: {step.error}")
```

LangSmith 的 web 界面提供了更直观的调试体验：你可以看到完整的对话历史、每次工具调用的输入输出、模型的推理过程。这对于理解"Agent 为什么做出了这个决定"至关重要。

## 16.8 对比分析与持续改进

LangSmith 支持对多个运行进行对比分析，这对于评估 Agent 的改进效果非常有用：

```python
# 对比不同版本的 Agent 性能
from langsmith import Client

client = Client()

# 获取旧版本和新版本的运行数据
old_runs = client.list_runs(
    project_name="open-swe-production",
    filter='eq(tags, "v1.2")',
)

new_runs = client.list_runs(
    project_name="open-swe-production",
    filter='eq(tags, "v1.3")',
)

# 计算关键指标
def compute_metrics(runs):
    durations = []
    token_counts = []
    success_count = 0
    for run in runs:
        durations.append(
            (run.end_time - run.start_time).total_seconds()
        )
        if run.outputs and run.outputs.get("success"):
            success_count += 1
        if run.total_tokens:
            token_counts.append(run.total_tokens)
    return {
        "avg_duration_s": sum(durations) / len(durations),
        "avg_tokens": sum(token_counts) / len(token_counts),
        "success_rate": success_count / len(durations),
    }

print("v1.2 metrics:", compute_metrics(old_runs))
print("v1.3 metrics:", compute_metrics(new_runs))
```

这种数据驱动的迭代方法让团队能够量化每次改进的效果：新的系统提示是否减少了 Agent 的平均步骤数？更换模型后是否降低了延迟？新增的中间件是否提高了成功率？

## 16.9 项目级追踪配置

Open-SWE 使用 LangSmith 项目（project）来组织追踪数据：

```python
# agent/utils/langsmith.py
def _compose_langsmith_url_base() -> str:
    base = os.environ.get(
        "LANGSMITH_URL_PROD",
        "https://smith.langchain.com",
    )
    tenant_id = os.environ.get("LANGSMITH_TENANT_ID_PROD")
    project_id = os.environ.get("LANGSMITH_TRACING_PROJECT_ID_PROD")

    if not tenant_id or not project_id:
        raise ValueError(
            "LANGSMITH_TENANT_ID_PROD and "
            "LANGSMITH_TRACING_PROJECT_ID_PROD must be set"
        )

    return f"{base}/o/{tenant_id}/projects/p/{project_id}"
```

项目的概念提供了逻辑隔离——你可以为不同的环境（开发、预发布、生产）或不同的用途（日常运行、SWE-bench 评估、性能测试）创建不同的项目，每个项目有独立的追踪数据和分析面板。

将项目 ID 存储在环境变量中而不是硬编码在代码中，使得同一份代码可以在不同环境中运行，追踪数据自动路由到正确的项目。这是十二要素应用（Twelve-Factor App）方法论中"配置外部化"原则的具体体现。

## 16.10 中间件追踪

Open-SWE 的每个中间件执行都被自动追踪。这对于理解中间件对 Agent 行为的影响非常重要：

```python
# 中间件追踪示例（在 LangSmith trace 中可见）
# check_message_queue_before_model
{
    "name": "check_message_queue_before_model",
    "type": "middleware",
    "inputs": {
        "thread_id": "thread_abc123",
    },
    "outputs": {
        "queued_messages": 2,
        "injected": True,
    },
    "latency_ms": 45,
}

# ensure_no_empty_msg
{
    "name": "ensure_no_empty_msg",
    "type": "middleware",
    "inputs": {
        "has_content": True,
        "has_tool_calls": True,
    },
    "outputs": {
        "action": "pass",
    },
    "latency_ms": 2,
}

# ToolErrorMiddleware
{
    "name": "ToolErrorMiddleware.awrap_tool_call",
    "type": "middleware",
    "inputs": {
        "tool_name": "execute",
        "tool_args": {"command": "python -m pytest tests/ -v"},
    },
    "outputs": {
        "status": "success",
    },
    "latency_ms": 12500,
}
```

通过中间件追踪，你可以回答一些关键问题：消息队列多久注入一次新消息？`ensure_no_empty_msg` 多久触发一次 `no_op` 注入？`ToolErrorMiddleware` 捕获了多少次错误？

## 16.11 延迟分析与优化

追踪数据的一个高价值应用是延迟分析。在 Agent 系统中，用户感知的延迟包括多个组件：

```python
# 延迟分析框架
def analyze_latency(trace):
    """分析单次运行的延迟构成。"""
    components = {
        "llm_inference": 0,
        "tool_execution": 0,
        "middleware": 0,
        "graph_overhead": 0,
    }

    for step in trace.child_runs:
        duration = (step.end_time - step.start_time).total_seconds()

        if step.run_type == "llm":
            components["llm_inference"] += duration
        elif step.run_type == "tool":
            components["tool_execution"] += duration
        elif "middleware" in step.name:
            components["middleware"] += duration
        else:
            components["graph_overhead"] += duration

    total = sum(components.values())
    # 计算各组件占比
    percentages = {
        k: f"{v / total * 100:.1f}%"
        for k, v in components.items()
    }

    return {
        "total_seconds": total,
        "components": components,
        "percentages": percentages,
    }

# 典型结果示例：
# {
#     "total_seconds": 180.0,
#     "percentages": {
#         "llm_inference": "78.3%",
#         "tool_execution": "18.4%",
#         "middleware": "1.8%",
#         "graph_overhead": "1.5%"
#     }
# }
```

在大多数情况下，LLM 推理时间占总延迟的 70-80%。这意味着优化 Agent 性能的最大杠杆在于减少 LLM 调用次数（通过更好的提示词减少不必要的步骤）和减少每次调用的 token 数（通过控制上下文大小）。

## 16.12 告警与监控集成

对于生产部署，可观测性不仅是事后调试，更是实时监控。LangSmith 的数据可以与现有的监控系统集成：

```python
# 基于 LangSmith 数据的告警示例
import asyncio
from langsmith import Client

async def monitor_agent_health():
    """定期检查 Agent 健康指标。"""
    client = Client()

    while True:
        recent_runs = list(client.list_runs(
            project_name="open-swe-production",
            filter='gt(start_time, "2025-01-20T00:00:00Z")',
            limit=100,
        ))

        if not recent_runs:
            await asyncio.sleep(300)
            continue

        # 计算错误率
        errors = [r for r in recent_runs if r.error]
        error_rate = len(errors) / len(recent_runs)

        if error_rate > 0.2:  # 20% 错误率阈值
            await send_alert(
                f"Agent error rate is {error_rate:.1%}. "
                f"Recent errors: {[r.error for r in errors[:3]]}"
            )

        # 计算平均成本
        avg_tokens = sum(
            r.total_tokens or 0 for r in recent_runs
        ) / len(recent_runs)

        if avg_tokens > 500_000:  # Token 使用量异常
            await send_alert(
                f"Average token usage is {avg_tokens:,.0f}, "
                f"exceeding threshold."
            )

        await asyncio.sleep(300)  # 每 5 分钟检查一次
```

## 可观测性系统的关键设计取舍

**设计取舍：为什么选择 LangSmith 而非 OpenTelemetry + 自建基础设施？**

OpenTelemetry（OTel）是业界通用的可观测性标准，支持接入 Jaeger、Zipkin、Grafana Tempo 等任意后端。LangSmith 是 LangChain 的专有产品，存在厂商锁定风险。但 LangSmith 提供了三个 OTel 方案无法开箱即用的能力：LLM-aware 的 trace 格式（原生展示 prompt/completion/token 而非通用 span）、与 LangGraph 图结构的深度集成（trace 自动按节点分组）、以及可共享的 trace URL（直接发送给用户作为进度报告）。对于 AI Agent 这个特定领域，专用可观测性工具的语义理解价值远超通用 OTel 的可移植性。

**设计取舍：为什么通过 Trace URL 主动分享给用户，而非只让开发者内部可见？**

大多数可观测性系统是"内向的"——只有开发者和运维人员能看到 trace 数据。Open-SWE 将 trace URL 直接发送给任务触发者（通过 `post_linear_trace_comment` 或 `post_slack_trace_reply`），让用户实时观察 Agent 的工作过程。这是一个"透明度优先"的取舍：用户可以看到 Agent 在做什么（增强信任），也可以更快地发现 Agent 是否偏离预期（减少等待时间）。代价是用户需要理解 LangSmith 界面，且 trace 中可能包含敏感的代码内容。

**设计取舍：为什么在 Trace 中包含完整的工具输出而非摘要？**

LangSmith trace 记录了完整的工具输入和输出，包括 Shell 命令的完整 stdout/stderr（可能有数千行）。替代方案是只记录摘要（如"pytest: 15 passed, 1 failed"）。完整记录的优势是调试时可以精确复现 Agent 所看到的信息；摘要的优势是减少存储成本和 trace 加载速度。Open-SWE 选择完整记录，因为在调试"Agent 为什么做出了错误决策"时，差一个字符的输出可能就是根本原因。存储成本相比调试效率来说不是主要考量。

**设计取舍：Trace URL 生成为什么要捕获所有异常而不是让错误传播？**

```python
# 文件: agent/utils/langsmith.py（概念化）
def get_langsmith_trace_url(run_id: str) -> str | None:
    try:
        return _compose_url(run_id)
    except Exception:
        logger.warning("Failed to generate trace URL")
        return None  # 静默失败，不影响主流程
```

Trace URL 生成是一个"锦上添花"的功能，其失败（如环境变量未配置）不应该影响 Agent 的主要工作流。如果让异常传播，一个错误配置的 LangSmith 环境会导致所有 Linear/Slack 通知失败。通过静默返回 `None` 并在上层检查 `if trace_url`，可观测性的可用性不影响 Agent 的功能完整性。这是"可观测性应该是辅助功能"原则的实践。

## 本章小结

可观测性是 Open-SWE 从实验项目走向生产系统的关键能力。通过深度集成 LangSmith，Open-SWE 实现了从单次 LLM 调用到完整任务执行的全链路追踪。层次化的 trace 结构与 LangGraph 的图执行模型天然对齐，使得每一步编排都是可审计的。`get_langsmith_trace_url()` 的静默失败设计（`agent/utils/langsmith.py`）确保可观测性基础设施的问题不影响 Agent 主功能。trace URL 的实时分享（通过 `post_linear_trace_comment` / `post_slack_trace_reply`）让用户能够观察 Agent 的工作过程，是"透明度优先"哲学的体现。性能指标和成本分析为持续优化提供了数据基础。对于任何计划在生产环境中部署 AI Agent 的团队来说，建立完善的可观测性系统不是可选的——它是必须的。
