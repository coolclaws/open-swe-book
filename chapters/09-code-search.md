# 第9章 代码搜索与导航（grep/AST）

> "在一个足够大的代码库中，找到正确的代码比编写新代码更加困难。"
> —— Robert C. Martin

## 引言

一个自动化编程代理面临的第一个挑战往往不是"怎么改代码"，而是"在哪里改代码"。一个中等规模的项目可能包含数百个文件、数万行代码，代理必须快速定位到相关的函数、类和配置。Open-SWE 通过 Deep Agents 框架提供的 `grep` 工具和文件浏览工具（`glob`、`ls`）构建了代码搜索能力，并通过系统提示中的搜索策略引导 LLM 进行高效的代码导航。本章将深入分析 grep 搜索工具的实现、搜索策略设计、结果格式化以及文本搜索与结构化搜索各自的适用场景。

## 9.1 grep 工具：文本搜索的核心

`grep` 是 Open-SWE 代码搜索能力的基石。作为 Deep Agents 框架的内置工具，它在沙箱中执行基于正则表达式的文本搜索，返回匹配的文件路径和上下文内容。

```python
# deepagents/tools/search.py（概念性示意）
def grep(
    pattern: str,
    path: str = ".",
    include: str | None = None,
    context_lines: int = 3,
) -> dict:
    """Search for a pattern in files using grep.

    Args:
        pattern: Regular expression pattern to search for.
        path: Directory or file to search in (default: current directory).
        include: File glob pattern to filter files (e.g., '*.py').
        context_lines: Number of context lines around matches.

    Returns:
        Dictionary with matching results including file paths,
        line numbers, and surrounding context.
    """
    cmd_parts = ["grep", "-rn", "--color=never"]

    if include:
        cmd_parts.extend(["--include", include])

    cmd_parts.extend(["-C", str(context_lines)])
    cmd_parts.append(shlex.quote(pattern))
    cmd_parts.append(shlex.quote(path))

    result = sandbox_backend.execute(" ".join(cmd_parts))
    return {"matches": result.output, "exit_code": result.exit_code}
```

这个工具映射到了 Linux 的 `grep` 命令，利用了它久经考验的搜索能力。`-r` 表示递归搜索，`-n` 显示行号，`-C` 提供上下文行——这些参数确保 LLM 获得足够的信息来理解每个匹配结果的上下文。

### 为什么选择 grep 而非自定义搜索引擎

有人可能会建议构建一个基于索引的全文搜索引擎（如使用 Whoosh 或 Elasticsearch）来加速搜索。但 Open-SWE 选择了直接使用 `grep`，原因如下：

1. **零部署开销**：`grep` 是 Linux 的标准工具，沙箱镜像中必然包含它，无需额外安装。
2. **正则表达式支持**：`grep` 原生支持强大的正则表达式语法，这对代码搜索至关重要。
3. **实时性**：不需要预先建立索引，修改文件后立即可以搜索到最新内容。
4. **与 Shell 生态集成**：可以方便地与 `find`、`xargs` 等命令组合使用。

## 9.2 搜索策略：从宏观到微观

代码搜索不仅仅是执行 `grep` 命令。真正的挑战在于搜索策略——如何高效地缩小搜索范围、定位到关键代码。Open-SWE 通过系统提示引导代理采用分层搜索策略：

**第一步：理解项目结构**

```python
# 代理的典型搜索流程
# Step 1: 了解项目结构
ls(".")
# 返回: README.md, setup.py, src/, tests/, docs/

# Step 2: 深入源码目录
ls("src/")
# 返回: __init__.py, models/, views/, utils/

# Step 3: 使用 glob 找到特定类型的文件
glob("src/**/*.py")
# 返回: src/models/user.py, src/views/api.py, ...
```

**第二步：基于关键词搜索**

```python
# 搜索错误消息中提到的关键字
grep("ConnectionTimeout", path="src/", include="*.py")

# 搜索函数定义
grep("def process_payment", path="src/", include="*.py")

# 搜索类定义
grep("class UserAuthentication", path="src/", include="*.py")
```

**第三步：追踪调用链**

```python
# 找到函数定义后，搜索所有调用它的地方
grep("process_payment\\(", path="src/", include="*.py")

# 搜索导入语句，了解模块依赖关系
grep("from.*models.*import", path="src/", include="*.py")
```

### 核心流程

代码搜索遵循从宏观到微观的渐进式深入流程，每步缩小搜索范围并提升信息密度：

```
任务开始：了解 Bug 涉及哪个模块？
     |
     v  阶段 1：宏观浏览（token 消耗最少）
+---------+
|  ls(".")  |  → 发现 src/, tests/, docs/ 目录
+---------+
     |  目录已知
     v  阶段 2：模块定位
+--------------------+
| ls("src/")          |  → 发现 auth/, models/, views/ 子目录
| glob("src/**/*.py") |  → 列出所有 Python 文件
+--------------------+
     |  文件列表已知
     v  阶段 3：关键词搜索
+----------------------------------+
| grep("ConnectionTimeout",        |
|       path="src/", include="*.py")|  → 返回文件:行号:内容
+----------------------------------+
     |  找到候选文件（3-5个）
     v  阶段 4：阅读目标文件
+----------------------------------+
| read_file("src/auth/connection.py") |
+----------------------------------+
     |  理解实现逻辑
     v  阶段 5：追踪调用链（可选）
+-----------------------------------+
| grep("ConnectionTimeout\\(",       |
|      path="src/", include="*.py") |  → 找到所有调用位置
+-----------------------------------+
     |  上下游完全理解
     v  开始 Implement 阶段
```

每一步的输出范围逐渐缩小，信息密度逐渐提高，最终在最少的 token 消耗下建立对目标代码的完整理解。

**设计取舍：** Open-SWE 选择直接复用 Linux 原生的 `grep` 命令，而非构建基于索引的自定义搜索引擎（如 Whoosh 或 Elasticsearch）。这是一个典型的"简单性优先"取舍——`grep` 零部署开销、无需预建索引、修改后即时可搜，代价是在超大型代码库中可能比索引搜索稍慢。但对于 Agent 的使用场景，实时性和零配置比极致搜索速度更重要：Agent 频繁修改文件后需要立即搜索最新内容，索引搜索的"索引滞后"反而会成为问题。

这种分层搜索策略模拟了经验丰富的人类开发者的行为模式。新手开发者可能直接搜索错误消息中的关键词，而资深开发者会先了解项目结构、识别相关模块，然后在目标范围内精确搜索。通过在系统提示中嵌入这种策略性指导，Open-SWE 让 LLM 的搜索行为更加高效和有针对性。

## 9.3 正则表达式模式的实际运用

代码搜索中，正则表达式的灵活性至关重要。以下是代理在实际任务中常用的搜索模式：

```python
# 搜索函数或方法定义（Python）
grep(r"def\s+\w+.*timeout", path="src/", include="*.py")

# 搜索特定装饰器
grep(r"@(app\.route|router\.get|router\.post)", path="src/", include="*.py")

# 搜索环境变量引用
grep(r"os\.environ\.get\(['\"](\w+)['\"]\)", path=".", include="*.py")

# 搜索 TODO 和 FIXME 注释
grep(r"(TODO|FIXME|HACK|XXX)", path="src/", include="*.py")

# 搜索异常处理模式
grep(r"except\s+\w+Error", path="src/", include="*.py")

# 搜索特定的导入模式
grep(r"from\s+langchain", path="agent/", include="*.py")
```

在 Open-SWE 自身的代码中，我们可以看到用 Shell 执行搜索命令的实际例子：

```python
# 文件: agent/utils/github.py L22-27
def is_valid_git_repo(sandbox_backend: SandboxBackendProtocol, repo_dir: str) -> bool:
    """Check if directory is a valid git repository."""
    git_dir = f"{repo_dir}/.git"
    safe_git_dir = shlex.quote(git_dir)
    result = sandbox_backend.execute(f"test -d {safe_git_dir} && echo exists")
    return result.exit_code == 0 and "exists" in result.output
```

注意这里使用了 `test -d` + `echo exists` 的模式而非 `git rev-parse --is-inside-work-tree`——前者更快（无需启动 git 进程）且在非完整 git 环境（如只有 `.git` 目录没有 git 可执行文件）下也能工作。这体现了实际搜索/检测命令的工程化考量：选择最小依赖、最快执行的检测方式。

**设计取舍：为什么使用 `grep` 而非 `ripgrep`（rg）或 `ack`？**

`ripgrep` 在性能上比 `grep` 快 2-10 倍，并且默认跳过 `.git` 目录和二进制文件。但 `grep` 是 Linux 标准工具，100% 确定在所有沙箱镜像中存在，而 `ripgrep` 需要额外安装。对于 Agent 的使用场景，代码库规模通常在数千到数十万行之间，`grep` 的搜索时间在 0.1-2 秒之间，性能差异对 Agent 体验几乎无感知。在沙箱环境中，减少依赖比优化搜索速度更重要。

## 9.4 文件过滤：缩小搜索范围

在大型代码库中，无差别搜索会产生大量噪音。`grep` 的 `--include` 参数和 `glob` 工具配合使用，可以有效缩小搜索范围：

```python
# 仅在 Python 文件中搜索
grep("import asyncio", include="*.py")

# 仅在测试文件中搜索
grep("def test_", include="test_*.py")

# 仅在配置文件中搜索
grep("database", include="*.yaml")

# 使用 glob 预先确定搜索范围
glob("agent/tools/*.py")
# 然后在结果中逐个检查
read_file("agent/tools/commit_and_open_pr.py")
```

文件过滤的重要性不仅在于性能（虽然在大型仓库中确实更快），更在于 LLM token 的经济性。一次 grep 搜索如果返回数百个匹配结果，会消耗大量的 context window 容量，可能导致 LLM 无法看到后续的重要信息。通过精确过滤，搜索结果保持精简，LLM 可以更聚焦地分析每个匹配结果。

## 9.5 搜索结果的格式化

grep 搜索返回的原始文本需要以 LLM 友好的方式呈现。典型的 grep 输出格式如下：

```
agent/server.py:42:    sandbox_backend = await asyncio.to_thread(create_sandbox)
agent/server.py:43:    logger.info("Sandbox created: %s", sandbox_backend.id)
--
agent/utils/sandbox.py:15:def create_sandbox(sandbox_id: str | None = None):
agent/utils/sandbox.py:16:    sandbox_type = os.environ.get("SANDBOX_TYPE", "langsmith")
```

这种格式包含三个关键信息：文件路径、行号和匹配内容。加上 `-C`（context）参数提供的上下文行，LLM 可以不仅看到匹配的行，还能理解其前后的代码逻辑。

```python
# deepagents/tools/search.py（结果格式化的概念性示意）
def _format_grep_results(raw_output: str, max_results: int = 50) -> str:
    """Format grep output for LLM consumption.

    Limits results to avoid overwhelming the context window.
    Groups matches by file for easier reading.
    """
    lines = raw_output.strip().split("\n")
    if len(lines) > max_results * 5:  # ~5 lines per match with context
        lines = lines[:max_results * 5]
        lines.append(f"\n... (truncated, showing first {max_results} matches)")
    return "\n".join(lines)
```

结果截断是一个重要的设计细节。如果 `grep` 返回数千行匹配结果，全部发送给 LLM 不仅浪费 token，还会"淹没"真正重要的信息。通过截断并提示"结果已截断"，代理知道需要使用更精确的搜索条件来缩小范围。

## 9.6 AST 级代码导航

虽然 `grep` 文本搜索功能强大，但它有一个本质局限：它不理解代码的结构。搜索 `def process` 会同时匹配函数定义、注释中的文字、字符串常量中的内容——这些在语法层面是完全不同的东西。

AST（Abstract Syntax Tree，抽象语法树）级搜索可以理解代码的语法结构，区分函数定义、变量引用、类继承等。在 Open-SWE 中，代理可以通过 `execute` 工具在沙箱中运行 Python AST 分析脚本来实现结构化搜索：

```python
# 代理可以在沙箱中执行 AST 分析（通过 execute 工具）
execute("""python3 -c "
import ast
import sys

with open('agent/server.py', 'r') as f:
    tree = ast.parse(f.read())

for node in ast.walk(tree):
    if isinstance(node, ast.FunctionDef):
        print(f'Function: {node.name} at line {node.lineno}')
    elif isinstance(node, ast.ClassDef):
        print(f'Class: {node.name} at line {node.lineno}')
    elif isinstance(node, ast.AsyncFunctionDef):
        print(f'Async function: {node.name} at line {node.lineno}')
"
""")
```

这种方式的输出更加结构化：

```
Async function: _clone_or_pull_repo_in_sandbox at line 68
Async function: _recreate_sandbox at line 145
Async function: _wait_for_sandbox_id at line 170
Function: graph_loaded_for_execution at line 188
Async function: get_agent at line 196
```

### 为什么同时需要文本搜索和结构化搜索

两种搜索方式各有不可替代的优势：

| 维度 | grep 文本搜索 | AST 结构化搜索 |
|------|-------------|---------------|
| 速度 | 极快，毫秒级 | 较慢，需解析整个文件 |
| 语言无关 | 适用于任何文本文件 | 需要对应语言的解析器 |
| 精确度 | 可能有误报 | 语法级精确 |
| 灵活性 | 支持任意模式 | 限于结构化查询 |
| 适用场景 | 关键词搜索、错误追踪 | 理解继承关系、调用图 |

在实际工作流中，代理通常先用 `grep` 快速定位候选文件，再对候选文件进行更深入的分析（如读取完整文件内容或运行 AST 分析）。

## 9.7 搜索驱动的代码理解工作流

Open-SWE 系统提示中规定了一个明确的任务执行流程："Understand → Implement → Verify → Submit"。搜索是"理解"阶段的核心手段。一个典型的代码理解工作流如下：

```python
# 1. 阅读 issue 或任务描述后，先了解项目结构
ls(".")
# 发现有 agent/ 目录

# 2. 浏览核心代码目录
ls("agent/")
# 发现 tools/, middleware/, utils/ 等子目录

# 3. 搜索与任务相关的关键词
grep("timeout", path="agent/", include="*.py")
# 找到多个关于超时处理的文件

# 4. 读取最相关的文件
read_file("agent/server.py")
# 理解超时的实现逻辑

# 5. 追踪相关的函数调用
grep("create_sandbox", path="agent/", include="*.py")
# 找到 sandbox.py 和 server.py 中的相关代码

# 6. 阅读上下游代码，形成完整理解
read_file("agent/utils/sandbox.py")
```

这个流程体现了一个重要原则：**代理应该先搜索、后修改**。系统提示强调代理必须在充分理解现有代码后才能开始实现变更，而搜索是建立这种理解的最高效手段。

## 9.8 大型代码库中的搜索优化

当代码库规模达到数十万行时，搜索效率成为关键因素。Open-SWE 通过以下方式优化大型代码库中的搜索体验：

**排除噪音目录**

```python
# 代理可以排除 node_modules、.git 等目录
execute("grep -rn --exclude-dir=node_modules --exclude-dir=.git 'pattern' .")

# 或使用 find + grep 组合
execute("find . -name '*.py' -not -path './.git/*' | xargs grep -n 'pattern'")
```

**利用 AGENTS.md 获取项目特定信息**

Open-SWE 支持从仓库中读取 `AGENTS.md` 配置文件，将其内容注入到系统提示中。这个文件可以包含项目特有的搜索提示：

```python
# agent/utils/agents_md.py（读取仓库配置）
async def read_agents_md_in_sandbox(sandbox_backend, repo_dir: str) -> str:
    """Read AGENTS.md from the repository root if it exists.

    This file contains repository-specific guidelines that are
    injected into the system prompt, helping the agent understand
    project conventions, important directories, and common patterns.
    """
    agents_md_path = f"{repo_dir}/AGENTS.md"
    try:
        result = sandbox_backend.read_file(agents_md_path)
        return result.content
    except Exception:
        return ""
```

通过 `AGENTS.md`，项目维护者可以告诉代理："核心业务逻辑在 `src/core/` 目录中"、"数据库模型在 `src/models/` 中"、"不要修改 `src/generated/` 目录中的文件"。这些信息大大减少了代理的搜索范围，提高了定位效率。

## 9.9 搜索与 LLM 上下文窗口的平衡

代码搜索结果最终要发送给 LLM 进行分析，而 LLM 的上下文窗口是有限的。这要求搜索工具在信息充分性和简洁性之间取得平衡：

- **太少的上下文**：LLM 无法理解代码的逻辑，可能做出错误的修改。
- **太多的上下文**：消耗过多 token，降低 LLM 的注意力质量，增加成本。

Open-SWE 通过以下机制管理这种平衡：

1. **上下文行控制**：`grep` 的 `-C` 参数控制每个匹配结果显示多少上下文行。
2. **结果截断**：超过一定数量的匹配结果会被截断，提示代理细化搜索。
3. **渐进式深入**：先 `glob` 或 `ls` 浏览结构，再 `grep` 搜索关键词，最后 `read_file` 读取完整文件。每一步逐渐深入，避免一次性加载过多信息。

**搜索工具的 Token 成本对比：**

```
工具调用               平均输出 tokens    适用阶段
─────────────────────────────────────────────────────
ls(".")               50-200 tokens     初始探索
glob("**/*.py")       100-500 tokens    文件发现
grep("keyword", -C3)  200-2000 tokens   关键词定位
read_file("path")     500-10000 tokens  深度理解
```

从左到右成本递增，但信息价值也递增。系统提示中"先 ls/glob，后 grep，最后 read_file"的隐含策略，正是引导 Agent 遵循这个成本曲线，避免过早使用高成本工具。

这种渐进式搜索策略与 LLM 的工作方式高度契合。LLM 每一步可以基于上一步的结果做出更精确的搜索决策，就像人类开发者在 IDE 中逐步缩小搜索范围一样。这比一次性 dump 整个代码库到上下文窗口要高效得多——不仅节省 token 成本，还提高了 LLM 的推理质量。

## 9.10 搜索结果在 Agent 决策循环中的角色

搜索不只是信息收集，它是 Agent 决策循环的核心驱动力。每次搜索结果都会更新 Agent 的"工作假设"，推动下一步行动：

```
用户任务："fix: ConnectionPool exhausted in high concurrency"
      |
      v  搜索阶段（建立工作假设）
grep("ConnectionPool", include="*.py")
→ 发现: src/db/pool.py:42 class ConnectionPool
→ 工作假设更新："问题在 db/pool.py"
      |
      v  深入阶段（验证假设）
read_file("src/db/pool.py")
→ 发现: max_connections=10 硬编码
→ 工作假设更新："需要改为可配置参数"
      |
      v  影响分析（确认修改范围）
grep("ConnectionPool\\(", include="*.py")
→ 发现: 3个调用点，均未传 max_connections
→ 工作假设确认："只需改 pool.py + 3处调用"
      |
      v  实现
edit_file("src/db/pool.py", ...)  # 添加 max_connections 参数
edit_file("src/api/handler.py", ...) # 更新调用
...
```

这个迭代的"搜索 → 假设更新 → 验证 → 搜索"循环是 Open-SWE 的 Understand 阶段的本质。系统提示强调"探索相关文件后再修改"，正是为了保证这个循环充分完成后再进入 Implement 阶段。

**设计取舍：搜索时是否应该缓存结果以节省重复搜索的开销？**

理论上，同一个 `grep` 命令在 Agent 一次运行内执行两次，第二次可以直接返回缓存结果。但 Open-SWE 没有实现搜索缓存，原因是：Agent 在两次相同搜索之间可能已经修改了文件（Implement 阶段），缓存结果会返回过时数据，导致 Agent 基于错误的"搜索结果"做出决策。对于写后读一致性要求极高的场景（Agent 修改代码 → 立即搜索验证修改），不缓存是正确的选择。沙箱中的 `grep` 执行通常只需 100-500ms，节省这个开销的收益远低于引入状态不一致的风险。

## 本章小结

本章分析了 Open-SWE 代码搜索与导航的完整体系。`grep` 工具（通过 `execute` 调用 Linux 原生 grep）提供了零配置、即时生效的文本搜索能力，支持正则表达式和 `--include` 文件过滤；`glob` 和 `ls` 工具提供了目录浏览和文件发现能力；通过 `execute` 工具在沙箱中运行 Python AST 分析脚本，代理还可以进行结构化的代码导航。搜索策略遵循"从宏观到微观"的五阶段原则（`ls` → `glob` → `grep` → `read_file` → AST analysis），先理解项目结构，再精确定位目标代码。`AGENTS.md` 配置文件（由 `agent/utils/agents_md.py` 读取并注入系统提示）让项目维护者可以向代理提供目录结构线索，进一步提升定位效率。实际中使用 `test -d` 模式（`agent/utils/github.py` L22-27）而非 git 命令验证仓库存在，体现了"最小依赖"的工程原则。文本搜索和结构化搜索各有所长，互为补充——前者适用于快速关键词定位，后者适用于理解代码语法结构和依赖关系。不缓存搜索结果是保证写后读一致性的刻意设计。
