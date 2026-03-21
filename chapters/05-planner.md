# 第5章 任务规划与分解（Planner）

> "Plans are worthless, but planning is everything." —— Dwight D. Eisenhower

## 为什么 Agent 需要规划

一个没有规划能力的编码 Agent 会怎样？它会直接跳进代码，凭直觉修改第一个看起来相关的文件，遇到测试失败就随机尝试修复，最终在迭代上限内未能收敛。这不是假设——早期的 Agent 实验中，缺乏规划能力是失败的主要原因之一。

人类软件工程师在面对一个 Bug 时，第一反应不是打开编辑器开始改代码。他会先阅读 Issue 描述，理解问题的症状和上下文；然后在脑中形成假设——"这可能是参数验证的问题"或"这看起来像是并发竞争条件"；接着确定需要检查哪些文件、修改哪些函数、如何验证修复是否正确。这个心理过程就是"规划"。

Open-SWE 将这个规划过程显式化，作为 Agent 状态图中的第一个节点执行。

将规划作为独立的、前置的步骤（而非混入 Agent 主循环），有三个核心原因。第一，**减少搜索空间**。没有计划的 Agent 在每一步都面临"接下来做什么"的开放式选择——可以读任何文件、搜索任何关键词、修改任何代码。计划将这个搜索空间缩小到一条具体的路径。第二，**提供长期上下文**。在一个 20 步的执行过程中，Agent 对话历史中的早期消息可能被"注意力稀释"——LLM 对最近的几轮对话印象最深。但计划作为 `SystemMessage` 持续存在，不会被淡化。第三，**支持可评估的中间产物**。计划本身可以被审查和评估——在 Agent 真正开始修改代码之前，就可以判断它的方向是否正确。

## 规划的 Prompt 工程

### 核心流程

规划节点在 Agent 状态图中的执行流程如下：

```
Task Input
  +---> Repo Structure Scan
          +---> Planner Prompt Build
                  +---> LLM Call (temperature=0.0)
                          +---> Plan Parse (regex + fallback)
                                  +---> Agent Context Init (SystemMessage + state)
```

规划阶段的核心是 Prompt 设计。Open-SWE 使用专门的 Planner Prompt 来引导 LLM 生成结构化的执行计划：

```python
# open_swe/prompts/planner.py
PLANNER_SYSTEM_PROMPT = """You are a senior software engineer analyzing a GitHub issue.
Your task is to create a detailed, step-by-step plan to resolve this issue.

## Guidelines for Planning

1. **Understand Before Acting**: Start by identifying which files and components
   are relevant to the issue. Don't assume - verify.

2. **Minimal Changes**: Plan the smallest possible change that correctly fixes
   the issue. Avoid unnecessary refactoring.

3. **Verification Strategy**: Every plan must include a step to verify the fix,
   typically by running existing tests or writing a minimal reproduction.

4. **Incremental Approach**: Break complex changes into small, testable steps.
   Each step should leave the codebase in a valid state.

## Output Format

Provide your plan as a numbered list of concrete steps. Each step should specify:
- What action to take (read, search, edit, test)
- Which files or components are involved
- What you expect to find or achieve

Example:
1. Read `src/parser.py` to understand the current parsing logic
2. Search for usages of `parse_config()` to understand call sites
3. Edit `src/parser.py` to add input validation in `parse_config()`
4. Run `pytest tests/test_parser.py` to verify the fix
"""

PLANNER_USER_TEMPLATE = """## Issue Description
{task}

## Repository
Path: {repo_path}

## Repository Structure (top-level)
{repo_structure}

Please analyze this issue and create a step-by-step resolution plan.
"""
```

这个 Prompt 的设计体现了几个关键的 Prompt 工程原则：

**角色设定（Role Framing）。** "You are a senior software engineer" 不是装饰性的——研究表明，角色设定会影响 LLM 的输出质量。"senior" 这个修饰词倾向于让模型生成更审慎、更系统性的计划，而非急于动手的冲动方案。

**负面约束（Negative Constraints）。** "Don't assume - verify" 和 "Avoid unnecessary refactoring" 是明确告诉模型不要做什么。在 Agent 场景中，LLM 有过度修改的倾向——它可能会"顺手"重构一段不相关的代码，导致 diff 过大且引入新风险。负面约束帮助控制这种倾向。

**输出格式的显式要求。** "numbered list of concrete steps" 配合示例，确保了输出的结构化。非结构化的计划（如散文式描述）难以被后续逻辑解析和追踪。

**上下文注入。** `{repo_structure}` 变量将仓库的顶层目录结构注入 Prompt，给 LLM 提供了文件系统的全局视图。没有这个信息，LLM 只能基于 Issue 描述猜测代码在哪里——猜错意味着浪费多次工具调用来定位文件。

## 规划节点的实现

让我们看看规划逻辑在代码层面的完整实现：

```python
# open_swe/agent/nodes.py
import os
from langchain_core.messages import SystemMessage, HumanMessage, AIMessage
from open_swe.prompts.planner import PLANNER_SYSTEM_PROMPT, PLANNER_USER_TEMPLATE
from open_swe.prompts.system import AGENT_SYSTEM_PROMPT
from open_swe.tools.llm import call_llm


async def planner_node(state: AgentState) -> dict:
    """规划节点：分析任务、生成计划、初始化 Agent 上下文。

    这个节点在整个图执行中只运行一次（作为入口节点），
    其输出为后续的 Agent 循环建立基础上下文。
    """
    # 1. 获取仓库结构概览
    repo_structure = await get_repo_structure(state["repo_path"])

    # 2. 构建规划 Prompt
    planner_messages = [
        SystemMessage(content=PLANNER_SYSTEM_PROMPT),
        HumanMessage(content=PLANNER_USER_TEMPLATE.format(
            task=state["task"],
            repo_path=state["repo_path"],
            repo_structure=repo_structure,
        )),
    ]

    # 3. 调用 LLM 生成计划
    plan_response = await call_llm(
        planner_messages,
        model=state.get("planner_model", "gpt-4"),
        temperature=0.0,
    )

    plan_text = plan_response.content

    # 4. 解析计划步骤
    plan_steps = parse_plan_steps(plan_text)

    # 5. 构建 Agent 的系统提示（包含计划）
    agent_system_prompt = AGENT_SYSTEM_PROMPT.format(
        task=state["task"],
        plan=plan_text,
    )

    # 6. 返回状态更新
    return {
        "plan": plan_text,
        "plan_steps": plan_steps,
        "current_step_index": 0,
        "messages": [
            SystemMessage(content=agent_system_prompt),
            HumanMessage(content=f"Begin working on the task. Your plan:\n{plan_text}"),
        ],
    }


async def get_repo_structure(repo_path: str, max_depth: int = 2) -> str:
    """获取仓库的目录结构概览。

    限制深度以避免输出过长，但足以理解项目的模块划分。
    """
    import asyncio

    process = await asyncio.create_subprocess_exec(
        "find", repo_path,
        "-maxdepth", str(max_depth),
        "-type", "f",
        "-not", "-path", "*/.git/*",
        "-not", "-path", "*/__pycache__/*",
        "-not", "-path", "*/node_modules/*",
        stdout=asyncio.subprocess.PIPE,
    )
    stdout, _ = await process.communicate()
    files = stdout.decode().strip().split("\n")

    # 转换为相对路径
    rel_files = [
        os.path.relpath(f, repo_path)
        for f in files if f.strip()
    ]
    return "\n".join(sorted(rel_files))
```

这段代码的执行流程是清晰的：获取仓库结构 → 构建 Prompt → 调用 LLM → 解析计划 → 初始化 Agent 上下文。每一步都有明确的输入输出，便于独立测试。

### 计划解析

```python
# open_swe/agent/plan_parser.py
import re


def parse_plan_steps(plan_text: str) -> list[str]:
    """从 LLM 输出中解析出结构化的计划步骤。

    支持多种常见的编号格式：
    1. Step description
    1) Step description
    - Step description
    * Step description
    """
    lines = plan_text.strip().split("\n")
    steps = []

    # 匹配编号行
    step_pattern = re.compile(
        r"^\s*(?:\d+[\.\)]\s*|[-*]\s+)(.+)$"
    )

    for line in lines:
        match = step_pattern.match(line)
        if match:
            step_text = match.group(1).strip()
            if step_text:
                steps.append(step_text)

    # 如果正则解析失败，回退到按行分割
    if not steps:
        steps = [
            line.strip() for line in lines
            if line.strip() and len(line.strip()) > 10
        ]

    return steps
```

LLM 的输出格式不是完全可控的——即使 Prompt 中要求编号列表，模型有时也会使用不同的格式。`parse_plan_steps` 通过正则表达式支持多种格式，并在正则失败时回退到启发式方法。这种防御性解析策略确保了即使 LLM 输出不符合预期，系统也不会崩溃。

## 计划在状态中的存储与传递

计划生成后，它通过两种方式影响后续的 Agent 行为：

### 方式一：SystemMessage 注入

```python
# open_swe/prompts/system.py
AGENT_SYSTEM_PROMPT = """You are an expert software engineer working on a task.

## Task
{task}

## Your Plan
{plan}

## Instructions
- Follow your plan step by step
- Use tools to read, search, edit, and test code
- If a step fails, analyze the error and adjust your approach
- After making changes, always verify by running relevant tests
- When all steps are complete, stop calling tools

## Available Tools
You have access to: file_read, file_write, file_edit, shell_exec,
code_search, git_diff, run_tests
"""
```

计划被嵌入 `SystemMessage`，这意味着它在每一轮 LLM 调用中都可见。与用户消息不同，`SystemMessage` 在 LLM 的注意力机制中通常具有更高的权重——这确保了计划的引导作用不会随着对话增长而减弱。

### 方式二：状态字段追踪

```python
# open_swe/agent/step_tracker.py
def get_current_step_context(state: AgentState) -> str:
    """生成当前步骤的上下文提示。

    在 Agent 的每次迭代中，将当前执行到的步骤
    高亮显示，帮助 Agent 保持聚焦。
    """
    steps = state["plan_steps"]
    current = state["current_step_index"]

    context_lines = []
    for i, step in enumerate(steps):
        if i < current:
            context_lines.append(f"  [DONE] {i + 1}. {step}")
        elif i == current:
            context_lines.append(f"  [CURRENT] {i + 1}. {step}")
        else:
            context_lines.append(f"  [TODO] {i + 1}. {step}")

    return "\n".join(context_lines)
```

将计划步骤的完成状态显式追踪在 `AgentState` 中（而非依赖 LLM 自己记忆），是为了应对 LLM 的"遗忘"问题。在长对话中，LLM 可能忘记自己已经完成了哪些步骤，导致重复操作或遗漏步骤。通过在每次迭代的输入中注入 `[DONE]`、`[CURRENT]`、`[TODO]` 标记，Agent 始终有一个清晰的进度视图。

## 失败时的重规划

计划不是一成不变的。当 Agent 在执行过程中遇到重大障碍（如假设的文件不存在、修改方案导致大量测试失败），它需要能够修正计划：

```python
# open_swe/agent/replanner.py
from open_swe.prompts.planner import REPLANNER_PROMPT


REPLANNER_PROMPT = """Your original plan has encountered obstacles.

## Original Plan
{original_plan}

## Current Progress
{step_status}

## Problem Encountered
{error_context}

## Instructions
Revise your plan to address the problem. You may:
- Modify remaining steps
- Add new investigation steps
- Change the overall approach

Keep completed steps as-is. Only modify [CURRENT] and [TODO] steps.
"""


async def maybe_replan(state: AgentState) -> dict | None:
    """判断是否需要重新规划，如果需要则生成新计划。

    触发条件：
    1. 当前步骤连续失败 3 次以上
    2. Agent 明确表示当前方法不可行
    """
    if state["error_count"] < 3:
        return None

    # 构建重规划上下文
    step_status = get_current_step_context(state)

    # 提取最近的错误信息
    recent_messages = state["messages"][-6:]
    error_context = "\n".join(
        msg.content for msg in recent_messages
        if hasattr(msg, "content")
    )

    replan_messages = [
        SystemMessage(content=REPLANNER_PROMPT.format(
            original_plan=state["plan"],
            step_status=step_status,
            error_context=error_context,
        )),
    ]

    response = await call_llm(replan_messages, temperature=0.2)

    new_steps = parse_plan_steps(response.content)

    return {
        "plan": response.content,
        "plan_steps": new_steps,
        "current_step_index": state["current_step_index"],
        "error_count": 0,  # 重置错误计数
    }
```

重规划使用了更高的温度（`0.2` vs 初始规划的 `0.0`），这是有意的。初始规划追求确定性和可预测性，而重规划面临的是"当前方案行不通"的困境——需要一定的创造性来探索替代路径。微小的温度提升在保持输出质量的同时引入了必要的多样性。

注意重规划只修改 `[CURRENT]` 和 `[TODO]` 步骤，保留已完成的步骤。这避免了"推倒重来"的浪费，让 Agent 在已有进展的基础上调整方向。

**设计取舍：** 完整前置规划（Full Upfront Planning）与增量式规划（Incremental Planning）之间存在根本性的张力。完整前置规划在任务开始前就生成全部步骤，优势是提供清晰的全局方向、减少执行过程中的犹豫，但劣势是前期信息不足时容易制定出错误的计划，且修正成本高。增量式规划每隔几步就回顾并调整，优势是能根据执行中获得的新信息灵活适应，但劣势是缺乏全局视野，可能在局部最优中徘徊。Open-SWE 默认选择完整前置规划（`FULL_UPFRONT`），因为在 SWE-bench 的典型任务中，Issue 描述通常提供了足够的前期信息来制定合理计划，而重规划机制作为安全网在计划失效时提供了纠正能力。

## 规划策略的变体

Open-SWE 的规划框架支持通过配置切换不同的规划策略：

```python
# open_swe/agent/config.py
from dataclasses import dataclass
from enum import Enum


class PlanningStrategy(Enum):
    """规划策略枚举。"""
    FULL_UPFRONT = "full_upfront"      # 完整前置规划
    INCREMENTAL = "incremental"        # 增量式规划
    NO_PLANNING = "no_planning"        # 无规划（对照组）


@dataclass
class AgentConfig:
    """Agent 配置。"""
    model: str = "gpt-4"
    planner_model: str = "gpt-4"
    planning_strategy: PlanningStrategy = PlanningStrategy.FULL_UPFRONT
    max_iterations: int = 30
    max_errors: int = 5
    temperature: float = 0.0
    enable_replanning: bool = True
    replan_threshold: int = 3  # 连续失败多少次触发重规划
```

```python
# open_swe/graph/builder.py
def build_agent_graph(config: AgentConfig = None):
    """根据配置构建不同结构的 Agent 图。"""
    config = config or AgentConfig()
    graph = StateGraph(AgentState)

    if config.planning_strategy == PlanningStrategy.FULL_UPFRONT:
        graph.add_node("planner", planner_node)
        graph.set_entry_point("planner")
        graph.add_edge("planner", "agent")
    elif config.planning_strategy == PlanningStrategy.INCREMENTAL:
        graph.add_node("planner", incremental_planner_node)
        graph.set_entry_point("planner")
        graph.add_edge("planner", "agent")
        # 增量规划：每 N 步重新规划
        graph.add_conditional_edges(
            "agent",
            lambda s: route_with_replan(s, config),
            {"tools": "tools", "replan": "planner", "finish": END},
        )
    else:
        # 无规划：直接进入 Agent 循环
        graph.set_entry_point("agent")

    graph.add_node("agent", agent_node)
    graph.add_node("tools", tool_node)
    graph.add_edge("tools", "agent")

    if config.planning_strategy != PlanningStrategy.INCREMENTAL:
        graph.add_conditional_edges(
            "agent",
            route_agent_output,
            {"tools": "tools", "finish": END},
        )

    return graph.compile()
```

提供多种规划策略不仅是为了灵活性，更是为了**可比较的实验**。在 SWE-bench 评估中，研究者可以对比"完整前置规划"和"无规划"的性能差异，量化规划环节的价值贡献。`NO_PLANNING` 策略作为对照组（baseline），对于理解规划在何种任务类型上最有价值至关重要。

增量式规划（`INCREMENTAL`）是一个有趣的中间方案——Agent 每隔几步就回顾进展并调整计划，适合那些前期信息不足、需要在执行中逐步明确方向的复杂任务。

## Prompt 如何塑造规划行为

规划的质量高度依赖 Prompt 的设计。让我们分析几个关键的 Prompt 设计决策及其对规划行为的影响：

```python
# open_swe/prompts/planner.py

# 决策 1：要求"先理解再行动"
# 效果：计划的前几步通常是 file_read 和 code_search，
#       而非直接跳到 file_edit
UNDERSTAND_FIRST = """Start by identifying which files and components
are relevant. Don't assume - verify."""

# 决策 2：要求"最小化修改"
# 效果：Agent 倾向于修改 1-3 个文件而非大规模重构
MINIMAL_CHANGES = """Plan the smallest possible change that correctly
fixes the issue. Avoid unnecessary refactoring."""

# 决策 3：要求"包含验证步骤"
# 效果：几乎所有计划的最后一步都是 run_tests
VERIFICATION = """Every plan must include a step to verify the fix,
typically by running existing tests."""

# 决策 4：提供输出格式示例
# 效果：计划的格式一致性从约 60% 提升到 95%
FORMAT_EXAMPLE = """Example:
1. Read `src/parser.py` to understand the current parsing logic
2. Search for usages of `parse_config()` to understand call sites
3. Edit `src/parser.py` to add input validation
4. Run `pytest tests/test_parser.py` to verify"""
```

每一条 Prompt 指令都对应一个可观察的行为变化。这种 Prompt 到行为的映射关系，是 Prompt 工程的核心——它不是"写一段话让 AI 去做"，而是精确地塑造 AI 的决策分布。

## 规划的评估与度量

如何知道 Agent 的规划能力在提升？Open-SWE 定义了几个规划质量指标：

```python
# open_swe/evaluation/plan_metrics.py
from dataclasses import dataclass


@dataclass
class PlanMetrics:
    """规划质量度量。"""
    step_count: int                # 计划步骤数
    has_read_step: bool            # 是否包含代码阅读步骤
    has_test_step: bool            # 是否包含测试验证步骤
    plan_adherence: float          # Agent 实际执行中对计划的遵循度
    replan_count: int              # 重规划次数
    final_success: bool            # 最终是否通过测试


def compute_plan_adherence(
    plan_steps: list[str],
    actual_actions: list[str],
) -> float:
    """计算计划遵循度——Agent 实际行为与计划的一致性。

    使用简单的文本相似度匹配。
    0.0 表示完全偏离计划，1.0 表示严格遵循计划。
    """
    if not plan_steps:
        return 0.0

    matched = 0
    for step in plan_steps:
        step_keywords = extract_keywords(step)
        for action in actual_actions:
            action_keywords = extract_keywords(action)
            if step_keywords & action_keywords:
                matched += 1
                break

    return matched / len(plan_steps)
```

规划质量的度量让我们超越了"最终是否通过"的二元评估。一个失败的任务中，如果计划是合理的但执行有问题，那需要改进的是代码生成能力而非规划能力。反之，如果计划本身就偏离了正确方向，那需要优化的是 Planner Prompt。分层度量使得优化有的放矢。

## 规划机制的关键设计取舍

**设计取舍：为什么用独立的 Planner LLM 调用而非让 Agent 在第一轮自己规划？**

可以直接在 Agent 的第一轮系统提示中指示"先制定计划再行动"，让同一个 LLM 调用同时完成规划和开始执行。但独立 Planner 调用有两个不可替代的优势：第一，规划阶段可以使用 `temperature=0.0` 确保确定性，而执行阶段可以允许更高温度以增加创造性；第二，规划的 Prompt 可以完全聚焦在"任务分解"上，不受执行阶段的工具列表和代码规范等细节干扰。代价是一次额外的 LLM API 调用（增加约 2-5 秒和少量 token 成本）。

**设计取舍：计划为什么作为 SystemMessage 注入而非 HumanMessage？**

将计划注入为 SystemMessage 意味着 LLM 将它视为"指令"而非"对话内容"，遵从权重更高，更不容易被后续的 ToolMessage（工具结果）所"覆盖"。但 SystemMessage 在对话历史中的位置通常固定在最前面，随着对话增长，前几轮的 SystemMessage 和后续步骤的内容之间的距离会增大。如果模型存在"注意力衰减"（early tokens receive less attention），计划内容可能被逐渐"遗忘"。Open-SWE 通过将计划步骤同时保存在 `plan_steps` 状态字段中，允许 Agent 在需要时通过路由逻辑"重新激活"计划。

**设计取舍：多规划策略（完整前置/增量/无规划）是否增加了不必要的复杂度？**

三种策略让代码库和配置变得更复杂，维护成本更高。但这种复杂度服务于一个重要的科研目标：**量化规划的价值**。通过在 SWE-bench 上对比三种策略的解题率，研究者可以得到数据驱动的答案："规划究竟帮助有多大？在什么类型的任务上最有价值？"这是将 Agent 从工程实践提升到可量化科学的关键能力。`NO_PLANNING` 作为 baseline，是严格评估的必要对照组。

**设计取舍：计划遵循度（Plan Following Score）为什么不是唯一的成功指标？**

高计划遵循度但低任务解决率意味着计划本身有问题（Agent 忠实地执行了一个错误的计划）；低遵循度但高解决率意味着 Agent 通过临机应变超越了原始计划（这其实是好事）。单一的"计划遵循度"无法区分这两种情况。将"步骤合理性"和"任务最终结果"结合，才能诊断出真正的问题所在：是规划能力（Planner Prompt）还是执行能力（Agent + 工具）需要优化。

## 本章小结

本章详细分析了 Open-SWE 的任务规划机制。规划作为 Agent 状态图的入口节点，在代码修改开始前为 Agent 建立全局方向。Planner Prompt 通过角色设定、负面约束（MINIMAL_CHANGES、VERIFICATION）、格式示例和上下文注入来引导 LLM 生成结构化的步骤计划。计划通过 SystemMessage 注入和 `plan_steps` 状态字段追踪两种方式持续影响 Agent 行为——前者保证高遵从权重，后者支持重规划时的状态比较。当执行遇到障碍时，重规划机制允许 Agent 在保留已有进展的基础上调整策略。三种规划策略（完整前置、增量式、无规划）支持在 SWE-bench 上进行可控的对比实验，量化规划环节的实际价值贡献。规划质量通过步骤合理性、计划遵循度等维度进行量化评估，而非单一的"是否解决了问题"。
