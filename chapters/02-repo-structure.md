# 第2章 Repo 结构与模块划分

> "Any fool can write code that a computer can understand. Good programmers write code that humans can understand." —— Martin Fowler

## 顶层目录布局

一个项目的目录结构就是它的"建筑蓝图"。打开 Open-SWE 的代码仓库，你首先会看到以下顶层布局：

```
open-swe/
├── open_swe/              # 核心源代码包
│   ├── agent/             # Agent 逻辑与图定义
│   ├── tools/             # 工具实现
│   ├── graph/             # LangGraph 状态图构建
│   ├── prompts/           # Prompt 模板
│   ├── evaluation/        # 评估框架
│   └── utils/             # 通用工具函数
├── tests/                 # 测试用例
│   ├── unit/              # 单元测试
│   ├── integration/       # 集成测试
│   └── fixtures/          # 测试数据
├── configs/               # 配置文件
├── scripts/               # 运行与评估脚本
├── pyproject.toml         # 项目元数据与依赖
├── Makefile               # 常用命令快捷方式
└── README.md              # 项目说明
```

这个结构遵循了 Python 社区的标准实践——`src` layout 的变体（直接以包名为顶层目录），同时将测试、配置、脚本明确分离。这种分离不是形式主义，而是为了实现一个关键目标：任何开发者（或 AI Agent）打开这个仓库时，都能在 10 秒内定位到自己需要的代码。Agent 逻辑在 `agent/`，工具在 `tools/`，Prompt 在 `prompts/`——命名即文档。

## 核心源代码包：open_swe/

让我们深入 `open_swe/` 包的内部结构，理解每个子模块的职责。

### agent/ —— Agent 核心逻辑

```python
# open_swe/agent/__init__.py
from open_swe.agent.main import run_agent
from open_swe.agent.state import AgentState
from open_swe.agent.nodes import agent_node, planner_node, tool_node

__all__ = ["run_agent", "AgentState", "agent_node", "planner_node", "tool_node"]
```

`agent/` 模块是整个系统的"大脑"，包含以下核心文件：

- **`main.py`**：Agent 的入口函数，负责初始化状态图并启动执行
- **`state.py`**：定义 `AgentState` TypedDict，描述 Agent 在执行过程中需要维护的所有状态
- **`nodes.py`**：实现状态图中的各个节点函数（planner、agent、tool executor）
- **`config.py`**：Agent 级别的配置，如最大迭代次数、模型选择、温度参数

```python
# open_swe/agent/state.py
from typing import TypedDict, Annotated
from langchain_core.messages import BaseMessage
from langgraph.graph.message import add_messages


class AgentState(TypedDict):
    """Agent 的全局状态——在状态图的所有节点之间共享。"""
    messages: Annotated[list[BaseMessage], add_messages]
    task: str
    repo_path: str
    plan: str | None
    current_step: int
    max_steps: int
    files_modified: list[str]
    test_results: dict | None
    error_count: int
```

`AgentState` 使用 `TypedDict` 而非 Pydantic Model 或普通 `dict`，是 LangGraph 的约定。`TypedDict` 提供了类型提示的好处（IDE 补全、静态检查），同时避免了 Pydantic 的序列化开销。`Annotated[list[BaseMessage], add_messages]` 这个标注告诉 LangGraph 如何合并来自不同节点的消息——不是覆盖，而是追加。这是一个精妙的设计，使得对话历史可以在节点之间自然累积。

### tools/ —— 工具实现

```python
# open_swe/tools/__init__.py
from open_swe.tools.file_ops import FileReadTool, FileWriteTool, FileEditTool
from open_swe.tools.shell import ShellExecTool
from open_swe.tools.search import CodeSearchTool
from open_swe.tools.git import GitDiffTool, GitApplyTool
from open_swe.tools.testing import RunTestsTool
```

`tools/` 模块的组织方式是**按功能域分文件**：

- **`file_ops.py`**：文件读取、写入、编辑（patch 应用）
- **`shell.py`**：Shell 命令执行，带超时和沙箱控制
- **`search.py`**：代码搜索（grep、语义搜索）
- **`git.py`**：Git 操作（diff、apply、commit）
- **`testing.py`**：测试运行与结果解析
- **`registry.py`**：工具注册表，集中管理所有可用工具

```python
# open_swe/tools/file_ops.py
from langchain_core.tools import tool


@tool
async def file_read(file_path: str, repo_path: str) -> str:
    """读取指定文件的内容。

    Args:
        file_path: 相对于仓库根目录的文件路径
        repo_path: 仓库根目录的绝对路径
    """
    import aiofiles
    full_path = os.path.join(repo_path, file_path)
    async with aiofiles.open(full_path, "r") as f:
        content = await f.read()
    return content
```

每个工具都使用 `@tool` 装饰器，这是 LangChain 提供的标准化工具定义方式。装饰器会自动从函数签名和 docstring 中提取 JSON Schema，供 LLM 在 Function Calling 时使用。工具函数都是 `async` 的——即使是简单的文件读取也用了 `aiofiles`，这保证了整个调用链不会因为一个同步操作而阻塞事件循环。

### graph/ —— 状态图构建

```python
# open_swe/graph/builder.py
from langgraph.graph import StateGraph, END
from open_swe.agent.state import AgentState
from open_swe.agent.nodes import agent_node, planner_node, tool_node


def build_agent_graph(checkpointer=None) -> StateGraph:
    """构建并编译 Agent 状态图。

    状态图定义了 Agent 的控制流：
    planner -> agent <-> tools -> END
    """
    graph = StateGraph(AgentState)

    # 注册节点
    graph.add_node("planner", planner_node)
    graph.add_node("agent", agent_node)
    graph.add_node("tools", tool_node)

    # 定义边
    graph.set_entry_point("planner")
    graph.add_edge("planner", "agent")
    graph.add_conditional_edges(
        "agent",
        route_agent_output,
        {"tool_call": "tools", "finish": END},
    )
    graph.add_edge("tools", "agent")

    return graph.compile(checkpointer=checkpointer)
```

`graph/` 模块将状态图的构建逻辑从 Agent 节点实现中分离出来。这种分离使得你可以在不修改节点逻辑的情况下调整图的拓扑结构——比如添加一个"代码审查"节点，或者在 Agent 和 Tools 之间插入一个"安全检查"步骤。

### prompts/ —— Prompt 模板

```python
# open_swe/prompts/system.py
SYSTEM_PROMPT = """You are an expert software engineer working on resolving a GitHub issue.
You have access to the repository and can use tools to read, edit, and test code.

## Your Approach
1. First, understand the issue thoroughly by reading relevant code
2. Plan your approach before making changes
3. Make minimal, focused changes
4. Verify your changes by running tests

## Important Rules
- Never modify test files unless the task explicitly requires it
- Always run existing tests after making changes
- Prefer small, incremental edits over large rewrites
"""

PLANNER_PROMPT = """Analyze the following GitHub issue and create a step-by-step plan.
Your plan should include:
1. Which files need to be examined
2. What changes need to be made
3. How to verify the changes

Issue: {task}
Repository: {repo_path}
"""
```

Prompt 单独成模块而非内联在代码中，有三个重要原因。第一，Prompt 的迭代频率远高于代码逻辑——可能每天都在调整措辞，而节点逻辑几周才改一次。分离后可以独立版本管理。第二，Prompt 是可以被 A/B 测试的——通过配置文件切换不同的 Prompt 版本，在 SWE-bench 上对比效果。第三，Prompt 模板支持变量插值（如 `{task}`），使得同一个模板可以适配不同的任务上下文。

### evaluation/ —— 评估框架

```python
# open_swe/evaluation/runner.py
import asyncio
from dataclasses import dataclass


@dataclass
class EvalResult:
    instance_id: str
    passed: bool
    patch: str | None
    error: str | None
    duration_seconds: float


async def evaluate_instance(instance_id: str, config: dict) -> EvalResult:
    """评估单个 SWE-bench 实例。"""
    instance = await load_instance(instance_id)
    start = asyncio.get_event_loop().time()
    try:
        result = await run_agent(
            task=instance.problem_statement,
            repo_path=instance.repo_path,
        )
        passed = await verify_patch(instance, result.patch)
        duration = asyncio.get_event_loop().time() - start
        return EvalResult(
            instance_id=instance_id,
            passed=passed,
            patch=result.patch,
            error=None,
            duration_seconds=duration,
        )
    except Exception as e:
        duration = asyncio.get_event_loop().time() - start
        return EvalResult(
            instance_id=instance_id,
            passed=False,
            patch=None,
            error=str(e),
            duration_seconds=duration,
        )
```

`evaluation/` 模块封装了 SWE-bench 评估的完整流程：实例加载、Agent 执行、Patch 验证、结果聚合。它是 Open-SWE 的"质量闸门"——任何变更在合并前都应该通过评估验证。

### utils/ —— 通用工具函数

```python
# open_swe/utils/file_utils.py
import os
from pathlib import Path


def resolve_path(repo_path: str, relative_path: str) -> str:
    """安全地解析文件路径，防止路径穿越攻击。"""
    base = Path(repo_path).resolve()
    target = (base / relative_path).resolve()
    if not str(target).startswith(str(base)):
        raise ValueError(f"Path traversal detected: {relative_path}")
    return str(target)


def get_file_language(file_path: str) -> str:
    """根据文件扩展名推断编程语言。"""
    ext_map = {
        ".py": "python",
        ".js": "javascript",
        ".ts": "typescript",
        ".java": "java",
        ".go": "go",
        ".rs": "rust",
    }
    ext = os.path.splitext(file_path)[1]
    return ext_map.get(ext, "unknown")
```

`utils/` 模块遵循"不要重复自己"（DRY）原则，将多个模块共用的功能提取到统一的位置。注意 `resolve_path` 函数中的路径穿越检查——当 Agent（受 LLM 驱动）构造文件路径时，可能会被恶意 Prompt 注入攻击引导到仓库外部的敏感文件。这个防御性检查体现了"不信任 LLM 输出"的安全原则。

## 入口点与脚本

Open-SWE 提供了多个入口点，服务不同的使用场景：

```python
# scripts/run_agent.py
"""命令行运行 Agent 的入口脚本。"""
import asyncio
import argparse
from open_swe.agent.main import run_agent


def main():
    parser = argparse.ArgumentParser(description="Run Open-SWE agent")
    parser.add_argument("--task", required=True, help="Task description")
    parser.add_argument("--repo", required=True, help="Repository path")
    parser.add_argument("--model", default="gpt-4", help="LLM model name")
    parser.add_argument("--max-steps", type=int, default=30, help="Max steps")
    args = parser.parse_args()

    result = asyncio.run(run_agent(
        task=args.task,
        repo_path=args.repo,
        model=args.model,
        max_steps=args.max_steps,
    ))
    print(f"Patch generated: {len(result.patch)} bytes")


if __name__ == "__main__":
    main()
```

`scripts/` 目录中的脚本是面向用户的"前门"：

- **`run_agent.py`**：执行单个任务
- **`evaluate.py`**：在 SWE-bench 上运行评估
- **`analyze_results.py`**：分析评估结果，生成报告

注意 `asyncio.run()` 出现在脚本的最顶层——这是 Python 异步程序的标准入口模式。它创建一个新的事件循环，运行异步函数直到完成，然后关闭事件循环。整个 `open_swe/` 包内部都是异步的，只有在脚本入口处才切换到同步世界。

## 配置管理

```toml
# pyproject.toml
[project]
name = "open-swe"
version = "0.1.0"
description = "Open-source async coding agent built on LangGraph"
requires-python = ">=3.11"
dependencies = [
    "langgraph>=0.2.0",
    "langchain-core>=0.3.0",
    "langchain-openai>=0.2.0",
    "aiofiles>=24.1.0",
    "pydantic>=2.0",
]

[project.optional-dependencies]
eval = ["datasets", "docker"]
dev = ["pytest", "pytest-asyncio", "ruff", "mypy"]

[tool.pytest.ini_options]
asyncio_mode = "auto"
```

`pyproject.toml` 是 Python 现代项目的标准配置文件（PEP 621），取代了传统的 `setup.py` + `requirements.txt` 组合。注意依赖声明中的版本约束策略：核心依赖（`langgraph`、`langchain-core`）使用最小版本约束（`>=`），因为它们的 API 在快速迭代中可能不向后兼容。评估依赖（`datasets`、`docker`）作为可选依赖，避免在基本使用场景中引入不必要的重型包。

`asyncio_mode = "auto"` 这个 pytest 配置值得特别说明——它让 pytest-asyncio 自动检测 `async def test_*` 函数并在事件循环中运行，无需在每个测试函数上手动添加 `@pytest.mark.asyncio` 装饰器。

## 模块间的依赖关系

理解模块之间的依赖方向是掌握架构的关键：

```
prompts/ ← agent/ → graph/
               ↓
            tools/ → utils/
               ↓
          evaluation/
```

依赖流向遵循一个重要原则：**依赖指向稳定的方向**。`utils/` 是最稳定的——它几乎不依赖项目内的其他模块。`tools/` 依赖 `utils/` 但不依赖 `agent/`。`agent/` 依赖 `tools/` 和 `prompts/`。`graph/` 依赖 `agent/` 的节点定义。

这种依赖结构确保了修改的局部性。当你修改一个 Prompt 模板时，只有 `agent/` 受影响。当你添加一个新工具时，只需要在 `tools/` 和 `registry.py` 中操作，不需要修改图的定义或 Agent 的核心逻辑。这种关注点分离（Separation of Concerns）是大型软件项目可维护性的基石。

### 模块关系

下面的 ASCII 图以树状结构展示了 6 个子模块及其依赖方向（箭头表示"依赖于"）：

```
open_swe/
├── utils/           ← 最稳定层，无内部依赖
│
├── prompts/         ← 纯数据模块，无内部依赖
│
├── tools/           ── depends on ──> utils/
│
├── agent/           ── depends on ──> tools/
│                    ── depends on ──> prompts/
│
├── graph/           ── depends on ──> agent/ (nodes, state)
│
└── evaluation/      ── depends on ──> agent/ (run_agent)

依赖方向总览：

  graph/ ──+
           |
           v
prompts/ ← agent/ ──> tools/ ──> utils/
              |
              v
         evaluation/
```

**设计取舍：** "依赖指向稳定"是 Robert C. Martin 在《Clean Architecture》中提出的稳定依赖原则（Stable Dependencies Principle）。Open-SWE 严格遵循这一原则：高频变更的模块（如 `prompts/`、`agent/`）依赖低频变更的模块（如 `utils/`、`tools/`），而不是反过来。替代方案是采用"中心辐射"（hub-and-spoke）模式，让所有模块都依赖一个中央核心模块。这种方案在小项目中更简单，但随着功能增长，中央模块会成为变更热点，每次修改都可能影响所有依赖者。Open-SWE 选择的分层依赖方案虽然前期需要更多的模块划分思考，但换来了长期的修改局部性——改一个 Prompt 不会触发工具模块的重新测试，加一个工具不会影响图的拓扑定义。

## 测试组织

```python
# tests/unit/test_tools.py
import pytest
from open_swe.tools.file_ops import file_read


@pytest.fixture
def tmp_repo(tmp_path):
    """创建一个临时仓库用于测试。"""
    test_file = tmp_path / "main.py"
    test_file.write_text("print('hello')")
    return str(tmp_path)


async def test_file_read(tmp_repo):
    """测试文件读取工具。"""
    content = await file_read.ainvoke({
        "file_path": "main.py",
        "repo_path": tmp_repo,
    })
    assert content == "print('hello')"
```

测试目录镜像了源代码的结构：`tests/unit/test_tools.py` 对应 `open_swe/tools/`，`tests/integration/test_agent.py` 对应完整的 Agent 流程。`fixtures/` 目录包含测试用的样本仓库、Issue 描述、预期的 Patch 输出等数据。

## 仓库结构的关键设计取舍

**设计取舍：为什么把所有源码放在顶层包 `open_swe/` 而非 `src/open_swe/`（src layout）？**

Python 社区对"src layout"（将包放在 `src/` 目录下）有强烈的推荐，因为它能防止"意外导入工作目录中的包"问题。但直接将包放在根目录（flat layout）更简洁，`PYTHONPATH=.` 就能工作，不需要额外的 `pip install -e .` 步骤。Open-SWE 选择 flat layout 是为了降低新贡献者的上手门槛，代价是需要确保 CI 环境中总是通过 `pip install -e .` 安装包，而不是直接运行源码目录。

**设计取舍：为什么 `evaluation/` 模块放在 `open_swe/` 包内而非独立的 `eval/` 顶层目录？**

将评估代码作为独立顶层目录（`eval/`）的好处是清晰分离"产品代码"和"研究代码"，避免评估代码的依赖（`datasets`、`docker` 等）污染核心包。但放在包内的好处是评估代码可以直接导入 `open_swe.agent` 等核心模块，无需处理相对导入问题。通过 `pyproject.toml` 的 `optional-dependencies`（`eval = ["datasets", "docker"]`），评估依赖只在需要时安装，实现了逻辑上的分离而不牺牲代码的可访问性。

**设计取舍：为什么选择 `Makefile` 而非 `invoke`、`taskipy` 等 Python 原生任务运行器？**

Python 原生任务运行器的优势是跨平台兼容性更好（Makefile 在 Windows 上需要 WSL 或 Git Bash）。但 `Makefile` 是开源项目的通用语言——大多数开发者无论技术背景都知道 `make test`、`make lint`、`make build`。对于一个面向广泛开发者社区的开源项目，降低"运行命令"的认知成本比追求 Python 原生性更重要。

**设计取舍：为什么 `pyproject.toml` 的核心依赖使用 `>=` 约束而非精确锁版本？**

精确锁版本（`langgraph==0.2.15`）确保了完全可复现的环境，但会导致依赖频繁过时，给 CI 维护带来负担。`>=` 约束（`langgraph>=0.2.0`）允许安装最新兼容版本，但可能引入非预期的 breaking changes。Open-SWE 使用 `>=` 是因为它的核心依赖（LangGraph、LangChain）处于快速迭代阶段，新版本通常包含重要的 bug 修复。通过 CI 中的 `pip install` 测试（而非锁文件），Open-SWE 能更早发现依赖变更的影响。生产部署时，可以通过 `pip freeze > requirements-lock.txt` 生成锁文件使用。

## 本章小结

本章从宏观到微观地剖析了 Open-SWE 的代码仓库结构。顶层分为源代码（`open_swe/`）、测试（`tests/`）、配置（`configs/`）、脚本（`scripts/`）四大部分。核心包内部按职责划分为 `agent/`、`tools/`、`graph/`、`prompts/`、`evaluation/`、`utils/` 六个子模块，模块间的依赖方向从不稳定指向稳定（`utils` → `tools` → `agent` → `graph`）。配置管理采用现代化的 `pyproject.toml`，核心依赖用 `>=` 约束以跟进上游快速迭代，评估依赖作为可选依赖隔离。入口脚本通过 `asyncio.run()` 桥接同步与异步世界。测试结构镜像源码结构（unit/integration/fixtures），`asyncio_mode = "auto"` 消除了 `@pytest.mark.asyncio` 的重复噪声。这种结构的核心设计哲学是关注点分离——让每个模块只做一件事，做好一件事。
