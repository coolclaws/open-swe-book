# 第8章 终端执行工具（Shell/Bash）

> "给我一个 Shell，我可以撬动整个世界。"
> —— 改编自阿基米德

## 引言

如果说文件系统操作是编程代理的"双手"，那么 Shell 执行能力就是它的"万能工具箱"。通过 Shell，代理可以运行编译器、执行测试、安装依赖、调用 linter、操作 Git——几乎可以完成人类开发者在终端中能做的一切事情。在 Open-SWE 的架构中，Shell 执行工具（`execute`）是 Deep Agents 框架提供的核心内置工具之一，所有命令都在隔离的云端 Linux 沙箱中运行。本章将深入分析 Shell 工具的实现机制、超时处理、输出捕获、工作目录管理以及安全考量。

## 8.1 execute 工具的角色定位

在 Open-SWE 的工具体系中，`execute` 是最"通用"的工具。其他工具（`read_file`、`grep`、`commit_and_open_pr`）各有专长，而 `execute` 可以执行任意 Shell 命令。系统提示中明确描述了它的定位：

```python
# agent/prompt.py（系统提示摘录）
# execute: Run shell commands in the sandbox.
# Default timeout is 5 minutes per command.
# Use timeout parameter to extend for long-running operations.
```

这种"万能"特性既是其优势也是其风险所在。代理可以通过 `execute` 完成框架未直接提供工具的任何操作，但同时也可能执行有害的命令。这就是为什么沙箱隔离在 Shell 工具的语境下尤为关键。

## 8.2 沙箱内的命令执行机制

`execute` 工具的底层实现依赖于沙箱后端协议（`SandboxBackendProtocol`）。无论使用哪种沙箱提供商，都通过统一的 `execute` 方法运行命令：

```python
# deepagents/backends/protocol.py（概念性示意）
class SandboxBackendProtocol(Protocol):
    """Protocol for sandbox backends."""

    def execute(self, command: str, timeout: int = 300) -> ExecutionResult:
        """Execute a shell command in the sandbox.

        Args:
            command: The shell command to execute.
            timeout: Maximum execution time in seconds (default: 300).

        Returns:
            ExecutionResult with exit_code, output (stdout+stderr).
        """
        ...

    @property
    def id(self) -> str:
        """Unique identifier for this sandbox instance."""
        ...
```

在 Open-SWE 的 `server.py` 中，我们可以看到沙箱后端如何被创建和使用：

```python
# agent/server.py
from .utils.sandbox import create_sandbox

# 在创建代理时，沙箱后端被传入
sandbox_backend = await asyncio.to_thread(create_sandbox)

# 后续的命令执行都通过这个后端对象
result = sandbox_backend.execute("python -m pytest tests/")
print(result.exit_code)  # 0 表示成功
print(result.output)     # stdout 和 stderr 的合并输出
```

将命令执行抽象为协议方法而非直接调用 `subprocess` 或 `asyncio.create_subprocess_exec`，有几个关键原因：

1. **提供商无关性**：Modal sandbox 通过 gRPC 发送命令到远程容器，LangSmith sandbox 通过其专有 API 执行，Local sandbox 则直接使用本地进程。统一的协议让上层代码无需关心这些差异。
2. **安全边界清晰**：命令始终在沙箱内执行，不可能意外影响宿主机。
3. **可测试性**：可以轻松创建 mock 后端用于单元测试。

### 核心流程

Shell 命令从 LLM 决策到结果返回的完整执行路径，以及沙箱安全沙盒的各层防护机制：

```
LLM 决策层
+-----------------------------------------------+
| LLM 生成 execute 工具调用                      |
| {"name": "execute", "args": {"command": "..."}}|
+-----------------------------------------------+
          |
          v  ToolErrorMiddleware.awrap_tool_call()
+-----------------------------------------------+
| 中间件拦截层 (agent/middleware/tool_error_handler.py) |
| try: handler(request)                          |
| except Exception as e:                         |
|   → ToolMessage(status="error", content=...)  |
+-----------------------------------------------+
          |
          v  SandboxBackendProtocol.execute()
+-----------------------------------------------+
| 沙箱后端协议层 (deepagents/backends/protocol.py) |
| 统一接口：execute(command, timeout=300)         |
| 实现：LangSmith / Modal / Daytona / Local       |
+-----------------------------------------------+
          |
          v  通过 gRPC/API 转发
+-----------------------------------------------+
| 远程容器执行层 (隔离的 Linux 容器)               |
| +-----------------------+                      |
| | Shell Process         |                      |
| | PID=1234              |                      |
| | 超时监控: 300s         |                      |
| | stdout + stderr → 合并 |                     |
| +-----------------------+                      |
| 宿主机隔离 / 网络隔离 / 文件系统隔离             |
+-----------------------------------------------+
          |
          v  ExecutionResult(exit_code, output)
+-----------------------------------------------+
| 结果返回层                                      |
| → ToolMessage(content=output)                  |
| → LLM 解读 exit_code + output                  |
| → 决定下一步（重试/继续/报错）                   |
+-----------------------------------------------+
```

**设计取舍：** Open-SWE 选择提供一个通用的 `execute` 工具而非为每种操作创建专用工具（如 `run_pytest`、`pip_install`、`make_build`），这是一个深思熟虑的决策。专用工具的优势在于参数验证更严格、LLM 调用成功率更高、可以针对特定场景优化输出格式。但劣势同样明显：工具数量膨胀会增加 LLM 的选择负担，且无法覆盖编程任务中的长尾需求。Open-SWE 采用了"精选专用工具 + 通用 execute 后备"的策略——约 15 个专用工具覆盖高频场景（文件读写、代码搜索、Git 操作），`execute` 作为逃生舱口覆盖一切其他可能。系统提示通过工具描述引导 LLM 优先使用专用工具，仅在必要时回退到 `execute`。

## 8.3 异步执行与事件循环集成

Open-SWE 是一个异步应用，基于 Python 的 `asyncio` 事件循环运行。但沙箱后端的 `execute` 方法通常是同步的（因为底层 SDK 是同步的）。为了避免阻塞事件循环，Open-SWE 大量使用 `asyncio.to_thread` 将同步调用转移到线程池：

```python
# 文件: agent/server.py L110-118
result = await asyncio.to_thread(
    sandbox_backend.execute,
    f"cd {safe_repo_dir} && git {cred_helper_arg} clone {safe_clean_url} .",
)
```

在 `open_pr.py` 中间件中也可以看到同样的模式：

```python
# 文件: agent/middleware/open_pr.py（概念化）
has_uncommitted_changes = await asyncio.to_thread(
    git_has_uncommitted_changes, sandbox_backend, repo_dir
)
has_unpushed_commits = await asyncio.to_thread(
    git_has_unpushed_commits, sandbox_backend, repo_dir
)
```

真实的 git 工具函数实现如下：

```python
# 文件: agent/utils/github.py L15-20
def _run_git(
    sandbox_backend: SandboxBackendProtocol, repo_dir: str, command: str
) -> ExecuteResponse:
    """Run a git command in the sandbox repo directory."""
    return sandbox_backend.execute(f"cd {repo_dir} && {command}")

def is_valid_git_repo(sandbox_backend: SandboxBackendProtocol, repo_dir: str) -> bool:
    git_dir = f"{repo_dir}/.git"
    safe_git_dir = shlex.quote(git_dir)
    result = sandbox_backend.execute(f"test -d {safe_git_dir} && echo exists")
    return result.exit_code == 0 and "exists" in result.output

def git_has_uncommitted_changes(sandbox_backend: SandboxBackendProtocol, repo_dir: str) -> bool:
    result = _run_git(sandbox_backend, repo_dir, "git status --porcelain")
    return result.exit_code == 0 and bool(result.output.strip())
```

这种模式是 Python 异步编程中的标准实践。`asyncio.to_thread` 将阻塞操作移到后台线程，事件循环可以继续处理其他任务（如处理消息队列、响应 Slack 消息等）。如果直接在事件循环中执行耗时的 Shell 命令，整个代理的所有并发操作都会被阻塞，严重影响响应性。

**设计取舍：为什么不把沙箱 SDK 全部改为 async？**

将同步 SDK 封装为 async 有两种方式：`asyncio.to_thread`（将同步调用放到线程池）或原生 async SDK（SDK 层面实现 `await`）。Open-SWE 选择了 `asyncio.to_thread` 而非要求各沙箱提供商提供 async SDK，原因是：不同沙箱提供商（LangSmith / Modal / Daytona / Runloop）的 SDK 成熟度参差不齐，部分提供商只有同步 SDK。通过 `asyncio.to_thread` 在应用层统一处理，避免了对各 SDK 的深度改造需求。代价是线程池开销——每次 Shell 调用都会消耗一个线程，但对于 I/O 密集型的 Shell 执行，这个开销几乎可以忽略。

## 8.4 超时处理机制

Shell 命令的超时处理是代理可靠性的关键保障。一个无限期挂起的命令会导致整个代理会话卡死。Open-SWE 系统提示中明确指出默认超时为 5 分钟，并允许代理通过参数延长超时时间：

```python
# agent/prompt.py（系统提示中的规范）
# The agent operates in a remote Linux sandbox with a
# 5-minute default timeout for command execution.
# Critically, the agent must call a tool in every turn
# to prevent session termination.
```

超时机制在沙箱层实现，确保即使命令本身无法被 kill（如死循环进程），沙箱层也会在超时后中断连接并返回错误：

```python
# deepagents/backends/sandbox_impl.py（概念性示意）
def execute(self, command: str, timeout: int = 300) -> ExecutionResult:
    """Execute command with timeout enforcement.

    If the command exceeds the timeout, the process is terminated
    and an ExecutionResult with a non-zero exit code is returned.
    """
    try:
        result = self._client.run_command(
            command,
            timeout=timeout,
        )
        return ExecutionResult(
            exit_code=result.exit_code,
            output=result.stdout + result.stderr,
        )
    except TimeoutError:
        return ExecutionResult(
            exit_code=-1,
            output=f"Command timed out after {timeout} seconds",
        )
```

5 分钟的默认超时是一个经过权衡的数值。大多数开发命令（编译、测试、lint）在几秒到几分钟内完成。但某些操作（如大规模代码库的完整测试套件、依赖安装）可能需要更长时间。通过允许代理动态调整超时，系统在安全性和灵活性之间取得了平衡。同时，"每个回合必须调用工具"的要求防止了代理陷入无限思考循环而无法被外部超时机制中断。

## 8.5 输出捕获：stdout 与 stderr

Shell 命令的输出是代理获取执行结果的唯一渠道。`execute` 工具捕获 stdout 和 stderr 并合并返回，这样代理可以同时看到正常输出和错误信息：

```python
# agent/utils/github.py（实际使用示例）
def _run_git(sandbox_backend, repo_dir: str, git_command: str) -> str:
    """Execute a git command in the specified repo directory.

    Returns the command output, raises RuntimeError on failure.
    """
    full_command = f"cd {shlex.quote(repo_dir)} && git {git_command}"
    result = sandbox_backend.execute(full_command)

    if result.exit_code != 0:
        raise RuntimeError(
            f"Git command failed (exit code {result.exit_code}): "
            f"{result.output[:200] if result.output else ''}"
        )
    return result.output
```

注意这里的错误处理模式：检查 `exit_code` 判断命令是否成功，失败时将输出的前 200 个字符包含在错误消息中。这种截断是为了避免巨大的错误输出（如编译失败产生的数千行日志）消耗过多的 LLM token 预算。

## 8.6 工作目录管理

Shell 命令的执行结果高度依赖于当前工作目录。Open-SWE 通过两种方式管理工作目录：

**方式一：在命令中显式指定**

```python
# agent/server.py（克隆仓库的命令）
safe_repo_dir = shlex.quote(repo_dir)
safe_clean_url = shlex.quote(clean_url)

result = await loop.run_in_executor(
    None,
    sandbox_backend.execute,
    f"git {cred_helper_arg} clone {safe_clean_url} {safe_repo_dir}",
)
```

**方式二：使用 cd 前缀组合命令**

```python
# agent/utils/github.py
full_command = f"cd {shlex.quote(repo_dir)} && git {git_command}"
result = sandbox_backend.execute(full_command)
```

使用 `cd ... && ...` 模式而非在沙箱中设置持久的工作目录，是因为沙箱的 `execute` 通常是无状态的——每次调用启动一个新的 Shell 进程，不会继承上一次的工作目录。

无状态的命令执行模型更加可靠。如果命令之间共享 Shell 状态，一个失败的 `cd` 命令可能影响后续所有操作，导致难以调试的级联错误。通过在每条命令中显式指定完整路径，每次执行都是独立和可预测的。同时，`shlex.quote()` 的使用确保了路径中的特殊字符不会被 Shell 错误解释，这是一个重要的安全措施。

## 8.7 安全考量：Shell 注入防护

在 Open-SWE 中，Shell 命令的安全性通过多层机制保障：

**第一层：沙箱隔离**

所有命令在隔离的云端 Linux 容器中执行，即使命令本身具有破坏性（如 `rm -rf /`），也只会影响沙箱内的环境，不会危及宿主机或其他代理的工作空间。

**第二层：输入转义**

所有包含用户输入或动态内容的命令参数都使用 `shlex.quote()` 进行转义：

```python
# agent/server.py
safe_repo_dir = shlex.quote(repo_dir)
safe_clean_url = shlex.quote(clean_url)

# 这确保了即使 repo_dir 包含空格或特殊字符
# 也不会导致命令注入
```

**第三层：凭证保护**

如第 7 章所述，Git token 通过 `write_file` API 写入凭证文件，而非通过 Shell 的 `echo` 命令，避免了 token 出现在进程列表中：

```python
# agent/utils/github.py
# 正确做法：通过 API 写入
sandbox_backend.write_file(
    _CRED_FILE_PATH,
    f"https://x-access-token:{token}@github.com\n"
)

# 错误做法（Open-SWE 不这样做）：
# sandbox_backend.execute(f"echo 'https://x-access-token:{token}@...' > /tmp/.git-credentials")
# 这会让 token 出现在 `ps aux` 输出中
```

**第四层：URL 安全验证**

`http_request` 工具在执行网络请求前会验证目标 URL 是否安全：

```python
# agent/tools/http_request.py（安全检查逻辑）
def _is_url_safe(url: str) -> bool:
    """Check if a URL is safe to request.

    Rejects URLs targeting private, loopback, link-local,
    or reserved IP addresses to prevent SSRF attacks.
    """
    hostname = urlparse(url).hostname
    ip = socket.getaddrinfo(hostname, None)[0][4][0]
    ip_obj = ipaddress.ip_address(ip)
    return not (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_reserved
    )
```

## 8.8 为什么 Shell 访问对编程代理至关重要

有人可能会问：为什么不将所有需要的操作都封装为专用工具，而非暴露通用的 Shell 访问？答案在于编程任务的长尾分布。

专用工具可以覆盖常见操作——文件读写、代码搜索、Git 操作。但软件工程中存在无数的"长尾"需求：

- 安装特定版本的依赖：`pip install 'package==1.2.3'`
- 运行项目特有的构建脚本：`make build`
- 检查环境信息：`python --version`、`node --version`
- 调用项目特有的 CLI 工具：`./manage.py migrate`
- 调试网络问题：`curl -v https://api.example.com`

为每一种可能的操作创建专用工具是不可行的。`execute` 工具提供了"逃生舱口"（escape hatch），让代理在遇到专用工具无法覆盖的场景时仍然有能力完成任务。

Open-SWE 的设计哲学是"策展优于积累"（curation over accumulation）——大约 15 个精选的工具覆盖核心需求，而 `execute` 作为通用后备覆盖长尾场景。这种设计的精髓在于工具描述的质量——通过详细的 docstring 和系统提示引导 LLM 在有专用工具时优先使用专用工具（如用 `read_file` 而非 `cat` 命令读取文件），只在必要时才回退到 `execute`。

## 8.9 命令执行的生命周期

一个完整的 Shell 命令执行经历以下生命周期：

1. **LLM 决策**：LLM 根据当前上下文决定调用 `execute` 工具，生成命令字符串。
2. **中间件拦截**：`ToolErrorMiddleware` 包装工具调用，准备捕获异常。
3. **沙箱转发**：命令通过沙箱后端发送到远程容器。
4. **进程创建**：沙箱内创建新的 Shell 进程执行命令。
5. **超时监控**：沙箱层监控执行时间，超时则终止进程。
6. **输出收集**：stdout 和 stderr 被捕获并合并。
7. **结果返回**：`ExecutionResult`（包含 exit_code 和 output）返回给 LLM。
8. **错误处理**：如果过程中出现异常，`ToolErrorMiddleware` 将其转化为结构化错误消息。
9. **LLM 解读**：LLM 根据返回结果决定下一步行动。

```python
# agent/middleware/tool_error_handler.py
def _to_error_payload(e: Exception, request=None) -> dict[str, str]:
    """Convert an exception to a structured error payload."""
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

这个流程确保了命令执行的每一步都有错误处理覆盖，代理不会因为单个命令失败而崩溃，而是可以看到错误信息并自主调整策略。

## 8.10 多沙箱提供商的命令行为差异

Open-SWE 支持五种沙箱提供商，但它们对 Shell 命令的执行行为存在细微差异：

```python
# 文件: agent/utils/sandbox.py L1-22
SANDBOX_FACTORIES = {
    "langsmith": create_langsmith_sandbox,
    "daytona": create_daytona_sandbox,
    "modal": create_modal_sandbox,
    "runloop": create_runloop_sandbox,
    "local": create_local_sandbox,
}

def create_sandbox(sandbox_id: str | None = None):
    sandbox_type = os.getenv("SANDBOX_TYPE", "langsmith")
    factory = SANDBOX_FACTORIES.get(sandbox_type)
    if not factory:
        supported = ", ".join(sorted(SANDBOX_FACTORIES))
        raise ValueError(f"Invalid sandbox type: {sandbox_type}. Supported types: {supported}")
    return factory(sandbox_id)
```

各提供商在 Shell 执行上的行为对比：

```
+-------------+--------+--------+-----------+------------+
| 提供商       | 无状态  | 超时   | 工作目录   | 默认 Shell  |
+-------------+--------+--------+-----------+------------+
| LangSmith   |  是    | 300s   | /          | /bin/bash  |
| Modal       |  是    | 300s   | /root      | /bin/bash  |
| Daytona     |  否*   | 300s   | /home/user | /bin/bash  |
| Runloop     |  是    | 300s   | /          | /bin/sh    |
| Local       |  否    | 300s   | $HOME      | $SHELL     |
+-------------+--------+--------+-----------+------------+
* Daytona 支持有状态 Session，但 Open-SWE 默认用无状态模式
```

这就是为什么 Open-SWE 的所有 Shell 命令都通过 `cd /path && command` 显式指定工作目录：在无状态执行模型下，每次调用都是一个新的 Shell 进程，没有持久的 cwd 状态。`aresolve_sandbox_work_dir()` 的多级回退机制（`get_work_dir` → `pwd` → `$HOME`）正是为了适配这些差异。

**设计取舍：为什么选择无状态执行而非有状态 Session？**

有状态 Session（如 Daytona 的 Session API）允许在同一个 Shell 进程中保持环境变量、工作目录等状态，减少了重复的 `cd` 命令。但无状态执行有三个不可替代的优势：可重现性（每条命令的执行结果不依赖前面的状态）、并发安全（多个工具调用可以并行执行而不相互干扰）、调试友好（失败的命令可以独立复现）。对于 Agent 的使用场景，这些优势远比减少几个 `cd` 命令更重要。

## 本章小结

本章全面分析了 Open-SWE 的 Shell 执行工具。`execute` 作为 Deep Agents 框架的内置工具，通过沙箱后端协议（`SandboxBackendProtocol`）在隔离的云端容器中执行任意 Shell 命令。执行路径经过五层：LLM 决策层 → 中间件层（ToolErrorMiddleware）→ 沙箱协议层 → 远程容器层 → 结果返回层，每层都有错误处理覆盖。异步执行通过 `asyncio.to_thread` 实现，避免阻塞事件循环；超时机制以 5 分钟为默认值保障可靠性；输出捕获合并 stdout 和 stderr 为 LLM 提供完整的执行反馈。安全方面，沙箱隔离提供了根本性的保护，`shlex.quote()`（见 `agent/utils/github.py`）防止命令注入，凭证通过 API 而非 Shell 写入避免泄露。五种沙箱提供商的统一接口通过 `SANDBOX_FACTORIES` 注册机制实现，`create_sandbox()` 根据 `SANDBOX_TYPE` 环境变量动态选择。Shell 访问之所以不可或缺，是因为编程任务的长尾特性——专用工具覆盖核心场景，`execute` 作为通用后备覆盖一切其他可能。
