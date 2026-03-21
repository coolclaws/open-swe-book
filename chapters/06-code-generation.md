# 第6章 代码生成与编辑工具

> "Measuring programming progress by lines of code is like measuring aircraft building progress by weight." —— Bill Gates

## 代码编辑：Agent 的核心输出

如果说规划是 Agent 的"大脑"，工具调用是 Agent 的"四肢"，那么代码编辑就是 Agent 最重要的"动作输出"。无论 Agent 读了多少文件、执行了多少搜索，最终的价值体现在它对代码的修改上——一个正确的 Patch 就是一切的终点。

Open-SWE 提供了三种层次的代码编辑工具：`file_write`（全文件写入）、`file_edit`（精确行编辑）、和 `git_apply`（Patch 应用）。它们分别对应不同的编辑场景和精度需求。

### 核心流程

代码编辑的完整管线如下：

```
LLM Decision (选择编辑方式)
  +---> Tool Selection
  |       +---> file_write  (全文件写入)
  |       +---> file_edit   (精确替换)
  |       +---> git_apply   (Patch 应用)
  +---> Validation (语法检查 / 唯一性检查 / 安全模式检测)
          +---> Apply (写入文件系统)
                  +---> Test (pytest 验证)
```

### 模块关系

三种编辑工具的定位与适用场景：

```
+-------------+------------------+-------------------------------+
| 工具        | 精度             | 适用场景                      |
+-------------+------------------+-------------------------------+
| file_write  | 低 (全文件覆盖)  | 创建新文件、小文件大规模重写  |
| file_edit   | 高 (精确替换)    | 对已有文件做局部修改 (最常用) |
| git_apply   | 最高 (Patch)     | 多文件协同修改、精确行号控制  |
+-------------+------------------+-------------------------------+
```

为什么不只提供一个"写文件"工具？因为不同的编辑操作有完全不同的风险-收益特征。全文件写入简单但危险——LLM 需要输出整个文件的内容，稍有遗漏就可能删除原有代码。精确行编辑安全但复杂——需要 LLM 精确指定修改位置和内容。Patch 应用最精确但对格式要求最高。提供多层次的工具让 LLM 可以根据编辑的规模和复杂度选择最合适的方式。

## FileWriteTool：全文件写入

```python
# open_swe/tools/file_ops.py
import os
import aiofiles
from langchain_core.tools import tool
from open_swe.utils.file_utils import resolve_path


@tool
async def file_write(
    file_path: str,
    content: str,
    repo_path: str,
) -> str:
    """将内容写入指定文件。如果文件不存在则创建。

    适用场景：创建新文件、或对小文件进行大规模修改。
    不适用场景：对大文件进行小范围修改（应使用 file_edit）。

    Args:
        file_path: 相对于仓库根目录的文件路径
        content: 要写入的完整文件内容
        repo_path: 仓库根目录的绝对路径

    Returns:
        写入结果的描述信息
    """
    full_path = resolve_path(repo_path, file_path)

    # 确保父目录存在
    os.makedirs(os.path.dirname(full_path), exist_ok=True)

    # 写入前备份（用于回滚）
    backup = None
    if os.path.exists(full_path):
        async with aiofiles.open(full_path, "r") as f:
            backup = await f.read()

    # 基本验证：检查内容是否为空
    if not content.strip():
        return "Error: Cannot write empty content to file"

    # 写入文件
    async with aiofiles.open(full_path, "w") as f:
        await f.write(content)

    line_count = content.count("\n") + 1
    return f"Successfully wrote {line_count} lines to {file_path}"
```

`file_write` 工具内置了几个防御性措施。路径解析通过 `resolve_path` 防止路径穿越攻击。空内容检查防止 LLM 意外清空文件（这是一个真实存在的失败模式——LLM 有时会"忘记"输出文件内容的主体部分）。写入前备份为后续的回滚操作保留了可能性。

注意 docstring 中的"适用场景"和"不适用场景"说明——这不是写给人看的，而是写给 LLM 看的。LangChain 的 `@tool` 装饰器会将 docstring 作为工具描述传递给 LLM，帮助模型在 `file_write` 和 `file_edit` 之间做出正确的选择。

## FileEditTool：精确行编辑

精确编辑是 Open-SWE 最常用也最关键的代码修改工具：

```python
# open_swe/tools/file_ops.py
@tool
async def file_edit(
    file_path: str,
    old_content: str,
    new_content: str,
    repo_path: str,
) -> str:
    """精确替换文件中的指定内容。

    通过"搜索并替换"的方式修改文件，比 file_write 更安全，
    因为只修改指定的部分，不会意外影响文件的其他区域。

    Args:
        file_path: 相对于仓库根目录的文件路径
        old_content: 要被替换的原始内容（必须精确匹配）
        new_content: 替换后的新内容
        repo_path: 仓库根目录的绝对路径

    Returns:
        编辑结果的描述信息
    """
    full_path = resolve_path(repo_path, file_path)

    if not os.path.exists(full_path):
        return f"Error: File {file_path} does not exist"

    async with aiofiles.open(full_path, "r") as f:
        current_content = await f.read()

    # 验证 old_content 存在且唯一
    occurrences = current_content.count(old_content)

    if occurrences == 0:
        # 提供有用的错误信息帮助 Agent 诊断问题
        return (
            f"Error: Could not find the specified content in {file_path}. "
            f"The file has {len(current_content.splitlines())} lines. "
            f"Please use file_read to check the current content."
        )

    if occurrences > 1:
        return (
            f"Error: Found {occurrences} occurrences of the specified content "
            f"in {file_path}. Please provide a more specific old_content "
            f"that uniquely identifies the section to edit."
        )

    # 执行替换
    updated_content = current_content.replace(old_content, new_content, 1)

    # 语法验证（针对 Python 文件）
    if file_path.endswith(".py"):
        syntax_error = validate_python_syntax(updated_content)
        if syntax_error:
            return (
                f"Warning: Edit would introduce syntax error: {syntax_error}. "
                f"Edit applied but please review."
            )

    async with aiofiles.open(full_path, "w") as f:
        await f.write(updated_content)

    old_lines = old_content.count("\n") + 1
    new_lines = new_content.count("\n") + 1
    return (
        f"Successfully edited {file_path}: "
        f"replaced {old_lines} lines with {new_lines} lines"
    )


def validate_python_syntax(content: str) -> str | None:
    """验证 Python 代码的语法正确性。"""
    import ast
    try:
        ast.parse(content)
        return None
    except SyntaxError as e:
        return f"Line {e.lineno}: {e.msg}"
```

`file_edit` 的 search-and-replace 设计是经过深思熟虑的选择：

**精确匹配 vs 模糊匹配。** `old_content` 必须在文件中精确出现一次。这看似严格，但实际上是最安全的方案。模糊匹配（如正则表达式）可能导致意外替换——想象一下用正则 `def func\(.*\):` 来匹配一个函数签名，可能会匹配到多个同名但不同参数的重载。精确匹配消除了歧义。

**唯一性检查。** 当 `old_content` 在文件中出现多次时，工具拒绝执行并要求 Agent 提供更具体的上下文。这个设计将"哪里需要修改"的决策权完全交给 Agent（LLM），工具层不做任何猜测。

**语法验证。** 对 Python 文件进行 `ast.parse` 语法检查是一个"早期警告"机制。虽然工具仍然会应用编辑（因为有些中间状态可能暂时语法错误），但警告信息会帮助 Agent 意识到问题并及时修正。

**错误信息的设计。** 注意错误返回中包含了行动建议——"Please use file_read to check the current content"。这不是普通的错误消息，而是对 Agent 的引导。LLM 在收到这个消息后，会自然地调用 `file_read` 查看文件内容，然后用正确的 `old_content` 重试。这种"错误消息即指令"的设计模式在 Agent 系统中极其有效。

## Diff/Patch 应用

对于更复杂的编辑场景，Open-SWE 支持标准的 unified diff 格式：

```python
# open_swe/tools/git.py
import asyncio
import tempfile
from langchain_core.tools import tool


@tool
async def git_apply(
    patch_content: str,
    repo_path: str,
) -> str:
    """应用一个 unified diff 格式的 patch。

    适用场景：多文件的协同修改、或需要精确控制行号的编辑。
    patch 格式应为标准的 'git diff' 输出格式。

    Args:
        patch_content: unified diff 格式的 patch 内容
        repo_path: 仓库根目录的绝对路径

    Returns:
        应用结果的描述信息
    """
    # 将 patch 写入临时文件
    with tempfile.NamedTemporaryFile(
        mode="w", suffix=".patch", delete=False
    ) as f:
        f.write(patch_content)
        patch_file = f.name

    try:
        # 先检查 patch 是否可以干净地应用
        check_process = await asyncio.create_subprocess_exec(
            "git", "apply", "--check", patch_file,
            cwd=repo_path,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, check_stderr = await check_process.communicate()

        if check_process.returncode != 0:
            error_msg = check_stderr.decode().strip()
            return (
                f"Error: Patch cannot be applied cleanly.\n"
                f"Details: {error_msg}\n"
                f"Common fixes: check line numbers, ensure file content "
                f"matches the patch context."
            )

        # 应用 patch
        apply_process = await asyncio.create_subprocess_exec(
            "git", "apply", patch_file,
            cwd=repo_path,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, apply_stderr = await apply_process.communicate()

        if apply_process.returncode == 0:
            return "Patch applied successfully"
        else:
            return f"Error applying patch: {apply_stderr.decode().strip()}"

    finally:
        os.unlink(patch_file)
```

`git apply --check` 在实际应用前先进行"干运行"——如果 patch 不能干净应用（例如上下文不匹配），它会报错但不会修改任何文件。这个两步策略避免了部分应用（partial apply）导致的文件损坏。

在实践中，`git_apply` 的使用频率低于 `file_edit`。原因是 LLM 生成正确的 unified diff 格式（包括精确的行号、上下文行、`---`/`+++` 头部）比生成 search-and-replace 的 `old_content`/`new_content` 困难得多。但在某些场景下——比如需要同时修改多个文件——`git_apply` 是更高效的选择。

## LLM 输出到文件变更的转换

Agent 的核心循环是：LLM 输出一个工具调用 → 工具执行 → 结果返回给 LLM。在代码编辑场景中，这个过程涉及 LLM 输出的结构化解析：

```python
# open_swe/agent/nodes.py（Agent 节点调用 LLM 后的处理）
async def agent_node(state: AgentState) -> dict:
    """Agent 节点——LLM 的输出会被自动解析为工具调用。"""
    llm = ChatOpenAI(model="gpt-4", temperature=0.0)
    llm_with_tools = llm.bind_tools([
        file_read,
        file_write,
        file_edit,
        shell_exec,
        code_search,
        git_diff,
        git_apply,
        run_tests,
    ])

    response = await llm_with_tools.ainvoke(state["messages"])

    # response.tool_calls 由 LangChain 自动解析
    # 例如一个 file_edit 调用会被解析为：
    # {
    #     "name": "file_edit",
    #     "args": {
    #         "file_path": "src/parser.py",
    #         "old_content": "def parse(data):\n    return data",
    #         "new_content": "def parse(data):\n    if not data:\n        raise ValueError('Empty data')\n    return data",
    #     },
    #     "id": "call_abc123",
    # }

    return {"messages": [response]}
```

LLM 通过 Function Calling（或 Tool Use）协议以 JSON 格式返回工具调用请求。LangChain 的 `bind_tools` 方法将工具的 Schema 注册到 LLM 调用中，LLM 返回的 JSON 会被自动解析为 `tool_calls` 列表。这个过程对开发者来说是透明的——你只需要定义好工具的参数 Schema（通过函数签名和 docstring），框架处理剩余的一切。

## 编辑验证：多层防御

代码编辑是高风险操作——一个错误的修改可能导致编译失败、测试崩溃、甚至引入安全漏洞。Open-SWE 通过多层验证来降低风险：

### 第一层：工具级验证

```python
# open_swe/tools/validators.py
import ast
import json


def validate_edit(
    file_path: str,
    old_content: str,
    new_content: str,
    full_file_content: str,
) -> list[str]:
    """验证编辑操作的合理性，返回警告列表。"""
    warnings = []

    # 检查 1：编辑是否导致文件大幅缩小（可能是意外删除）
    old_lines = full_file_content.count("\n")
    new_file = full_file_content.replace(old_content, new_content, 1)
    new_lines = new_file.count("\n")

    if old_lines > 10 and new_lines < old_lines * 0.5:
        warnings.append(
            f"Warning: Edit reduces file from {old_lines} to {new_lines} "
            f"lines (>{50}% reduction). This might be unintentional."
        )

    # 检查 2：Python 语法验证
    if file_path.endswith(".py"):
        try:
            ast.parse(new_file)
        except SyntaxError as e:
            warnings.append(
                f"Warning: Edit introduces Python syntax error at line "
                f"{e.lineno}: {e.msg}"
            )

    # 检查 3：JSON 语法验证
    if file_path.endswith(".json"):
        try:
            json.loads(new_file)
        except json.JSONDecodeError as e:
            warnings.append(
                f"Warning: Edit produces invalid JSON: {e.msg}"
            )

    # 检查 4：检查是否引入了常见的错误模式
    dangerous_patterns = [
        ("import os; os.system", "Potential command injection"),
        ("eval(", "Use of eval() is potentially unsafe"),
        ("__import__", "Dynamic import detected"),
    ]
    for pattern, description in dangerous_patterns:
        if pattern in new_content and pattern not in old_content:
            warnings.append(f"Security warning: {description}")

    return warnings
```

验证函数返回的是"警告"而非"错误"——编辑仍然会被执行，但警告信息会返回给 Agent。这是因为某些看似可疑的编辑可能是合理的（比如确实需要删除大段废弃代码），让 Agent 基于完整上下文做出判断比工具层硬性拒绝更合适。

**设计取舍：** 验证层选择返回 Warning（警告）而非 Error（错误）体现了一个重要的取舍。如果采用严格的 Error 策略——语法错误直接拒绝编辑——可以在源头阻止错误代码进入文件系统，但代价是 LLM 可能陷入反复重试的死循环，尤其是当它需要分多步完成一个涉及多处改动的编辑时，中间状态可能暂时不合法。Warning 策略允许编辑落地，将判断权交给 Agent，Agent 可以在后续步骤中修复问题或通过测试发现问题。这种"宽进严出"的哲学——编辑时宽容、测试时严格——在实践中被证明能更好地支持 Agent 的多步编辑工作流。

### 第二层：测试验证

```python
# open_swe/tools/testing.py
@tool
async def run_tests(
    test_path: str,
    repo_path: str,
    timeout: int = 120,
) -> str:
    """运行指定的测试文件或测试目录。

    Args:
        test_path: 测试文件或目录的相对路径
        repo_path: 仓库根目录的绝对路径
        timeout: 超时时间（秒）

    Returns:
        测试结果的摘要信息
    """
    process = await asyncio.create_subprocess_exec(
        "python", "-m", "pytest", test_path,
        "-x",           # 遇到第一个失败就停止
        "--tb=short",   # 简短的 traceback
        "-q",           # 安静模式，减少输出
        cwd=repo_path,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )

    try:
        stdout, stderr = await asyncio.wait_for(
            process.communicate(),
            timeout=timeout,
        )
    except asyncio.TimeoutError:
        process.kill()
        return f"Tests timed out after {timeout} seconds"

    output = stdout.decode("utf-8", errors="replace")
    error_output = stderr.decode("utf-8", errors="replace")

    # 解析测试结果
    result_summary = parse_test_output(output)

    if process.returncode == 0:
        return f"All tests passed. {result_summary}"
    else:
        # 包含失败信息以帮助 Agent 诊断问题
        return (
            f"Tests failed. {result_summary}\n"
            f"Output:\n{truncate(output, max_chars=2000)}\n"
            f"Errors:\n{truncate(error_output, max_chars=1000)}"
        )


def parse_test_output(output: str) -> str:
    """从 pytest 输出中提取关键统计信息。"""
    import re
    # 匹配 pytest 的摘要行，如 "3 passed, 1 failed, 2 skipped"
    summary_match = re.search(
        r"(\d+ passed)?.*?(\d+ failed)?.*?(\d+ error)?.*?(\d+ skipped)?",
        output,
    )
    if summary_match:
        parts = [g for g in summary_match.groups() if g]
        return ", ".join(parts)
    return "Could not parse test summary"


def truncate(text: str, max_chars: int = 2000) -> str:
    """截断过长的文本，保留头尾。"""
    if len(text) <= max_chars:
        return text
    half = max_chars // 2
    return text[:half] + "\n... [truncated] ...\n" + text[-half:]
```

测试输出的截断（`truncate`）是一个重要的实践考量。pytest 的完整输出可能包含数千行（特别是大型测试套件），将全部内容放入 LLM 的上下文窗口既浪费 Token 又可能稀释关键信息。保留头尾是一个启发式策略——头部通常包含第一个失败测试的详情，尾部包含统计摘要。

`-x` 参数（遇到第一个失败就停止）同样是为了减少噪音。当 Agent 的修改引入了一个影响多个测试的 Bug 时，100 个测试的失败详情对诊断问题没有比 1 个更有帮助——反而可能让 LLM 困惑。

## 代码生成的常见模式

通过分析 Open-SWE 在 SWE-bench 上的运行日志，可以归纳出几种典型的代码生成模式：

### 模式一：Read-Understand-Edit

```python
# 典型的 Agent 行为序列（概念性描述）
# open_swe/examples/pattern_read_edit.py

# Step 1: Agent 读取目标文件
# tool_call: file_read(file_path="src/config.py")

# Step 2: Agent 分析代码，识别问题位置

# Step 3: Agent 进行精确编辑
# tool_call: file_edit(
#     file_path="src/config.py",
#     old_content="def load_config(path):\n    with open(path) as f:\n        return json.load(f)",
#     new_content="def load_config(path):\n    if not os.path.exists(path):\n        raise FileNotFoundError(f'Config file not found: {path}')\n    with open(path) as f:\n        return json.load(f)",
# )

# Step 4: Agent 运行测试验证
# tool_call: run_tests(test_path="tests/test_config.py")
```

这是最常见也最成功的模式——先读取、再理解、再编辑、最后验证。它对应了 Planner 中"先理解再行动"的指导原则。

### 模式二：Search-Navigate-Edit

```python
# 当 Agent 不确定需要修改哪个文件时
# open_swe/examples/pattern_search_edit.py

# Step 1: Agent 搜索相关代码
# tool_call: code_search(query="parse_config", repo_path="/tmp/repo")

# Step 2: 根据搜索结果，读取最相关的文件
# tool_call: file_read(file_path="src/utils/config_parser.py")

# Step 3: 进行编辑
# tool_call: file_edit(...)
```

### 模式三：Edit-Test-Fix Loop

```python
# 当第一次编辑未能通过测试时
# open_swe/examples/pattern_edit_fix.py

# Step 1: Agent 进行编辑
# tool_call: file_edit(file_path="src/handler.py", ...)

# Step 2: 运行测试——失败
# tool_call: run_tests(test_path="tests/")
# Result: "1 failed: test_edge_case"

# Step 3: Agent 分析失败原因，读取测试代码
# tool_call: file_read(file_path="tests/test_handler.py")

# Step 4: Agent 进行补充编辑
# tool_call: file_edit(file_path="src/handler.py", ...)

# Step 5: 再次运行测试——通过
# tool_call: run_tests(test_path="tests/")
# Result: "All tests passed"
```

这些模式不是硬编码在 Agent 中的——它们是 LLM 在 Prompt 引导和工具约束下自然涌现的行为。Open-SWE 的架构哲学是提供正确的工具和正确的引导，让 LLM 自主选择最合适的行为模式，而非预设固定的执行流程。

## 最终 Patch 的生成

当 Agent 完成所有修改后，需要将变更汇总为一个可提交的 Git patch：

```python
# open_swe/agent/patch_generator.py
import asyncio


async def generate_final_patch(repo_path: str) -> str:
    """生成包含所有文件变更的 Git patch。

    这是 Agent 的最终输出——一个可以通过 git apply 应用的 patch。
    """
    # 获取所有未暂存的修改
    process = await asyncio.create_subprocess_exec(
        "git", "diff",
        cwd=repo_path,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await process.communicate()

    patch = stdout.decode("utf-8")

    if not patch.strip():
        # 检查是否有已暂存但未提交的修改
        process = await asyncio.create_subprocess_exec(
            "git", "diff", "--cached",
            cwd=repo_path,
            stdout=asyncio.subprocess.PIPE,
        )
        stdout, _ = await process.communicate()
        patch = stdout.decode("utf-8")

    if not patch.strip():
        return ""  # Agent 没有进行任何修改

    return patch


async def validate_patch(patch: str, repo_path: str) -> dict:
    """验证 patch 的基本合理性。"""
    lines = patch.split("\n")

    stats = {
        "files_changed": 0,
        "lines_added": 0,
        "lines_removed": 0,
        "is_valid": True,
        "warnings": [],
    }

    for line in lines:
        if line.startswith("diff --git"):
            stats["files_changed"] += 1
        elif line.startswith("+") and not line.startswith("+++"):
            stats["lines_added"] += 1
        elif line.startswith("-") and not line.startswith("---"):
            stats["lines_removed"] += 1

    # 警告：修改文件数过多
    if stats["files_changed"] > 10:
        stats["warnings"].append(
            f"Patch modifies {stats['files_changed']} files — "
            f"this seems excessive for a single issue fix."
        )

    # 警告：纯删除（没有添加任何代码）
    if stats["lines_added"] == 0 and stats["lines_removed"] > 0:
        stats["warnings"].append(
            "Patch only removes code without adding any — "
            "please verify this is intentional."
        )

    return stats
```

最终的 Patch 生成使用 `git diff` 而非手动拼接各次 `file_edit` 的变更。这确保了输出格式的标准性（unified diff）和完整性（包括文件权限变更、二进制文件等 `file_edit` 可能遗漏的元信息）。`validate_patch` 的检查在提交 Patch 之前提供最后一道质量闸门——修改了超过 10 个文件的"Bug 修复"几乎一定有问题。

## 工具 Schema 的设计哲学

Open-SWE 的工具 Schema 设计遵循一个核心原则：**对 LLM 友好**。

```python
# open_swe/tools/schema_example.py
# 对比两种 Schema 设计——

# 不好的设计：参数名含义不清，缺乏引导
@tool
async def edit(p: str, o: str, n: str, r: str) -> str:
    """Edit a file."""
    ...

# 好的设计：参数名清晰，docstring 详尽
@tool
async def file_edit(
    file_path: str,
    old_content: str,
    new_content: str,
    repo_path: str,
) -> str:
    """Replace specific content in a file with new content.

    The old_content must exactly match a unique section of the file.
    If old_content appears multiple times, the edit will fail —
    provide more surrounding context to make it unique.

    Args:
        file_path: Path relative to repo root (e.g., 'src/main.py')
        old_content: Exact text to be replaced (must be unique in file)
        new_content: New text to replace old_content with
        repo_path: Absolute path to repository root
    """
    ...
```

LLM 在调用工具时，依赖工具名称、参数名称和描述来理解如何正确使用。清晰的命名（`old_content` vs `o`）和详尽的描述（包括使用示例和失败场景）直接影响工具调用的成功率。在 Open-SWE 的实验中，改善工具 Schema 的描述质量可以将工具调用的正确率提升 10-20%——这不需要修改任何逻辑代码，纯粹是"文档"层面的优化。

## 代码生成工具的关键设计取舍

**设计取舍：为什么提供 `file_edit`（精确替换）而非只有 `file_write`（全文件重写）？**

`file_write` 更简单，只需要 LLM 生成完整的新文件内容。但对于大型文件（500+ 行），`file_write` 要求 LLM 在输出中精确复现大量未修改的代码，既浪费 token（需要大量输出 token），又引入了 LLM 可能"幻觉式简化"某行代码的风险。`file_edit` 只需要 LLM 提供要替换的原始片段和新内容，最小化了输出，也最小化了意外改动的范围。两者互补：小文件或大规模重写用 `file_write`，局部修改用 `file_edit`。

**设计取舍：`file_edit` 为什么要求精确字符串匹配而非行号匹配？**

行号匹配（"替换第 42-45 行"）的优势是更简单——LLM 不需要记住精确的代码文本。但行号会随着代码变化而失效：如果 Agent 在当前轮次已经修改了文件的前半部分，后续基于原始行号的编辑会指向错误的位置。精确字符串匹配不依赖于行号，只要原始文本存在于文件中就能正确定位。唯一性检查（确保 `old_content` 在文件中只出现一次）防止了替换错误位置的风险。代价是 LLM 需要精确复现原始文本（包括缩进、空行），对记忆精度要求较高。

**设计取舍：测试输出截断为什么保留"头尾"而不是"前 N 行"？**

只保留前 N 行的问题是：当测试套件有 100 个失败时，"前 N 行"可能全是第一个失败的详细堆栈追踪，而最重要的统计摘要（"100 failed, 5 passed"）在最后一行。保留头尾（前半 + 后半）确保了 LLM 同时看到：最重要的失败详情（头部通常是第一个失败）和关键统计摘要（尾部通常是 `N failed, M passed`）。这比截断策略更能帮助 LLM 理解测试结果的全局状况。

**设计取舍：安全模式检测为什么作为"警告"而非"阻止"？**

如果将 `rm -rf /`、`DROP TABLE` 等危险模式检测为硬性阻止，Agent 可能在某些合法场景下无法工作（如测试文件明确需要清理某个目录）。作为警告，LLM 会在上下文中看到"⚠️ Potential dangerous operation detected"，并在大多数情况下自主决定停止或寻求确认。将判断权保留给 LLM（而非硬编码规则），更符合"LLM 作为决策者"的设计哲学。真正的安全保障来自沙箱隔离——即使 LLM 决定执行危险命令，影响范围也被限制在沙箱内。

## 本章小结

本章详细分析了 Open-SWE 的代码生成与编辑工具体系。三层编辑工具——`file_write`（全文件写入）、`file_edit`（精确替换）、`git_apply`（Patch 应用）——分别适用于不同规模和精度需求的编辑场景。`file_edit` 的精确字符串匹配 + 唯一性检查设计确保编辑安全性，其错误消息中嵌入了对 Agent 的行动指引（"Try reading the file again"）。多层验证体系（语法检查、大幅缩小警告、安全模式检测、测试验证）构建了从工具级到系统级的防御纵深。测试输出截断采用"保留头尾"策略，同时提供失败详情和统计摘要。LLM 的工具调用通过 Function Calling 协议自动解析，工具 Schema 的清晰设计（清晰命名 + 详尽描述）直接影响调用成功率（可提升 10-20%）。最终的 Git Patch 通过 `git diff` 标准化生成，并经过完整性验证后输出。
