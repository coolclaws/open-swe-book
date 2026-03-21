# 第4章 LangGraph 集成与 Agent 状态图

> "All models are wrong, but some are useful." —— George E.P. Box

## 什么是 LangGraph

LangGraph 是 LangChain 团队开发的一个**图驱动的 Agent 编排框架**。如果说 LangChain 提供了与 LLM 交互的基础原语（模型封装、Prompt 模板、工具定义），那么 LangGraph 提供的是将这些原语**组合成复杂工作流**的能力。

LangGraph 的核心抽象是 `StateGraph`——一个有向图，其中：

- **节点（Node）** 是执行函数，接收当前状态并返回状态更新
- **边（Edge）** 定义节点之间的转换逻辑
- **状态（State）** 是在所有节点之间共享的数据结构

这种模型与传统的 Agent 循环（`while True: action = llm(state); state = execute(action)`）相比，提供了更精细的控制力和更好的可观测性。

Open-SWE 选择 LangGraph 而非自建调度器，是一个经过深思熟虑的技术决策。自建调度器意味着需要自己实现状态管理、条件路由、检查点持久化、可观测性集成等基础设施——这些都是 LangGraph 开箱即用的能力。更重要的是，LangGraph 与 LangSmith（可观测性平台）的深度集成，使得 Agent 的每一步决策都可以被追踪、可视化和分析，这对于调试一个行为不确定的 AI Agent 至关重要。

## AgentState：状态的全局视图

在 LangGraph 中，状态（State）是图运行时的"共享黑板"。Open-SWE 的 `AgentState` 定义了 Agent 在整个执行过程中需要维护的所有信息：

```python
# open_swe/agent/state.py
from typing import TypedDict, Annotated
from langchain_core.messages import BaseMessage
from langgraph.graph.message import add_messages


class AgentState(TypedDict):
    """Agent 状态定义。

    每个字段代表 Agent 在执行过程中需要追踪的一个维度。
    所有节点都能读取完整状态，但只返回需要更新的字段。
    """
    # 对话历史——LLM 交互的核心
    messages: Annotated[list[BaseMessage], add_messages]

    # 任务上下文
    task: str                    # 原始任务描述（GitHub Issue）
    repo_path: str               # 目标仓库的本地路径

    # 规划状态
    plan: str | None             # 当前执行计划（自然语言）
    plan_steps: list[str]        # 计划分解为的具体步骤
    current_step_index: int      # 当前执行到第几步

    # 执行追踪
    files_modified: list[str]    # 已修改的文件列表
    files_read: list[str]        # 已读取的文件列表
    test_results: dict | None    # 最近一次测试结果

    # 控制变量
    iteration_count: int         # 当前迭代次数
    max_iterations: int          # 最大迭代限制
    error_count: int             # 连续错误次数
    should_finish: bool          # 是否应该结束
```

状态的设计体现了几个重要的架构决策：

**消息归约器（Reducer）的使用。** `Annotated[list[BaseMessage], add_messages]` 中的 `add_messages` 是一个归约函数。当一个节点返回 `{"messages": [new_msg]}` 时，LangGraph 不会用新值覆盖旧值，而是调用 `add_messages` 将新消息追加到现有列表中。这意味着每个节点只需要关心自己产生的新消息，无需维护完整的对话历史——框架自动处理合并。

**控制变量的显式化。** `iteration_count`、`max_iterations`、`error_count` 这些字段把 Agent 的运行约束显式地放入了状态中。这比在代码逻辑里硬编码 `if step > 30: break` 更灵活——你可以通过初始状态的配置来调整这些约束，而不需要修改代码。

**追踪字段的设计。** `files_modified` 和 `files_read` 不仅用于最终生成 Patch，还为 LLM 提供了重要的上下文——"我已经读过哪些文件、改过哪些文件"帮助 Agent 避免重复操作和遗漏关键信息。

## 节点定义：图的执行单元

### 核心流程

下面的 ASCII 图展示了 Open-SWE 状态图中节点之间的完整控制流，包括条件边的路由逻辑：

```
                    +-------------+
                    |   START     |
                    +------+------+
                           |
                           v
                    +------+------+
                    |   Planner   |  生成计划，注入 SystemMessage
                    +------+------+
                           |
                           | (static edge)
                           v
               +----+------+------+----+
               |    |    Agent    |    |
               |    +------+------+    |
               |           |           |
               |    [route_agent_output]
               |      /          \
               |     v            v
               | has tool    no tool calls
               | calls?      OR limit reached
               |   |              |
               |   v              v
               | +-+----------+  ++----------+
               | |   Tools    |  |    END     |
               | +--+---------+  +-----------+
               |    |
               |    | (static edge: results)
               +----+
                (loop)
```

条件边的路由优先级：
1. `iteration_count >= max_iterations` ---> END
2. `error_count >= 5` ---> END
3. LLM 响应包含 `tool_calls` ---> Tools 节点
4. LLM 响应无工具调用 ---> END（任务完成）

### 模块关系

AgentState 中的字段与各节点的读写关系如下：

```
AgentState 字段            Planner       Agent        Tools
─────────────────────────────────────────────────────────────
messages                   写入(plan)    读+写        写入(results)
task                       读取          -            -
repo_path                  读取          -            读取(注入)
plan / plan_steps          写入          -            -
current_step_index         写入          -            -
iteration_count            -             写入(+1)     -
max_iterations             -             -            -
error_count                -             写入(异常时)  -
files_modified             -             -            写入(追踪)
files_read                 -             -            写入(追踪)
test_results               -             -            写入
should_finish              -             -            -
```

每个节点只写入自己职责范围内的字段，读取所需的上下文字段。这种"最小写入"原则避免了节点之间的状态冲突，也使得每个节点可以独立测试——只需构造包含必要字段的 AgentState 即可。

Open-SWE 的状态图包含三个核心节点：`planner`、`agent`、`tools`。每个节点是一个异步函数，接收 `AgentState` 并返回状态更新的字典。

### Planner 节点

```python
# open_swe/agent/nodes.py
from open_swe.prompts.system import PLANNER_PROMPT
from open_swe.tools.llm import call_llm
from langchain_core.messages import SystemMessage, HumanMessage


async def planner_node(state: AgentState) -> dict:
    """规划节点：分析任务并生成执行计划。

    这个节点在图的执行开始时运行一次，
    为后续的 Agent 循环提供方向指引。
    """
    planner_messages = [
        SystemMessage(content=PLANNER_PROMPT),
        HumanMessage(content=f"Task: {state['task']}\nRepo: {state['repo_path']}"),
    ]

    response = await call_llm(planner_messages, temperature=0.0)

    # 解析计划为步骤列表
    plan_text = response.content
    steps = parse_plan_steps(plan_text)

    return {
        "plan": plan_text,
        "plan_steps": steps,
        "current_step_index": 0,
        "messages": [
            SystemMessage(content=build_system_prompt(state["task"], plan_text)),
        ],
    }
```

Planner 节点使用独立的 Prompt 和独立的 LLM 调用，而不是将规划混入 Agent 的主循环。这种分离有三个好处。第一，规划阶段可以使用不同的模型或温度参数——例如用 `temperature=0.0` 确保计划的确定性。第二，规划的 Prompt 可以独立优化，不受 Agent 主循环 Prompt 的干扰。第三，计划作为 `SystemMessage` 注入到后续对话中，为 Agent 提供了持久的上下文指引，不会随着对话的增长而被"遗忘"。

### Agent 节点

```python
# open_swe/agent/nodes.py
from langchain_openai import ChatOpenAI
from open_swe.tools.registry import get_tool_definitions


async def agent_node(state: AgentState) -> dict:
    """Agent 节点：调用 LLM 决定下一步操作。

    LLM 基于当前状态（对话历史、计划、工具结果）
    决定是调用工具还是结束任务。
    """
    llm = ChatOpenAI(
        model="gpt-4",
        temperature=0.0,
    ).bind_tools(get_tool_definitions())

    response = await llm.ainvoke(state["messages"])

    return {
        "messages": [response],
        "iteration_count": state["iteration_count"] + 1,
    }
```

Agent 节点是最简洁的——它只做一件事：把当前对话历史发给绑定了工具的 LLM，让 LLM 决定下一步。所有的复杂性都编码在了消息历史（包含了任务描述、计划、之前的工具调用及结果）和工具定义中。

这种"瘦节点"设计是 LangGraph 的惯用模式。节点本身不包含复杂的条件逻辑——条件逻辑由边（Edge）来处理。这使得每个节点的职责单一、易于测试，也使得图的控制流更加显式和可追踪。

### Tool 节点

```python
# open_swe/agent/nodes.py
import asyncio
from langchain_core.messages import ToolMessage
from open_swe.tools.registry import TOOL_REGISTRY


async def tool_node(state: AgentState) -> dict:
    """工具节点：执行 Agent 请求的工具调用。

    支持并发执行多个工具调用。
    每个工具的结果封装为 ToolMessage 返回。
    """
    last_message = state["messages"][-1]
    tool_calls = last_message.tool_calls

    if not tool_calls:
        return {"messages": []}

    async def execute_single_tool(tc: dict) -> ToolMessage:
        tool_name = tc["name"]
        tool_args = tc["args"]
        tool_fn = TOOL_REGISTRY.get(tool_name)

        if tool_fn is None:
            return ToolMessage(
                content=f"Error: Unknown tool '{tool_name}'",
                tool_call_id=tc["id"],
            )

        try:
            # 注入 repo_path——Agent 不需要每次都指定
            if "repo_path" not in tool_args:
                tool_args["repo_path"] = state["repo_path"]
            result = await tool_fn.ainvoke(tool_args)
            return ToolMessage(content=str(result), tool_call_id=tc["id"])
        except Exception as e:
            return ToolMessage(
                content=f"Error executing {tool_name}: {str(e)}",
                tool_call_id=tc["id"],
            )

    tool_messages = await asyncio.gather(*[
        execute_single_tool(tc) for tc in tool_calls
    ])

    # 追踪文件操作
    new_modified = list(state["files_modified"])
    new_read = list(state["files_read"])
    for tc in tool_calls:
        file_path = tc["args"].get("file_path", "")
        if tc["name"] in ("file_write", "file_edit"):
            if file_path and file_path not in new_modified:
                new_modified.append(file_path)
        elif tc["name"] == "file_read":
            if file_path and file_path not in new_read:
                new_read.append(file_path)

    return {
        "messages": list(tool_messages),
        "files_modified": new_modified,
        "files_read": new_read,
    }
```

Tool 节点有几个值得注意的设计选择。第一，`repo_path` 的自动注入——Agent（LLM）不需要在每次工具调用中重复指定仓库路径，这减少了 Token 消耗和出错概率。第二，错误被封装为 `ToolMessage` 而非抛出异常——这让 Agent 有机会从错误中恢复（例如文件路径拼错了，可以搜索正确路径后重试）。第三，文件操作的追踪是自动的——节点在转发工具结果的同时，静默更新了状态中的文件追踪列表。

## 边的路由：控制流的核心

如果节点是图的"执行单元"，那么边就是图的"控制流"。Open-SWE 的状态图中最关键的是 Agent 节点之后的条件边：

```python
# open_swe/graph/routing.py
from langgraph.graph import END


def route_agent_output(state: AgentState) -> str:
    """路由函数：决定 Agent 节点之后的下一步。

    可能的路由目标：
    - "tools": Agent 请求了工具调用，转到 Tool 节点执行
    - "finish": Agent 决定任务完成，结束执行
    - "error": 达到错误或迭代限制，强制终止
    """
    last_message = state["messages"][-1]

    # 检查是否达到迭代上限
    if state["iteration_count"] >= state["max_iterations"]:
        return "finish"

    # 检查连续错误次数
    if state["error_count"] >= 5:
        return "finish"

    # 检查 Agent 是否请求了工具调用
    if hasattr(last_message, "tool_calls") and last_message.tool_calls:
        return "tools"

    # Agent 没有请求工具调用——认为任务完成
    return "finish"
```

```python
# open_swe/graph/builder.py
from langgraph.graph import StateGraph, END
from open_swe.graph.routing import route_agent_output


def build_agent_graph(checkpointer=None):
    """构建完整的 Agent 状态图。"""
    graph = StateGraph(AgentState)

    # 注册节点
    graph.add_node("planner", planner_node)
    graph.add_node("agent", agent_node)
    graph.add_node("tools", tool_node)

    # 静态边
    graph.set_entry_point("planner")
    graph.add_edge("planner", "agent")
    graph.add_edge("tools", "agent")

    # 条件边——Agent 节点之后的路由
    graph.add_conditional_edges(
        source="agent",
        path=route_agent_output,
        path_map={
            "tools": "tools",
            "finish": END,
        },
    )

    return graph.compile(checkpointer=checkpointer)
```

路由逻辑被抽取为独立函数（`route_agent_output`）而非内联在图定义中，是为了可测试性。你可以单独对路由函数编写单元测试——构造不同的 `AgentState`，验证路由结果是否符合预期。这比在集成测试中间接验证路由逻辑要高效得多。

路由函数中的优先级顺序也值得注意：迭代上限检查 > 错误限制检查 > 工具调用检查 > 默认结束。这确保了即使 LLM"认为"自己还需要继续工作，系统层面的安全约束也能强制终止执行。这是人类控制（human oversight）在 Agent 架构中的具体体现。

## 检查点机制：状态的持久化

LangGraph 提供了 `Checkpointer` 接口，允许在图的每个节点执行后自动保存状态快照。这对 Open-SWE 的意义是多方面的：

```python
# open_swe/graph/checkpointing.py
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver


async def create_checkpointed_graph():
    """创建带检查点的 Agent 图。

    每次节点执行后，状态会被持久化到 SQLite。
    这支持了中断恢复和历史回溯。
    """
    async with AsyncSqliteSaver.from_conn_string(
        "checkpoints.db"
    ) as checkpointer:
        graph = build_agent_graph(checkpointer=checkpointer)
        return graph


async def resume_from_checkpoint(graph, thread_id: str):
    """从检查点恢复执行。

    当 Agent 因超时或异常中断时，
    可以从最近的检查点恢复，而不是从头开始。
    """
    config = {"configurable": {"thread_id": thread_id}}
    state = await graph.aget_state(config)
    if state.values:
        result = await graph.ainvoke(None, config)
        return result
    else:
        raise ValueError(f"No checkpoint found for thread {thread_id}")
```

在 SWE-bench 评估中，一个 Agent 运行可能持续数分钟，涉及数十次 LLM 调用。如果在第 25 次迭代时因为 API 限流而中断，没有检查点意味着需要从第 1 次迭代重新开始——浪费时间和 API Token。检查点机制使得从中断点恢复成为可能。

更重要的是，检查点为**可观测性和调试**提供了基础。通过回溯到任意检查点，开发者可以精确地观察 Agent 在某个时刻的完整状态——它看到了什么消息、执行了什么计划、修改了哪些文件。这对于理解"Agent 为什么做了一个错误的决策"至关重要。

## 图结构与 Agent 行为的关系

Open-SWE 的状态图虽然结构上很简单（三个节点、四条边），但它编码了 Agent 行为的几个关键模式：

### 模式一：Plan-then-Execute

```
planner → agent → tools → agent → tools → ... → END
```

图的入口是 `planner`，它只执行一次。这确保了 Agent 在开始动手之前先形成全局计划。计划通过 `SystemMessage` 注入到后续的对话中，持续影响 Agent 的行为。

### 模式二：ReAct Loop

```
agent → tools → agent → tools → ... （循环）
```

`agent` 和 `tools` 之间的循环实现了 ReAct（Reasoning + Acting）模式：Agent 推理并选择工具 → 执行工具 → Agent 观察结果并推理下一步 → 执行下一个工具 → ... 这个循环直到 Agent 认为任务完成（不再请求工具调用）或达到迭代上限。

### 模式三：Graceful Degradation

```
agent → [迭代超限] → END
agent → [连续错误] → END
```

路由函数中的安全检查确保了 Agent 不会无限循环。即使 LLM 陷入了重复行为或持续产生错误，系统也会在可控的范围内终止。

## 扩展图结构

LangGraph 的一大优势是图结构的可扩展性。以下是几个可能的扩展方向：

```python
# open_swe/graph/extended_builder.py（扩展示例）
def build_extended_graph():
    """扩展的 Agent 状态图——添加代码审查和测试验证节点。"""
    graph = StateGraph(AgentState)

    graph.add_node("planner", planner_node)
    graph.add_node("agent", agent_node)
    graph.add_node("tools", tool_node)
    graph.add_node("reviewer", review_node)      # 新增：代码审查
    graph.add_node("test_runner", test_node)      # 新增：测试验证

    graph.set_entry_point("planner")
    graph.add_edge("planner", "agent")
    graph.add_edge("tools", "agent")

    # Agent 完成后，先审查再测试
    graph.add_conditional_edges(
        "agent",
        route_agent_output,
        {
            "tools": "tools",
            "review": "reviewer",
            "finish": END,
        },
    )

    graph.add_conditional_edges(
        "reviewer",
        route_review_result,
        {
            "approved": "test_runner",
            "revise": "agent",        # 审查不通过，返回修改
        },
    )

    graph.add_conditional_edges(
        "test_runner",
        route_test_result,
        {
            "passed": END,
            "failed": "agent",        # 测试失败，返回修改
        },
    )

    return graph.compile()
```

这种扩展方式不需要修改现有节点的代码——只需要添加新节点和新边。现有的 `agent_node`、`tool_node` 完全不感知 `reviewer` 和 `test_runner` 的存在。这种低耦合的特性是 LangGraph 图模型相比手写调度逻辑的核心优势。

## 图的可视化与调试

LangGraph 提供了将图结构导出为可视化格式的能力：

```python
# scripts/visualize_graph.py
from open_swe.graph.builder import build_agent_graph


def export_graph_image():
    """将 Agent 状态图导出为 PNG 图片。"""
    graph = build_agent_graph()
    png_data = graph.get_graph().draw_mermaid_png()
    with open("agent_graph.png", "wb") as f:
        f.write(png_data)
```

在调试 Agent 行为时，可视化图结构配合 LangSmith 的执行追踪，可以清晰地看到：Agent 在哪个节点做了什么决策、状态在每一步如何变化、哪条边被选中以及为什么。这种可观测性是理解和改进 Agent 行为的基础。

## 关键设计取舍汇总

理解 Open-SWE 的 LangGraph 集成，需要理解背后的设计取舍：

**设计取舍：为什么选择 LangGraph 而非手写 ReAct 循环？**

手写 ReAct 循环（`while True: action = llm(); execute(action)`）更简单直接，代码量更少。但 LangGraph 提供了四个手写循环无法轻易复制的能力：状态检查点持久化（支持任务中断和恢复）、图结构可视化（通过 `draw_mermaid_png` 导出）、LangSmith 自动集成（每个节点自动生成 trace）、中间件系统（在节点执行前后注入行为）。对于生产级的长时间任务，这些能力不是"加分项"而是"必要条件"。

**设计取舍：`AgentState` 为什么用 TypedDict 而非 Pydantic BaseModel？**

Pydantic BaseModel 提供了运行时数据验证和更丰富的类型注解。但 LangGraph 的 `StateGraph` 对 TypedDict 的支持更原生——状态更新使用字典的浅合并语义，而非 Pydantic 的字段设置。`Annotated[list[BaseMessage], add_messages]` 这样的 Reducer 语法也是为 TypedDict 设计的。使用 TypedDict 减少了框架适配的摩擦，代价是失去了 Pydantic 的验证能力。

**设计取舍：路由函数为什么检查 `iteration_count` 而非依赖 LLM 主动停止？**

理想情况下，LLM 在任务完成时会主动停止（不再发出工具调用）。但 LLM 可能因为"我还有更多要检查的事情"而永不停止，或者陷入重复工具调用的循环。通过在路由函数中显式检查 `iteration_count >= max_iterations`，系统提供了一个不依赖 LLM 行为的安全终止机制。这体现了"永远不要完全信任 LLM 的自我调节能力"的设计原则。

**设计取舍：检查点使用 SQLite 而非 Redis 等分布式存储？**

`AsyncSqliteSaver` 是单机的持久化方案，在多节点部署时无法共享状态。但对于 Open-SWE 的典型使用场景（单机或小团队部署），SQLite 的零配置、事务保证和高可靠性远比 Redis 的分布式能力更实用。需要扩展时，LangGraph 提供了替换 checkpointer 的接口，无需修改业务代码。

## 本章小结

本章深入分析了 Open-SWE 如何利用 LangGraph 的 StateGraph 来编排 Agent 的行为。`AgentState` TypedDict 定义了 Agent 的全局状态视图，使用 `add_messages` 归约器自动管理对话历史。三个核心节点——Planner（规划）、Agent（决策）、Tools（执行）——各自承担单一职责，通过条件边连接形成 Plan-then-Execute 和 ReAct Loop 两种行为模式。路由函数内置了迭代上限和错误限制两道安全约束，确保 Agent 行为可控。检查点机制（`AsyncSqliteSaver`）支持中断恢复和执行回溯。图的结构化设计使得扩展新节点（如代码审查、测试验证）无需修改现有代码——新节点和新边直接叠加在现有图结构之上。LangGraph 与 LangSmith 的深度集成提供了从单次工具调用到完整任务的全链路可观测性。
