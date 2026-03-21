# 第7章 文件系统操作工具

> "软件工程的本质是对文件的创造与变换。一个无法读写文件的编程代理，就像一个没有双手的工匠。"
> —— 改编自 Frederick Brooks

## 引言

在 Open-SWE 的工具生态中，文件系统操作是最基础也最关键的一环。一个自动化编程代理（coding agent）要完成任何实质性的软件工程任务——无论是修复 bug、实现新功能还是重构代码——都必须能够读取现有代码、创建新文件、编辑已有文件以及浏览目录结构。Open-SWE 构建在 Deep Agents 框架之上，后者提供了一套精心设计的文件系统工具，包括 `read_file`、`write_file`、`edit_file`、`ls` 和 `glob`。本章将深入分析这些工具的设计理念、注册机制、路径解析策略以及安全沙箱中的权限管理。

## 7.1 Deep Agents 内置文件工具概览

Open-SWE 并没有从零开始构建文件操作工具，而是直接复用了 Deep Agents 框架提供的核心工具集。这是一个重要的架构决策——通过组合而非重写，Open-SWE 获得了一条"升级路径"，可以持续拉取上游改进。

Deep Agents 提供的文件系统相关工具包括：

| 工具名称 | 功能描述 |
|---------|---------|
| `read_file` | 读取指定路径的文件内容 |
| `write_file` | 将内容写入指定路径（创建或覆盖） |
| `edit_file` | 对已有文件进行局部编辑 |
| `ls` | 列出目录内容 |
| `glob` | 基于模式匹配查找文件 |

这些工具作为 `create_deep_agent` 函数的内置能力自动注入到代理中，不需要在 Open-SWE 的自定义工具列表中显式声明：

```python
# agent/server.py
from deepagents import create_deep_agent

return create_deep_agent(
    model=make_model("anthropic:claude-opus-4-6", temperature=0, max_tokens=20_000),
    system_prompt=construct_system_prompt(
        repo_dir,
        linear_project_id=linear_project_id,
        linear_issue_number=linear_issue_number,
        agents_md=agents_md,
    ),
    tools=[
        http_request,
        fetch_url,
        commit_and_open_pr,
        linear_comment,
        slack_thread_reply,
        github_comment,
    ],
    backend=sandbox_backend,
    middleware=[
        ToolErrorMiddleware(),
        check_message_queue_before_model,
        ensure_no_empty_msg,
        open_pr_if_needed,
    ],
).with_config(config)
```

注意 `tools` 列表中并没有 `read_file` 或 `write_file`——它们由 Deep Agents 框架通过 `backend` 参数自动提供。当传入 `sandbox_backend` 后，框架会自动将文件操作工具绑定到该沙箱环境。

将文件工具内置于框架层而非应用层，有几个显著优势：

1. **一致性保证**：所有基于 Deep Agents 构建的代理共享同一套经过验证的文件操作实现，避免每个项目各自实现带来的碎片化问题。
2. **沙箱绑定**：文件操作自动限定在沙箱环境内，无需应用层额外处理安全边界。
3. **减少配置负担**：开发者只需关注业务特有的自定义工具（如 `commit_and_open_pr`），基础能力开箱即用。

### 核心流程

文件操作的请求在 Agent 与沙箱之间的完整流转过程，包括路径解析的多级回退机制：

```
Agent Request (read/write/edit/ls/glob)
        |
        v
+----------------------------------+
| Deep Agents 内置工具层            |
| read_file(path) / write_file()   |
| edit_file() / ls() / glob()      |
+----------------------------------+
        |  路径解析
        v
+----------------------------------+
| aresolve_sandbox_work_dir()      |  <-- 多级回退
| (agent/utils/sandbox_paths.py)   |
| 优先级：                          |
|  1. sandbox.get_work_dir()       |
|  2. shell `pwd` 命令             |
|  3. sandbox.get_user_home_dir()  |
|  4. shell `$HOME` 变量           |
+----------------------------------+
        |  解析出绝对路径
        v
+----------------------------------+
| Sandbox Backend (协议层)          |
| LangSmith / Modal / Daytona /    |
| Runloop / Local                  |
+----------------------------------+
        |  隔离执行
        v
+----------------------------------+
| 沙箱内文件系统                    |
| /home/user/repo/<owner>/<name>/  |
| +---------+---------+---------+  |
| | src/    | tests/  | .git/   |  |
| +---------+---------+---------+  |
+----------------------------------+
        |  Result (内容 / 确认 / 错误)
        v
ToolErrorMiddleware 捕获异常
        |
        v
LLM (解读结果，决定下一步)
```

## 7.2 文件读取工具（read_file）

`read_file` 是代理使用频率最高的工具之一。在解决任何编程任务之前，代理必须先理解现有代码的结构和逻辑。该工具接受文件路径作为参数，通过沙箱后端读取文件内容并返回给 LLM。

典型的工具调用模式如下：

```python
# deepagents/tools/filesystem.py（概念性示意）
def read_file(file_path: str) -> dict:
    """Read the contents of a file at the given path.

    Args:
        file_path: Absolute or relative path to the file to read.

    Returns:
        Dictionary with file content and metadata.
    """
    result = sandbox_backend.read_file(file_path)
    return {
        "content": result.content,
        "path": file_path,
        "size": len(result.content),
    }
```

关键设计点在于：工具的 docstring 同时充当了 LLM 的工具描述。正如 Open-SWE 的定制化文档所说："The agent will automatically see the tool's name, docstring, and parameter types — the docstring serves as the tool description." 这意味着 docstring 的质量直接影响 LLM 对工具的理解和使用效果。

## 7.3 文件写入与编辑工具

`write_file` 和 `edit_file` 是代理执行代码变更的核心手段。两者的区别体现了一个重要的设计考量：

- **`write_file`**：整体写入，适用于创建新文件或完全重写已有文件。
- **`edit_file`**：局部编辑，适用于对已有文件的特定部分进行修改。

**设计取舍：为什么在 Deep Agents 框架层提供文件工具，而非让 Agent 通过 `execute` 调用系统命令（如 `cat`、`echo`、`sed`）？**

让 Agent 通过 `execute` 调用 `cat`/`echo`/`sed` 来读写文件是完全可行的，且无需框架额外支持。但框架内置的文件工具有三个不可替代的优势：第一，接口一致性——`read_file(path)` 比 `execute(f"cat {path}")` 语义更清晰，LLM 更不容易犯错（如忘记引号导致路径含空格时失败）；第二，编码处理——框架工具自动处理文件编码（UTF-8、Latin-1 等），`cat` 命令可能在遇到二进制文件时输出乱码；第三，错误消息更友好——框架工具在文件不存在时返回结构化的错误消息，而不是 shell 的原始错误输出。代价是增加了框架层的复杂度，但这是"API 设计"换"使用简单性"的值得取舍。

```python
# deepagents/tools/filesystem.py（概念性示意）
def write_file(file_path: str, content: str) -> dict:
    """Write content to a file, creating it if necessary.

    Args:
        file_path: Path where the file should be written.
        content: The full content to write to the file.

    Returns:
        Dictionary confirming the write operation.
    """
    sandbox_backend.write_file(file_path, content)
    return {"success": True, "path": file_path, "bytes_written": len(content)}


def edit_file(file_path: str, old_content: str, new_content: str) -> dict:
    """Edit a file by replacing old_content with new_content.

    Args:
        file_path: Path to the file to edit.
        old_content: The exact text to find and replace.
        new_content: The text to replace it with.

    Returns:
        Dictionary confirming the edit operation.
    """
    current = sandbox_backend.read_file(file_path).content
    if old_content not in current:
        return {"error": "old_content not found in file"}
    updated = current.replace(old_content, new_content, 1)
    sandbox_backend.write_file(file_path, updated)
    return {"success": True, "path": file_path}
```

### 为什么同时提供 write_file 和 edit_file

这个设计决策值得深入讨论。对于 LLM 来说，生成完整文件内容比精确的局部替换更容易出错——当文件很长时，LLM 可能遗漏原有内容的某些部分。`edit_file` 通过要求 LLM 仅指定需要变更的部分，大幅降低了意外破坏其他代码的风险。

但 `edit_file` 也有其局限性：它依赖精确的文本匹配来定位替换位置，如果 LLM 对 `old_content` 的记忆有误（例如缩进不对、遗漏空行），操作就会失败。因此两种工具互为补充——简单的修改用 `edit_file`，需要大规模重写时用 `write_file`。

## 7.4 目录浏览工具（ls 和 glob）

理解项目结构是编程任务的第一步。`ls` 和 `glob` 两个工具分别服务于不同的浏览需求：

- **`ls`**：列出指定目录的直接内容，类似于 Linux 的 `ls` 命令。适用于了解某个目录下有哪些文件和子目录。
- **`glob`**：基于模式匹配搜索文件路径，如 `**/*.py` 查找所有 Python 文件。适用于在整个项目中查找特定类型的文件。

```python
# deepagents/tools/filesystem.py（概念性示意）
def ls(directory: str = ".") -> dict:
    """List contents of a directory.

    Args:
        directory: Path to the directory to list (default: current directory).

    Returns:
        Dictionary with list of files and directories.
    """
    result = sandbox_backend.execute(f"ls -la {shlex.quote(directory)}")
    return {"entries": result.output, "directory": directory}


def glob(pattern: str) -> dict:
    """Find files matching a glob pattern.

    Args:
        pattern: Glob pattern (e.g., '**/*.py', 'src/*.ts').

    Returns:
        Dictionary with list of matching file paths.
    """
    result = sandbox_backend.execute(f"find . -path {shlex.quote(pattern)} -type f")
    return {"matches": result.output.strip().split("\n"), "pattern": pattern}
```

## 7.5 路径解析与沙箱安全

文件操作中最关键的安全问题是路径解析。Open-SWE 的所有文件操作都在沙箱环境中执行，路径解析由 `sandbox_paths.py` 模块处理：

```python
# 文件: agent/utils/sandbox_paths.py L16-26
def resolve_repo_dir(sandbox_backend: SandboxBackendProtocol, repo_name: str) -> str:
    """Resolve the repository directory for a sandbox backend."""
    if not repo_name:
        raise ValueError("repo_name must be a non-empty string")
    work_dir = resolve_sandbox_work_dir(sandbox_backend)
    return posixpath.join(work_dir, repo_name)

async def aresolve_repo_dir(sandbox_backend: SandboxBackendProtocol, repo_name: str) -> str:
    """Async wrapper around resolve_repo_dir for use in event-loop code."""
    return await asyncio.to_thread(resolve_repo_dir, sandbox_backend, repo_name)
```

`resolve_sandbox_work_dir` 的工作目录发现策略使用了带缓存的多级回退：

```python
# 文件: agent/utils/sandbox_paths.py L30-55
def resolve_sandbox_work_dir(sandbox_backend: SandboxBackendProtocol) -> str:
    """Resolve a writable base directory for repository operations."""
    # 先检查缓存（避免每次操作都重新探测）
    cached = getattr(sandbox_backend, _WORK_DIR_CACHE_ATTR, None)
    if isinstance(cached, str) and cached:
        return cached

    checked_candidates = []
    for candidate in _iter_work_dir_candidates(sandbox_backend):
        checked_candidates.append(candidate)
        # 验证：目录存在且可写
        if _is_writable_directory(sandbox_backend, candidate):
            _cache_work_dir(sandbox_backend, candidate)  # 写入缓存
            return candidate

    raise RuntimeError(
        f"Failed to resolve a writable sandbox work directory. "
        f"Candidates checked: {', '.join(checked_candidates)}"
    )

def _is_writable_directory(sandbox_backend, directory: str) -> bool:
    safe_directory = shlex.quote(directory)
    result = sandbox_backend.execute(
        f"test -d {safe_directory} && test -w {safe_directory}"
    )
    return result.exit_code == 0
```

候选路径的遍历顺序（`_iter_work_dir_candidates`）：
1. `sandbox.get_work_dir()` 方法（提供商明确声明的工作目录）
2. Shell `pwd` 命令（当前进程的工作目录）
3. `sandbox.get_user_home_dir()` / `sandbox.get_user_root_dir()`（用户主目录）
4. Shell `printf '%s' "$HOME"` 命令（环境变量中的家目录）

每个候选路径都经过 `test -d && test -w` 双重验证。这种多重回退（fallback）策略确保了在不同沙箱提供商（Modal、Daytona、Runloop、LangSmith、Local）环境下都能正确工作。

不同的沙箱提供商有不同的文件系统布局和权限模型。Modal 可能将工作目录设在 `/root`，而 LangSmith sandbox 可能使用 `/home/user`。通过优先级回退机制，代码无需为每种后端硬编码路径，实现了真正的提供商无关性。同时，结果缓存在沙箱后端对象上（通过 `setattr`），避免了每次文件操作都重新执行路径发现。

**设计取舍：为什么用 `setattr` 缓存而非全局字典？**

将缓存存储在 `sandbox_backend` 对象本身（`setattr(sandbox_backend, _WORK_DIR_CACHE_ATTR, work_dir)`）而非全局字典，有两个好处：第一，缓存的生命周期与沙箱实例绑定——当沙箱对象被垃圾回收时缓存自动清除，不会产生内存泄漏；第二，无需管理 sandbox_id 到缓存值的映射，代码更简洁。代价是依赖 Python 的动态属性系统，如果 sandbox_backend 是 `__slots__` 类可能会失败（故意用 try/except 忽略此情况，见 `_cache_work_dir` 函数）。

## 7.6 凭证文件的安全处理

在文件系统操作中，一个特别值得注意的安全实践是 Git 凭证的处理方式：

```python
# agent/utils/github.py
_CRED_FILE_PATH = "/tmp/.git-credentials"

def setup_git_credentials(sandbox_backend, token: str) -> None:
    """Write GitHub token to credentials file via sandbox write API.

    Uses the sandbox write API rather than shell commands to prevent
    exposure in process listings or command history.
    """
    sandbox_backend.write_file(
        _CRED_FILE_PATH,
        f"https://x-access-token:{token}@github.com\n"
    )

def cleanup_git_credentials(sandbox_backend) -> None:
    """Remove the temporary credentials file."""
    sandbox_backend.execute(f"rm -f {_CRED_FILE_PATH}")
```

这里的关键设计决策是使用 `sandbox_backend.write_file` 而非 Shell 的 `echo` 命令来写入凭证。如果使用 `echo token > file`，token 会出现在进程列表（`ps`）和 Shell 历史记录中。通过 API 直接写入文件，凭证不会暴露在任何命令行输出中。

## 7.7 哪些文件操作被暴露，哪些被隐藏

Open-SWE 的系统提示（system prompt）中明确规定了代理在文件操作方面的行为规范：

- **禁止创建备份文件**：代理不应创建 `.bak` 或 `.orig` 后缀的备份文件，因为 Git 版本控制已经提供了完整的历史记录。
- **最小化注释**：不应添加冗余的行内注释，保持代码简洁。
- **遵循现有风格**：修改文件时必须遵循该文件已有的编码风格。

```python
# agent/prompt.py（系统提示中的相关规范摘录）
# 核心规范：
# - 不创建备份文件
# - 注释保持简洁
# - 维持现有代码风格
# - 仅运行与改动相关的测试，而非全部测试套件
```

这些限制反映了一个深层设计哲学：代理应该像一个经验丰富的人类开发者那样操作文件系统。一个好的开发者不会在 Git 仓库中创建 `.bak` 文件，不会添加 `// 这里修改了 bug` 这样的无用注释，也不会因为改了一行代码就跑完整个测试套件。通过在提示工程层面约束行为，Open-SWE 避免了代理产生"噪音"操作，保持代码库的整洁。

## 7.8 文件操作的错误处理

当文件操作失败时（路径不存在、权限不足、磁盘空间不够），`ToolErrorMiddleware` 会将异常转化为结构化的错误消息，而非让整个代理崩溃：

```python
# agent/middleware/tool_error_handler.py
class ToolErrorMiddleware(AgentMiddleware):
    """Catches tool execution errors and converts them into
    ToolMessage with status='error' so the LLM can self-correct."""

    async def awrap_tool_call(self, request, handler):
        try:
            return await handler(request)
        except Exception as e:
            logger.exception("Error during tool call handling; request=%r", request)
            data = _to_error_payload(e, request)
            return ToolMessage(
                content=json.dumps(data),
                tool_call_id=_get_tool_call_id(request),
                status="error",
            )
```

这意味着即使 `read_file` 因为文件不存在而抛出异常，代理也会收到一条格式化的错误消息，可以据此决定下一步操作——也许是先用 `ls` 确认正确的文件名，或者用 `glob` 搜索可能的文件位置。

## 7.9 沙箱提供商与文件系统隔离

Open-SWE 支持五种沙箱后端：LangSmith、Modal、Daytona、Runloop 和 Local：

```python
# agent/utils/sandbox.py（核心逻辑）
SANDBOX_FACTORIES = {
    "langsmith": create_langsmith_sandbox,
    "daytona": create_daytona_sandbox,
    "modal": create_modal_sandbox,
    "runloop": create_runloop_sandbox,
    "local": create_local_sandbox,
}

def create_sandbox(sandbox_id: str | None = None):
    sandbox_type = os.environ.get("SANDBOX_TYPE", "langsmith")
    factory = SANDBOX_FACTORIES.get(sandbox_type)
    if not factory:
        raise ValueError(
            f"Unknown sandbox type: {sandbox_type}. "
            f"Supported: {list(SANDBOX_FACTORIES.keys())}"
        )
    return factory(sandbox_id=sandbox_id)
```

每种后端都实现了 `SandboxBackendProtocol`，提供统一的 `execute`、`read_file`、`write_file` 接口。文件操作完全隔离在沙箱内——代理无法访问宿主机的文件系统，也无法跨沙箱访问其他代理的工作空间。

沙箱隔离不仅是安全需求，也是并行执行的基础。Open-SWE 支持多个任务并行运行而无需排队等待，每个任务在独立的沙箱中操作独立的文件系统，彼此互不干扰。如果没有沙箱隔离，两个并行的代理可能同时修改同一个文件，导致数据竞争和不可预测的结果。

## 7.10 文件操作与 Git 工作流的集成

文件系统操作不是孤立存在的，它与 Git 工作流深度集成。Agent 修改文件后，必须通过 Git 提交并推送才能产生可合并的 Pull Request：

```
文件修改操作流程（完整链路）

edit_file("src/auth.py", old, new)
    |
    v  文件写入沙箱
+-------------------+
| 沙箱文件系统       |
| src/auth.py 已更新 |
+-------------------+
    |
    v  中间件检查（after_agent）
+-------------------+
| git status        |  <-- git_has_uncommitted_changes()
| → 发现未提交变更  |  <-- 文件: agent/utils/github.py L38-41
+-------------------+
    |
    v  commit_and_open_pr 工具调用
+-------------------+
| git add -A        |
| git commit -m ... |
| git push origin   |
| → 创建 GitHub PR  |
+-------------------+
    |
    v  通知用户
+-------------------+
| github_comment()  |
| / linear_comment()|
| / slack_thread_reply() |
+-------------------+
```

安全网机制（`open_pr_if_needed` 中间件）确保即使 Agent 忘记调用 `commit_and_open_pr`，所有文件变更也不会丢失：

```python
# 文件: agent/middleware/open_pr.py（概念化）
# @after_agent 装饰，在整个 Agent 运行结束后触发
async def open_pr_if_needed(state, config):
    sandbox = get_sandbox(config)
    repo_dir = get_repo_dir(config)
    
    # 检查是否有未提交的文件变更
    has_changes = await asyncio.to_thread(
        git_has_uncommitted_changes, sandbox, repo_dir
    )
    has_unpushed = await asyncio.to_thread(
        git_has_unpushed_commits, sandbox, repo_dir
    )
    
    if has_changes or has_unpushed:
        # 自动提交并创建 PR
        ...
```

**设计取舍：为什么不在每次 `write_file` 后立即 git commit？**

立即提交的优势是变更粒度细，每个文件修改都有独立提交记录。但劣势明显：Agent 通常需要同时修改多个相关文件（比如实现和对应的测试），中间状态的提交可能是语法错误或逻辑不完整的代码，会污染 Git 历史。延迟提交（所有修改完成后一次性 commit）产生的是语义完整的提交，PR 审查者看到的是一个连贯的变更集。这与人类开发者的工作模式完全一致。

## 本章小结

本章深入分析了 Open-SWE 文件系统操作工具的完整体系。我们看到 Open-SWE 通过复用 Deep Agents 框架的内置工具（`read_file`、`write_file`、`edit_file`、`ls`、`glob`）获得了稳健的文件操作基础，同时通过沙箱后端协议实现了提供商无关的文件系统访问。路径解析采用带缓存的多重回退策略（`agent/utils/sandbox_paths.py`），通过 `test -d && test -w` 验证每个候选路径，适应不同沙箱环境。凭证文件通过 `sandbox_backend.write_file()` API 而非 Shell 命令写入以避免 token 泄露（`agent/utils/github.py` 中的 `_CRED_FILE_PATH` 处理）。错误处理中间件（`ToolErrorMiddleware`）确保文件操作失败不会中断代理运行。文件修改通过 Git 工作流提交，`open_pr_if_needed` 安全网中间件防止变更丢失。这些设计决策共同构成了一个安全、可靠、可扩展的文件系统操作层——它是整个自动化编程流程的基石。
