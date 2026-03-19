# 附录 C 名词解释

本附录收录了全书中频繁出现的技术术语，按字母顺序排列。每个条目包含英文名称、中文释义和简要定义，方便你在阅读过程中随时查阅。

---

### Agent（智能体）

在 AI 领域中，Agent 指能够自主感知环境、做出决策并执行动作的程序。在 Open-SWE 的语境下，Agent 特指一个能够理解编程任务、调用工具修改代码并提交结果的自动化 coding 助手。

### AST（抽象语法树，Abstract Syntax Tree）

编程语言源代码的树状结构化表示。编译器和代码分析工具通过 AST 理解代码的语法结构。Open-SWE 的 `code_search` 工具在进行语义级搜索时，底层可能借助 AST 来区分函数定义和函数调用。

### async/await（异步/等待）

Python 中用于编写异步并发代码的关键字。`async` 声明一个协程函数，`await` 等待一个协程执行完成。Open-SWE 的许多核心组件（如 Sandbox 通信、工具调用）都采用异步模式，以提升并发处理能力。

### Callback（回调函数）

一种编程模式，将函数作为参数传递给另一个函数，在特定事件发生时被调用。在 LangGraph 中，Callback 用于监听 agent 执行过程中的事件，如工具调用开始、LLM 响应完成等，常用于日志记录和状态追踪。

### Chain of Thought（思维链，CoT）

一种 Prompt 技术，引导大语言模型在给出最终答案前逐步展示推理过程。在 coding agent 中，Chain of Thought 帮助模型更系统地分析问题——先定位 bug 的原因，再设计修复方案，最后编写代码。

### Checkpoint（检查点）

LangGraph 中用于保存 agent 执行状态的快照机制。当 agent 运行到某个节点时，Checkpoint 会记录当前的状态数据，使得执行过程可以在中断后恢复，也支持 Human-in-the-loop 场景下的暂停与继续。

### CI/CD（持续集成/持续部署，Continuous Integration / Continuous Deployment）

一套软件工程实践，CI 指代码变更后自动构建和测试，CD 指通过测试的代码自动部署到生产环境。Open-SWE 创建的 Pull Request 通常会触发项目的 CI/CD 流水线来验证代码质量。

### Context Window（上下文窗口）

大语言模型一次能够处理的最大 Token 数量。当前主流模型的 Context Window 从几万到几十万 Token 不等。Open-SWE 需要精心管理 Context Window——将工具输出、代码片段和对话历史控制在窗口限制之内，这就是 Context Engineering 的核心挑战。

### DAG（有向无环图，Directed Acyclic Graph）

一种图结构，节点之间的边有方向且不形成环路。LangGraph 中的 StateGraph 本质上是一个 DAG，定义了 agent 执行的流程：从起始节点出发，经过一系列处理节点，最终到达结束节点，中间不会出现无限循环。

### Diff / Patch（差异/补丁）

Diff 是比较两个文件或版本差异的标准格式，Patch 是将差异应用到文件的操作。Unified diff 格式以 `+` 和 `-` 标记新增和删除的行。Open-SWE 的 `git_diff` 和 `git_apply_patch` 工具直接操作这种格式。

### Docker（容器化平台）

一种操作系统级虚拟化技术，将应用及其依赖打包到轻量级容器中运行。Open-SWE 的 Sandbox 执行环境通常基于 Docker 容器实现，确保 agent 的代码操作在隔离环境中进行，不影响宿主系统。

### Embedding（嵌入向量）

将文本、代码等离散数据映射为高维实数向量的技术。语义相近的内容在向量空间中距离较近。`code_search` 工具可能利用 Embedding 技术实现语义级的代码搜索，使查询 "处理用户认证的函数" 能匹配到名为 `verify_token` 的函数。

### Function Calling（函数调用）

大语言模型的一种能力，模型能够按照预定义的 schema 生成结构化的函数调用请求，而非纯文本响应。这是实现 Tool Calling 的底层机制——模型 "决定" 要调用哪个工具以及传入什么参数，由运行时环境执行实际调用。

### Human-in-the-loop（人机协作回路）

一种设计模式，在自动化流程中设置人工审核节点。Open-SWE 支持在关键操作（如提交代码、创建 PR）前暂停执行，等待人类确认后再继续。这通过 LangGraph 的 Checkpoint 和中断机制实现。

### LangGraph（LangGraph 框架）

LangChain 生态中用于构建有状态、多步骤 AI 应用的框架。它基于图（Graph）的抽象来定义 agent 的执行流程，支持条件分支、循环、并行执行和持久化状态。Open-SWE 的整个 agent 编排层都构建在 LangGraph 之上。

### LangSmith（LangSmith 平台）

LangChain 提供的可观测性和评估平台，用于追踪、调试和评估 LLM 应用的运行过程。在 Open-SWE 中，每次 agent 执行的完整轨迹（包括每次工具调用和 LLM 推理）都可以在 LangSmith 中查看和分析。

### Prompt Engineering（提示工程）

设计和优化输入给大语言模型的提示文本（Prompt）的技术。在 Open-SWE 中，Prompt Engineering 体现在系统提示的编写、AGENTS.md 的内容组织，以及如何将问题上下文有效地传达给模型。

### RAG（检索增强生成，Retrieval-Augmented Generation）

一种结合信息检索和文本生成的技术范式。先从知识库中检索相关文档，再将检索结果作为上下文输入给 LLM 生成回答。Open-SWE 的 Context Engineering 机制——从代码库中搜索相关代码片段再交给模型分析——本质上是 RAG 思想在 coding agent 中的应用。

### ReAct（推理与行动，Reasoning and Acting）

一种 agent 架构模式，交替进行推理（Reasoning）和行动（Acting）。Agent 先思考当前应该做什么，然后执行一个工具调用，观察结果后再进行下一轮推理。Open-SWE 的核心执行循环正是遵循 ReAct 模式。

### Sandbox（沙箱）

一个与外部环境隔离的受控执行空间。Open-SWE 在 Sandbox 中运行 agent 的所有代码操作（shell 命令、文件修改等），防止不安全的操作影响宿主系统。支持的 Sandbox 提供商包括 Modal、Daytona 和 Runloop。

### State Machine（状态机）

一种计算模型，系统在有限个状态之间根据输入进行转换。LangGraph 的 StateGraph 就是一种状态机——agent 在 "思考"、"调用工具"、"等待人工审核" 等状态之间转换，每个状态转换都由明确的条件触发。

### StateGraph（状态图）

LangGraph 中的核心抽象，用于定义 agent 的执行流程。StateGraph 由节点（处理逻辑）和边（转换条件）组成，并携带一个在节点间传递和更新的状态对象。Open-SWE 的 agent 就是一个 StateGraph 实例。

### SWE-bench（软件工程基准测试）

一个用于评估 AI coding agent 能力的标准化基准测试集。它包含来自真实开源项目的 bug 修复任务，每个任务都有对应的测试用例来验证修复是否正确。SWE-bench 是衡量 Open-SWE 等 coding agent 性能的重要指标。

### Token（Token）

大语言模型处理文本的基本单位。一个 Token 通常对应一个单词、子词或标点符号。中文文本中一个汉字通常对应 1–2 个 Token。Token 数量直接影响 API 调用成本和 Context Window 的使用效率，Open-SWE 在设计工具输出格式时需要考虑 Token 开销。

### Tool Calling（工具调用）

LLM 应用中的一种交互模式，模型通过生成结构化请求来调用外部工具（如文件读写、搜索、命令执行），获取工具返回的结果后继续推理。Open-SWE 的整个工作流程就是一连串 Tool Calling 的组合——模型决定调用哪个工具，运行时执行调用，结果反馈给模型。

### AGENTS.md（仓库配置文件）

Open-SWE 定义的一种仓库级配置文件，放置在代码仓库根目录。Agent 在处理任务前会读取此文件，获取项目的编码规范、测试命令、架构说明等上下文信息。它是 Context Engineering 的关键组成部分，相当于给 agent 提供了一份 "项目说明书"。

### Middleware（中间件）

在 Open-SWE 的编排层中，Middleware 是插入到 agent 执行流程中的钩子函数。它可以在工具调用前后执行额外逻辑，如消息队列检查、PR 安全网验证、错误处理等。Middleware 机制使得用户可以在不修改核心 agent 代码的前提下扩展行为。

### Subagent（子智能体）

Open-SWE 支持的一种并行执行机制，主 Agent 可以通过 `task` 工具派生出 Subagent 来处理独立的子任务。Subagent 拥有自己的 Context Window 和工具权限，完成后将结果汇报给主 Agent。这种机制适合处理可并行化的复杂任务。
