# 第10章 Git 操作集成

> "Git 不仅是版本控制工具，它是软件开发中最重要的协作协议。一个不懂 Git 的编程代理，就像一个不会说话的团队成员。"
> —— 改编自 Linus Torvalds

## 引言

在 Open-SWE 的工作流中，Git 不是可选项，而是核心流程的一部分。每一次任务的最终产出都是一个 Git commit 和一个 GitHub Pull Request。从仓库克隆、分支管理、变更暂存、提交创建到推送与 PR 创建，Open-SWE 将完整的 Git 工作流集成到了代理的能力体系中。本章将深入分析 Git 操作的封装方式、分支策略、diff 处理、安全措施以及 `commit_and_open_pr` 这个关键工具的设计细节。

## 10.1 Git 工具的架构层次

Open-SWE 的 Git 集成分为三个架构层次：

1. **底层 Git 命令封装**：`agent/utils/github.py` 中的辅助函数，直接在沙箱中执行 `git` 命令。
2. **高层工具**：`agent/tools/commit_and_open_pr.py` 将完整的 Git 工作流封装为 LLM 可调用的单一工具。
3. **安全网中间件**：`agent/middleware/open_pr.py` 在代理运行结束后自动检查并提交未完成的变更。

```python
# agent/utils/github.py（底层 Git 命令封装）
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

这个 `_run_git` 函数是所有 Git 操作的基础。它接受沙箱后端、仓库目录和 Git 子命令，在沙箱中执行并处理错误。`shlex.quote()` 的使用确保了路径中的特殊字符不会导致 Shell 注入。

### 核心流程

Open-SWE 的 Git 工作流覆盖了从仓库获取到 PR 创建的完整生命周期：

```
+-------+      +--------+      +------+      +-------+      +--------+      +------+      +------+
| Clone | ---> | Branch | ---> | Edit | ---> | Stage | ---> | Commit | ---> | Push | ---> |  PR  |
| 克隆  |      | 创建   |      | 修改 |      | 暂存  |      | 提交   |      | 推送 |      | 创建 |
| 仓库  |      | 分支   |      | 代码 |      | 变更  |      | 记录   |      | 远程 |      | 审查 |
+-------+      +--------+      +------+      +-------+      +--------+      +------+      +------+
    |                                                                                         |
    +--- _clone_or_pull_repo_in_sandbox() -------- commit_and_open_pr() (原子化封装) ---------+
```

其中 Edit 阶段由 LLM 驱动，其余步骤由确定性代码保障。`commit_and_open_pr` 将 Stage 到 PR 的四个步骤封装为单一原子操作，避免中间状态。

### 模块关系

Git 集成的三层架构各司其职，上层依赖下层：

```
+---------------------------------------------------+
|          安全网中间件 (open_pr_if_needed)           |
|  Agent 结束后自动检查并补救未提交的变更              |
+---------------------------------------------------+
                        |
                        v
+---------------------------------------------------+
|          高层工具 (commit_and_open_pr)              |
|  将完整 Git 工作流封装为 LLM 可调用的单一工具        |
+---------------------------------------------------+
                        |
                        v
+---------------------------------------------------+
|          底层封装 (github.py 辅助函数)              |
|  _run_git / git_checkout_branch / git_add_all      |
|  git_commit / git_push / setup_git_credentials     |
+---------------------------------------------------+
```

底层封装提供参数验证与错误标准化，高层工具实现原子化操作，安全网中间件确保最终一致性——三层协作实现了"确定性兜底，LLM 主导"的设计哲学。

将 Git 命令封装为 Python 函数而非让 LLM 直接通过 `execute` 工具运行 `git` 命令，有几个关键优势：

1. **参数验证**：函数可以在调用 `git` 之前验证参数的有效性。
2. **错误标准化**：统一的错误格式让调用方更容易处理失败情况。
3. **安全控制**：可以限制允许执行的 Git 操作，防止危险命令（如 `git push --force`）。
4. **可复用性**：同一个函数可以被工具层和中间件层共同使用。

## 10.2 仓库克隆与拉取

代理启动时的第一个 Git 操作是克隆目标仓库。`server.py` 中的 `_clone_or_pull_repo_in_sandbox` 函数实现了这个逻辑：

```python
# agent/server.py
async def _clone_or_pull_repo_in_sandbox(
    sandbox_backend,
    owner: str,
    repo: str,
    github_token: str | None = None,
) -> str:
    """Clone a GitHub repo into the sandbox, or pull if it already exists."""
    token = github_token
    if not token:
        raise ValueError("No GitHub token provided")

    work_dir = await aresolve_sandbox_work_dir(sandbox_backend)
    repo_dir = await aresolve_repo_dir(sandbox_backend, repo)
    clean_url = f"https://github.com/{owner}/{repo}.git"
    cred_helper_arg = f"-c credential.helper='store --file={_CRED_FILE_PATH}'"
    safe_repo_dir = shlex.quote(repo_dir)
    safe_clean_url = shlex.quote(clean_url)

    is_git_repo = await loop.run_in_executor(
        None, is_valid_git_repo, sandbox_backend, repo_dir
    )

    if not is_git_repo:
        # 克隆新仓库
        await loop.run_in_executor(None, setup_git_credentials, sandbox_backend, token)
        try:
            result = await loop.run_in_executor(
                None,
                sandbox_backend.execute,
                f"git {cred_helper_arg} clone {safe_clean_url} {safe_repo_dir}",
            )
        finally:
            await loop.run_in_executor(None, cleanup_git_credentials, sandbox_backend)
    else:
        # 仓库已存在，检查是否有未提交的变更
        has_changes = await loop.run_in_executor(
            None, git_has_uncommitted_changes, sandbox_backend, repo_dir
        )
        if has_changes:
            # 有未提交变更时跳过拉取，避免冲突
            return repo_dir

        # 拉取最新代码
        await loop.run_in_executor(None, setup_git_credentials, sandbox_backend, token)
        try:
            pull_result = await loop.run_in_executor(
                None,
                sandbox_backend.execute,
                f"cd {repo_dir} && git {cred_helper_arg} pull origin "
                f"$(git rev-parse --abbrev-ref HEAD)",
            )
        finally:
            await loop.run_in_executor(None, cleanup_git_credentials, sandbox_backend)

    return repo_dir
```

这段代码揭示了几个重要的设计决策：

1. **凭证生命周期管理**：`setup_git_credentials` 和 `cleanup_git_credentials` 在 `try/finally` 块中配对使用，确保无论操作成功与否，临时凭证文件都会被清理。
2. **变更检测**：如果仓库中有未提交的变更，跳过 `git pull` 以避免合并冲突。这保护了代理之前的工作成果。
3. **沙箱持久性**：沙箱按 thread 持久化，同一个对话的后续消息复用同一个沙箱，仓库不需要重新克隆。

## 10.3 分支管理策略

Open-SWE 使用固定的分支命名模式：`open-swe/{thread_id}`。每个代理会话对应一个唯一的分支：

```python
# agent/middleware/open_pr.py
target_branch = f"open-swe/{thread_id}"

if current_branch != target_branch:
    await asyncio.to_thread(
        git_checkout_branch, sandbox_backend, repo_dir, target_branch
    )
```

底层的分支切换函数支持创建新分支或切换到已有分支：

```python
# agent/utils/github.py（概念性示意）
def git_checkout_branch(sandbox_backend, repo_dir: str, branch: str) -> None:
    """Switch to a branch, creating it if it doesn't exist."""
    # 先尝试切换到已有分支
    result = sandbox_backend.execute(
        f"cd {shlex.quote(repo_dir)} && git checkout {shlex.quote(branch)}"
    )
    if result.exit_code != 0:
        # 如果分支不存在，创建新分支
        result = sandbox_backend.execute(
            f"cd {shlex.quote(repo_dir)} && git checkout -b {shlex.quote(branch)}"
        )
        if result.exit_code != 0:
            raise RuntimeError(f"Failed to checkout branch {branch}")
```

`open-swe/{thread_id}` 命名模式有几个优势：

1. **唯一性**：`thread_id` 是全局唯一的，确保不同任务的分支不会冲突。
2. **可追溯性**：从分支名可以直接定位到创建它的代理会话。
3. **命名空间隔离**：`open-swe/` 前缀将代理创建的分支与人类开发者的分支区分开来。
4. **清理友好**：可以方便地通过 `open-swe/*` 模式批量清理过期分支。

## 10.4 commit_and_open_pr：核心工作流工具

`commit_and_open_pr` 是 Open-SWE 中最重要的自定义工具。它将暂存、提交、推送和创建 PR 的完整流程封装为一次工具调用：

```python
# agent/tools/commit_and_open_pr.py（核心参数设计）
def commit_and_open_pr(
    title: str,
    body: str,
    commit_message: str | None = None,
) -> dict:
    """Commit changes and open a GitHub draft PR.

    Args:
        title: PR title following format:
               '<type>: <description> [closes PROJECT-NUMBER]'
               Must be under 70 characters, entirely lowercase.
               Allowed types: fix, feat, chore, ci
        body: PR body with 'Description' and 'Test Plan' sections.
              Keep under 10 lines. Avoid redundant sections.
        commit_message: Optional commit message (defaults to title).

    Returns:
        Dictionary with:
        - success: Whether the operation succeeded
        - error: Error message if failed
        - pr_url: URL of the created/updated PR
        - pr_existing: Whether an existing PR was updated
    """
```

PR 标题格式的严格要求（类型前缀、小写、70 字符限制）确保了代理创建的 PR 遵循 Conventional Commits 规范，与人类开发者的工作流保持一致。

工具内部的执行流程：

```python
# agent/tools/commit_and_open_pr.py（执行流程概念性示意）
# 1. 验证配置
thread_id = config["configurable"]["thread_id"]
repo_config = config["configurable"]["repo"]

# 2. 获取沙箱后端
sandbox_backend = await get_sandbox_backend(thread_id)

# 3. 检查是否有变更
has_uncommitted = git_has_uncommitted_changes(sandbox_backend, repo_dir)
has_unpushed = git_has_unpushed_commits(sandbox_backend, repo_dir)
if not has_uncommitted and not has_unpushed:
    return {"error": "No changes to commit"}

# 4. 切换到目标分支
git_checkout_branch(sandbox_backend, repo_dir, f"open-swe/{thread_id}")

# 5. 配置 Git 用户信息
git_config_user(sandbox_backend, repo_dir, "open-swe[bot]", "open-swe@users.noreply.github.com")

# 6. 暂存所有变更
git_add_all(sandbox_backend, repo_dir)

# 7. 创建提交
git_commit(sandbox_backend, repo_dir, commit_message or title)

# 8. 推送到远程
git_push(sandbox_backend, repo_dir, target_branch, github_token)

# 9. 创建 GitHub PR
pr_url = await create_github_pr(
    repo_owner=repo_owner,
    repo_name=repo_name,
    github_token=github_token,
    title=title,
    head_branch=target_branch,
    base_branch=base_branch,
    body=body,
)

return {"success": True, "pr_url": pr_url}
```

将整个 Git 工作流封装为单一工具而非让 LLM 依次调用 `git add`、`git commit`、`git push`，有深刻的设计原因：

1. **原子性**：整个流程要么成功要么失败，不会出现"提交了但没推送"的中间状态。
2. **减少错误**：LLM 不需要记住复杂的 Git 命令序列，降低了遗漏步骤的风险。
3. **安全控制**：凭证管理、分支命名等安全关键操作由代码控制，而非依赖 LLM 的判断。
4. **效率**：一次工具调用完成所有操作，减少了 LLM 推理的回合数和延迟。

## 10.5 理解 diff：代理如何感知变更

`git diff` 是代理理解自己做了什么变更的关键手段。在提交前，代理通常会查看 diff 来验证变更的正确性：

```python
# 代理在提交前的验证流程
# 1. 查看未暂存的变更
execute("cd /repo && git diff")

# 2. 查看已暂存的变更
execute("cd /repo && git diff --cached")

# 3. 与远程分支的差异
execute("cd /repo && git diff origin/main")
```

在 `github.py` 工具模块中，变更检测函数的实现展示了 diff 在自动化流程中的应用：

```python
# agent/utils/github.py
def git_has_uncommitted_changes(sandbox_backend, repo_dir: str) -> bool:
    """Detect if there are uncommitted changes in the working directory."""
    result = sandbox_backend.execute(
        f"cd {shlex.quote(repo_dir)} && git status --porcelain"
    )
    return bool(result.output.strip())

def git_has_unpushed_commits(sandbox_backend, repo_dir: str) -> bool:
    """Check if there are commits not yet pushed to remote."""
    result = sandbox_backend.execute(
        f"cd {shlex.quote(repo_dir)} && git log @{{u}}..HEAD --oneline 2>/dev/null"
    )
    return result.exit_code == 0 and bool(result.output.strip())
```

`git status --porcelain` 产生机器可读的输出格式，非常适合程序化的变更检测——非空输出意味着有变更，无需解析复杂的人类可读格式。

## 10.6 安全网中间件：open_pr_if_needed

Open-SWE 有一个独特的安全设计：即使代理忘记调用 `commit_and_open_pr` 工具，`open_pr_if_needed` 中间件会在代理运行结束后自动检查并提交变更：

```python
# agent/middleware/open_pr.py
@after_agent
async def open_pr_if_needed(state, runtime):
    """After-agent middleware that creates a GitHub PR if needed.

    Runs once after the agent finishes as a safety net.
    If commit_and_open_pr already succeeded, this is a no-op.
    """
    messages = state.get("messages", [])
    pr_payload = _extract_pr_params_from_messages(messages)

    if not pr_payload:
        logger.info("No commit_and_open_pr tool call found, skipping")
        return None

    if "success" in pr_payload:
        # Tool already handled everything
        return None

    # 代理调用了工具但工具未成功，自动补救
    has_uncommitted = await asyncio.to_thread(
        git_has_uncommitted_changes, sandbox_backend, repo_dir
    )
    has_unpushed = await asyncio.to_thread(
        git_has_unpushed_commits, sandbox_backend, repo_dir
    )

    if not has_uncommitted and not has_unpushed:
        return None

    # 自动执行提交、推送和 PR 创建
    await asyncio.to_thread(git_config_user, sandbox_backend, repo_dir,
                            "open-swe[bot]", "open-swe@users.noreply.github.com")
    await asyncio.to_thread(git_add_all, sandbox_backend, repo_dir)
    await asyncio.to_thread(git_commit, sandbox_backend, repo_dir, commit_message)
    await asyncio.to_thread(git_push, sandbox_backend, repo_dir,
                            target_branch, github_token)
    await create_github_pr(...)
```

"安全网"（safety net）模式反映了自动化代理设计中的一个核心原则：**不依赖 LLM 的完美行为**。LLM 可能因为各种原因忘记调用 `commit_and_open_pr`——上下文窗口溢出、推理中断、递归限制达到等。中间件作为确定性的后处理步骤，确保代理的工作成果不会丢失。

这种"确定性兜底，LLM 主导"的分层设计在整个 Open-SWE 架构中反复出现：LLM 负责创造性的决策（写什么代码、如何修复 bug），确定性代码负责关键的操作保障（确保变更被提交、凭证被清理、错误被捕获）。

## 10.7 Git 操作的安全措施

Open-SWE 在 Git 操作方面实施了多层安全措施：

**凭证隔离**

```python
# agent/utils/github.py
_CRED_FILE_PATH = "/tmp/.git-credentials"

def setup_git_credentials(sandbox_backend, token: str) -> None:
    """Write credentials via API, not shell commands."""
    sandbox_backend.write_file(
        _CRED_FILE_PATH,
        f"https://x-access-token:{token}@github.com\n"
    )

def cleanup_git_credentials(sandbox_backend) -> None:
    """Always clean up credentials after use."""
    sandbox_backend.execute(f"rm -f {_CRED_FILE_PATH}")
```

**Draft PR 策略**

代理创建的 PR 默认为 draft（草稿）状态。这确保了代码不会在没有人类审查的情况下被合并到主分支。

**Git 用户身份**

代理使用固定的 Bot 身份（`open-swe[bot]`）进行提交，便于在 Git 历史中区分人类和代理的提交：

```python
# agent/middleware/open_pr.py
await asyncio.to_thread(
    git_config_user,
    sandbox_backend,
    repo_dir,
    "open-swe[bot]",
    "open-swe@users.noreply.github.com",
)
```

**PR 冲突处理**

当代理尝试创建 PR 但已存在同名 PR 时，代码会通过 `_find_existing_pr` 辅助函数查找并更新已有的 PR，而非报错：

```python
# agent/utils/github.py（概念性示意）
async def create_github_pr(repo_owner, repo_name, github_token, title,
                           head_branch, base_branch, body):
    """Create a draft PR, or find existing one if conflict."""
    try:
        pr = await _create_pr(...)
        return pr["html_url"]
    except ConflictError:
        existing = await _find_existing_pr(
            repo_owner, repo_name, github_token, head_branch
        )
        if existing:
            return existing["html_url"]
        raise
```

## 10.8 自动化 Git 工作流的完整生命周期

将所有 Git 操作串联起来，一个完整的自动化 Git 工作流如下：

1. **沙箱创建** → `create_sandbox()`
2. **仓库克隆** → `_clone_or_pull_repo_in_sandbox()`
3. **代理执行任务** → 读取代码、修改文件
4. **代理调用 commit_and_open_pr** → 分支创建、暂存、提交、推送、PR 创建
5. **安全网检查** → `open_pr_if_needed()` 确保变更不丢失
6. **凭证清理** → `cleanup_git_credentials()` 移除临时凭证

每个步骤都有对应的错误处理和日志记录，确保在任何环节出错时都能追溯到原因。系统提示中还强调了一个关键行为规范："Never claim PR success without explicit confirmation from the tool"——代理必须等待工具返回成功结果后才能向用户声称 PR 已创建，防止虚假成功报告。

## Git 集成的关键设计取舍

**设计取舍：为什么把 Git 工作流封装为单一工具 `commit_and_open_pr` 而非多个独立工具？**

替代方案是提供 `git_add`、`git_commit`、`git_push`、`create_pr` 四个独立工具，让 LLM 自行编排。独立工具的优势是更细粒度的控制（可以分多次提交、可以修改已有提交）。但封装为单一原子工具有三个关键优势：第一，减少 LLM 犯错的机会——单个工具调用比四个连续调用更不容易出现中间状态失败；第二，系统提示中的规范更清晰（"完成后调用 commit_and_open_pr"而非"记得按顺序调用 git_add → git_commit → git_push → create_pr"）；第三，工具内部可以实现更复杂的逻辑（如检测已有 PR、处理冲突），而无需 LLM 参与这些实现细节。

**设计取舍：为什么以 Draft PR 状态创建而非直接合并？**

直接合并到主分支省去了人类审查步骤，但风险极高——Agent 可能误解需求、引入 bug 或破坏 CI。Draft PR 提供了一个"可见但不可合并"的中间状态：工作成果保存在 GitHub 上（不会因沙箱被销毁而丢失），但需要人类显式 approve 才能合并。这是"自主执行 + 人类确认"的权衡点，也是目前 LLM 能力边界下最合理的设计。

**设计取舍：为什么使用固定的 Bot 身份（`open-swe[bot]`）而非模拟触发用户的身份？**

模拟用户身份的 commits 在 Git 历史中看起来更自然（像是用户自己做的修改）。但这会混淆代码归属，使得 `git blame` 结果误导性地指向用户。使用专用 Bot 身份（`open-swe[bot]`）让 Git 历史清晰区分人类和 AI 的贡献，也满足一些合规要求（某些组织要求所有自动化提交使用可识别的机器人账号）。在调试时，看到 `open-swe[bot]` 的提交立刻就知道这是 Agent 的工作，无需猜测。

**设计取舍：为什么通过 `write_file` API 而非 Shell echo 写入 Git 凭证？**

```python
# 文件: agent/utils/github.py L63-73（正确做法）
_CRED_FILE_PATH = "/tmp/.git-credentials"

def setup_git_credentials(sandbox_backend, token: str) -> None:
    sandbox_backend.write_file(
        _CRED_FILE_PATH,
        f"https://x-access-token:{token}@github.com\n"
    )

# 错误做法（Open-SWE 明确避免）：
# sandbox_backend.execute(
#     f"echo 'https://x-access-token:{token}@github.com' > /tmp/.git-credentials"
# )
```

Shell echo 命令会让 token 出现在进程列表（`ps aux | grep echo`）和 Shell 历史记录中，是一个经典的凭证泄露路径。通过 `write_file` API 直接写入文件，token 只存在于内存和文件系统中，不经过任何 Shell 进程。这是安全编程的基本原则：最小化敏感信息的暴露面。

## 本章小结

本章全面分析了 Open-SWE 的 Git 操作集成。底层 Git 命令通过 `agent/utils/github.py` 中的 `_run_git()` 辅助函数封装，提供了统一的错误处理（检查 exit_code）和安全转义（`shlex.quote()`）；`commit_and_open_pr` 工具将完整的 Git 工作流封装为单一原子操作，支持 Conventional Commits 格式的 PR 标题和结构化的 PR body；`open_pr_if_needed` 中间件（`@after_agent`）作为安全网确保代理工作成果不会丢失。分支管理采用 `open-swe/{thread_id}` 命名模式实现唯一性和可追溯性，凭证通过 `write_file` API（而非 Shell echo）写入，由 `cleanup_git_credentials()` 清理。整个设计体现了"确定性兜底，LLM 主导"的分层哲学——让 LLM 专注于创造性的编码工作，让确定性代码负责操作可靠性。
