# 第11章 测试执行与验证

> "没有测试的代码变更，就像没有降落伞的跳伞——也许能安全着陆，但你真的愿意赌吗？"
> —— 改编自 Kent Beck

## 引言

测试是软件工程中质量保证的最后一道防线。对于一个自动化编程代理来说，测试的角色更加关键——代理没有人类开发者的直觉来"感知"代码是否正确，它只能依赖测试结果作为客观的质量信号。Open-SWE 通过 `execute` 工具在沙箱中运行测试，通过系统提示规定测试策略，并通过中间件确保代理在提交 PR 前执行必要的验证。本章将深入分析测试执行工具、输出解析、测试驱动的开发流程以及测试失败后的重试机制。

## 11.1 测试执行的基本机制

Open-SWE 没有为测试执行设计专门的工具，而是复用 `execute` 工具在沙箱中运行测试命令。这个设计看似简单，实际上非常灵活——它允许代理适应任何项目的测试框架和测试命令：

```python
# 通过 execute 工具运行不同框架的测试
# Python/pytest
execute("cd /repo && python -m pytest tests/test_auth.py -v")

# Python/unittest
execute("cd /repo && python -m unittest tests.test_auth")

# JavaScript/Jest
execute("cd /repo && npm test -- --testPathPattern=auth")

# Go
execute("cd /repo && go test ./pkg/auth/...")

# Rust
execute("cd /repo && cargo test auth")
```

### 核心流程

Open-SWE 的测试驱动工作流形成一个自修复反馈循环，每次迭代都由实际的 LLM 推理驱动：

```
              ┌─────────────────────────────────────────────┐
              │         测试驱动自修复循环（TDD Loop）          │
              └─────────────────────────────────────────────┘
                                    │
              ┌─────────────────────v─────────────────────┐
              │  Understand 阶段                            │
              │  ls() → glob("**/*.py") → read_file()      │
              │  → execute("pytest tests/ --collect-only") │
              └─────────────────────┬─────────────────────┘
                                    │
              ┌─────────────────────v─────────────────────┐
              │  Implement 阶段                             │
              │  edit_file(src, old_code, new_code)         │
              │  write_file(tests/test_new.py, content)     │
              └─────────────────────┬─────────────────────┘
                                    │
              ┌─────────────────────v─────────────────────┐
              │  Verify 阶段                                │
              │  execute("pytest tests/test_auth.py -v")   │
              └──────┬──────────────────────┬─────────────┘
                     │                      │
                  PASSED                  FAILED
                     │                      │
                     v                      v
         ┌───────────────┐      ┌──────────────────────┐
         │  Submit 阶段   │      │  Analyze & Fix 阶段   │
         │  commit_and_  │      │  read_file(src)       │
         │  open_pr()    │      │  edit_file(fix...)    │
         │  + 平台通知    │      │  → 回到 Verify        │
         └───────────────┘      └──────────────────────┘
                                  (最多 1000 步递归上限)
```

Agent 在"测试 -> 失败 -> 分析 -> 修复 -> 重测"的循环中持续迭代，直到测试通过后才进入提交阶段。递归限制（1000 步）防止该循环无限运行。

**设计取舍：** Open-SWE 选择复用通用的 `execute` 工具来运行测试，而非创建专门的 `run_tests` 工具。这牺牲了一定的易用性（Agent 需要自行构造正确的测试命令），但换来了极大的灵活性——不同项目可能使用 pytest、Jest、Go test、RSpec 等完全不同的测试框架，甚至通过 `make test` 或自定义脚本运行测试。一个专用测试工具要么需要穷举所有框架（维护成本高），要么只支持部分框架（覆盖不足）。通用 `execute` 工具让 LLM 利用其对各种测试框架的知识自行选择正确的命令，同时也减少了工具数量，降低了 LLM 选错工具的概率。

不创建专门的测试工具是一个深思熟虑的决策。原因在于：

1. **框架多样性**：不同项目使用不同的测试框架（pytest、unittest、Jest、Go test、RSpec 等），创建一个通用的测试工具需要处理所有这些框架的差异。
2. **命令多样性**：有些项目通过 `make test`、`npm run test`、`./scripts/run_tests.sh` 等项目特有的方式运行测试，这些无法预先枚举。
3. **灵活性**：通过 `execute`，代理可以添加任何测试参数（`-v` 详细模式、`-k` 关键词过滤、`--tb=short` 精简回溯等）。
4. **简单性**：减少工具数量就是减少 LLM 需要记住的工具描述，降低选择错误工具的概率。

## 11.2 系统提示中的测试规范

Open-SWE 的系统提示中包含了明确的测试行为规范，这些规范引导代理进行合理的测试实践：

```python
# 文件: agent/prompt.py L170-200（CODING_STANDARDS_SECTION 摘录）
CODING_STANDARDS_SECTION = """
### Coding Standards

- Any tests written should always be executed after creating them to ensure they pass.
    - When running tests, include proper flags to exclude colors/text formatting
      (e.g., `--no-colors` for Jest, `export NO_COLOR=1` for PyTest).
    - **Never run the full test suite** (e.g., `pnpm test`, `make test`, `pytest` with no args).
      Only run the specific test file(s) related to your changes. The full suite runs in CI.
- If a command fails (test, build, lint, etc.) and you make changes to fix it,
  always re-run the command after to verify the fix.
"""
```

"仅运行相关测试"这条规范至关重要。在一个大型项目中，完整的测试套件可能需要几十分钟甚至几个小时来运行。如果代理每次修改都运行全部测试，不仅浪费沙箱的计算资源，还会导致代理会话超时。通过限定测试范围，代理可以在几秒到几分钟内获得反馈，实现快速迭代。

同样值得关注的是 `--no-colors` / `export NO_COLOR=1` 的要求：彩色 ANSI 转义序列会污染测试输出，使 LLM 难以准确解析通过/失败数量和错误消息。通过在运行测试时禁用颜色，输出变成纯文本，LLM 的解析准确率显著提升。

这条规范体现了效率与覆盖率之间的平衡。在人类开发中，经验丰富的开发者也遵循同样的模式：修改了认证模块的代码，就运行认证相关的测试；等 CI/CD 去运行完整的测试套件。代理模仿这种行为，将快速反馈优先于完美覆盖。

**设计取舍：为什么在提示词中限制测试范围，而非在工具层强制执行？**

理论上可以在 `execute` 工具层面检测并拒绝全套测试命令（如拦截无参数的 `pytest`）。但这会破坏工具的通用性，且规则很难穷举（`make test`、`tox`、`./run_tests.sh` 等变体无法一一拦截）。通过系统提示引导，LLM 理解了"为什么"不应该运行完整套件（资源浪费、超时风险），从而能够将这条原则泛化应用到各种项目，包括提示词未明确列举的测试框架。这是"教会推理"而非"编码规则"的典型体现。

## 11.3 测试输出的解析与理解

测试运行后，代理需要从测试输出中提取关键信息。不同测试框架的输出格式各异，但都包含几个核心信息：通过/失败的测试数量、失败测试的名称、错误消息和堆栈追踪。

以 pytest 为例，典型的输出如下：

```
# pytest 输出示例
============================= test session starts ==============================
collected 15 items

tests/test_auth.py::test_login_success PASSED
tests/test_auth.py::test_login_invalid_password PASSED
tests/test_auth.py::test_login_expired_token FAILED
tests/test_auth.py::test_refresh_token PASSED

=================================== FAILURES ===================================
_______________________ test_login_expired_token _______________________________

    def test_login_expired_token():
        token = create_token(expires_in=-1)
>       result = validate_token(token)
E       AssertionError: Expected TokenExpiredError, got None

tests/test_auth.py:42: AssertionError
========================= 1 failed, 14 passed ==============================
```

LLM 处理这种文本输出的能力非常强——它可以理解 PASSED/FAILED 状态、定位到失败的测试用例名称、阅读错误消息和堆栈追踪，并据此判断代码的哪个部分需要修复。这正是"原始文本输出"比结构化 JSON 结果更适合 LLM 的原因——LLM 擅长的就是理解自然语言和半结构化文本。

```python
# 代理解析测试输出的典型思维过程
# 1. 运行测试
result = execute("cd /repo && python -m pytest tests/test_auth.py -v")

# 2. LLM 分析输出，识别关键信息：
#    - 15 个测试中 1 个失败
#    - 失败的是 test_login_expired_token
#    - 错误类型：AssertionError
#    - 原因：validate_token 返回 None 而非 TokenExpiredError

# 3. LLM 决定下一步：
#    - 读取 validate_token 函数的实现
#    - 修复缺少的过期检查逻辑
#    - 重新运行测试验证修复
```

## 11.4 测试驱动的代理工作流

Open-SWE 系统提示规定的工作流（Understand → Implement → Verify → Submit）天然包含了测试驱动的元素。一个完整的测试驱动工作流如下：

**阶段一：理解（Understand）**

```python
# 了解现有的测试结构
ls("tests/")
# 返回: test_auth.py, test_api.py, test_models.py, conftest.py

# 阅读相关的测试文件，理解测试模式
read_file("tests/test_auth.py")

# 运行现有测试，确认修改前的基线状态
execute("cd /repo && python -m pytest tests/test_auth.py -v --tb=short")
```

**阶段二：实现（Implement）**

```python
# 修改源代码
edit_file("src/auth.py", old_content="...", new_content="...")

# 如果需要，编写新的测试用例
edit_file("tests/test_auth.py",
    old_content="# end of tests",
    new_content="""
def test_login_with_mfa():
    user = create_user(mfa_enabled=True)
    result = login(user.email, user.password)
    assert result.requires_mfa is True
    assert result.mfa_token is not None
# end of tests""")
```

**阶段三：验证（Verify）**

```python
# 运行相关测试
execute("cd /repo && python -m pytest tests/test_auth.py -v")

# 如果测试通过，运行 linter
execute("cd /repo && ruff check src/auth.py")

# 如果 linter 报错，修复格式问题
execute("cd /repo && ruff format src/auth.py")
```

**阶段四：提交（Submit）**

```python
# 所有测试通过后，提交 PR
commit_and_open_pr(
    title="feat: add mfa support to login flow",
    body="## Description\n- Added MFA ...\n\n## Test Plan\n- Added test_login_with_mfa",
)
```

这种流程直接对标了人类开发者的最佳实践。先运行现有测试确认基线状态，避免了"以为自己的修改引入了 bug，但实际上 bug 原来就存在"的混淆。在修改后运行测试，确保不引入回归问题。运行 linter 确保代码风格一致性。整个流程形成了一个反馈循环，每一步的输出指导下一步的行动。

## 11.5 测试失败后的重试与修复

测试失败是代理工作流中的常见情况。Open-SWE 的设计允许代理在测试失败后自主尝试修复：

```python
# 测试失败后的自修复循环（概念性流程）

# 第一次尝试
execute("cd /repo && python -m pytest tests/test_auth.py -v")
# 结果: 1 failed (test_login_expired_token)

# 代理分析错误，修改代码
read_file("src/auth.py")
edit_file("src/auth.py",
    old_content="def validate_token(token):\n    decoded = jwt.decode(token)",
    new_content="def validate_token(token):\n    try:\n        decoded = jwt.decode(token)\n    except jwt.ExpiredSignatureError:\n        raise TokenExpiredError('Token has expired')")

# 第二次尝试
execute("cd /repo && python -m pytest tests/test_auth.py -v")
# 结果: All 15 passed

# 测试通过，继续提交流程
```

这种"测试 → 失败 → 分析 → 修复 → 重测"的循环是 Open-SWE 代理自主性的核心体现。代理不是一次性生成代码然后祈祷它正确——它持续迭代直到测试通过。

重试次数受限于两个因素：

1. **递归限制**：`server.py` 中设置了 `DEFAULT_RECURSION_LIMIT = 1_000`，限制了代理的总步骤数。
2. **系统提示引导**：提示中要求代理在合理的尝试次数内解决问题，而非无限循环。

```python
# agent/server.py
DEFAULT_RECURSION_LIMIT = 1_000

async def get_agent(config):
    config["recursion_limit"] = DEFAULT_RECURSION_LIMIT
    # ...
```

1000 步的递归限制看似很大，但对于复杂任务来说是合理的。一个涉及多次搜索、多次修改、多轮测试的任务可能需要几十到几百个步骤。设置一个较高的限制确保代理有足够的空间完成复杂任务，同时防止无限循环消耗资源。

## 11.6 测试与代码质量工具的集成

测试不仅仅是运行 `pytest`。Open-SWE 系统提示要求代理在提交前运行 linter 和 formatter，确保代码质量。系统提示的 `COMMIT_PR_SECTION` 明确规定了提交前必须执行的验证步骤：

```python
# 文件: agent/prompt.py（COMMIT_PR_SECTION 摘录）
COMMIT_PR_SECTION = """
1. **Run linters and formatters**:
   **Python** (if repo contains `.py` files):
   - `make format` then `make lint`
   
   **Frontend / TypeScript / JavaScript** (if repo contains `package.json`):
   - `yarn format` then `yarn lint`
   
   **Go** (if repo contains `.go` files):
   - Figure out the lint/formatter commands (check `Makefile`, `go.mod`, or CI config)
"""
```

完整的 Verify 阶段执行流程如下：

```python
# 典型的 Verify 阶段执行序列
# 1. 运行相关测试（加 NO_COLOR 避免 ANSI 转义污染输出）
execute("export NO_COLOR=1 && cd /repo && "
        "python -m pytest tests/test_auth.py -v")

# 2. 运行 linter（通常通过 make 命令）
execute("cd /repo && make lint")  # 或 ruff check src/

# 3. 运行 formatter，修复风格问题
execute("cd /repo && make format")  # 或 ruff format src/

# 4. 如果 formatter 修改了文件，重新确认测试仍通过
execute("export NO_COLOR=1 && cd /repo && "
        "python -m pytest tests/test_auth.py -v")
```

代理通过 `AGENTS.md` 文件了解项目特有的质量检查工具和配置：

```python
# 文件: agent/utils/agents_md.py（核心逻辑）
async def read_agents_md_in_sandbox(sandbox_backend, repo_dir: str) -> str:
    """Read AGENTS.md from the repo root for project-specific guidelines.

    May contain instructions like:
    - 'Run `make lint` before committing'
    - 'Use black for formatting, not autopep8'
    - 'Always run integration tests for API changes'
    """
    agents_md_path = f"{repo_dir}/AGENTS.md"
    try:
        result = sandbox_backend.read_file(agents_md_path)
        return result.content
    except Exception:
        return ""  # AGENTS.md 不存在时静默返回空字符串
```

`read_agents_md_in_sandbox` 在 `server.py` 的仓库初始化阶段被调用，返回内容被注入到系统提示中。这让项目的测试/lint 规范（通常写在 `AGENTS.md` 中）对 Agent 完全可见，无需为每个项目单独配置 Agent。

## 11.7 测试结果如何反馈到代理循环

测试结果通过 `execute` 工具的返回值直接进入代理的对话上下文。LLM 将测试输出视为一条消息来处理，从中提取信息并决定下一步行动。这个反馈循环的核心在于测试输出的信息密度：

**高信息密度的测试输出有助于代理快速定位问题：**

```python
# 好的测试输出：包含清晰的错误信息和位置
# FAILED tests/test_auth.py::test_login - AssertionError:
# Expected status_code=200, got 401
# File "src/auth.py", line 42, in login()

# 差的测试输出：仅有通过/失败状态
# FAILED tests/test_auth.py::test_login
```

当测试输出信息不足时，代理可以通过额外的调试手段获取更多信息：

```python
# 使用更详细的测试输出
execute("cd /repo && python -m pytest tests/test_auth.py -v --tb=long -s")

# 添加调试日志
execute("cd /repo && python -m pytest tests/test_auth.py -v --log-cli-level=DEBUG")

# 直接运行失败的测试文件来查看详细错误
execute("cd /repo && python tests/test_auth.py")
```

让 LLM 直接解读原始测试输出（而非将其解析为结构化数据后再传递），是因为 LLM 在理解半结构化文本方面表现出色。堆栈追踪、错误消息、测试名称——这些信息对 LLM 来说都是"自然语言"的一种形式。预处理反而可能丢失重要的上下文信息（如错误消息中的具体值、堆栈追踪中的调用链）。

## 11.8 错误处理中间件对测试流程的保护

当 `execute` 工具在运行测试时发生异常（如沙箱连接断开、命令超时），`ToolErrorMiddleware` 确保代理不会崩溃：

```python
# agent/middleware/tool_error_handler.py
class ToolErrorMiddleware(AgentMiddleware):
    async def awrap_tool_call(self, request, handler):
        try:
            return await handler(request)
        except Exception as e:
            logger.exception("Error during tool call handling")
            data = {
                "error": str(e),
                "error_type": e.__class__.__name__,
                "status": "error",
            }
            return ToolMessage(
                content=json.dumps(data),
                tool_call_id=_get_tool_call_id(request),
                status="error",
            )
```

代理收到错误消息后，可以自主决定如何处理——也许是重试命令、增加超时时间，或者在无法连接沙箱时放弃当前操作并报告错误。

## 11.9 沙箱中的测试环境管理

测试执行通常依赖特定的环境配置——数据库连接、环境变量、依赖包版本等。代理需要在沙箱中设置这些环境：

```python
# 安装测试依赖
execute("cd /repo && pip install -e '.[test]'")

# 设置测试环境变量
execute("cd /repo && DATABASE_URL=sqlite:///test.db python -m pytest tests/")

# 运行特定的测试夹具（fixture）设置
execute("cd /repo && python -m pytest tests/test_db.py --setup-show")

# 如果测试需要服务依赖
execute("cd /repo && docker compose up -d test-db && python -m pytest tests/")
```

沙箱的隔离性在这里发挥了重要作用——代理可以自由安装包、修改环境变量、启动服务，而不会影响其他代理或宿主机的环境。每个 thread 对应独立的沙箱，测试环境之间完全隔离。

```python
# agent/server.py（沙箱按 thread 缓存和复用）
SANDBOX_BACKENDS[thread_id] = sandbox_backend

# 同一个 thread 的后续消息复用沙箱
# 测试安装的依赖和环境配置得以保留
sandbox_backend = SANDBOX_BACKENDS.get(thread_id)
```

## 11.10 测试失败的根因分析策略

当测试失败时，Agent 不是随机地修改代码，而是通过系统化的根因分析来定位问题：

```
测试失败后的根因分析流程

execute("pytest tests/test_auth.py -v --tb=long")
→ 输出：FAILED tests/test_auth.py::test_token_refresh
         AssertionError: Token should be refreshed after 3600s, got None

        +-----------------------+
        | LLM 解析测试输出      |
        | 识别：                |
        | - 失败测试名称        |
        | - 错误类型            |  
        | - 期望值 vs 实际值    |
        | - 失败行号            |
        +-----------------------+
                 |
                 v
        +-----------------------+
        | 追溯根因              |
        | read_file(src/token.py)|
        | grep("token_refresh") |
        | → 找到缺失的逻辑      |
        +-----------------------+
                 |
                 v
        +-----------------------+
        | 精确修复              |
        | edit_file(            |
        |   "src/token.py",     |
        |   old=..., new=...)   |
        +-----------------------+
                 |
                 v
        +-----------------------+
        | 验证修复              |
        | execute("pytest       |
        |   tests/test_auth.py  |
        |   ::test_token_refresh|
        |   -v")                |
        +-----------------------+
```

注意最后一步使用了 `::test_token_refresh` 精确指定单个测试用例，而非重新运行整个文件。这是在快速验证修复（运行单个测试）和覆盖回归（运行相关文件）之间的智能平衡。

**设计取舍：为什么允许 Agent 自主决定何时停止重试，而非设置最大重试次数？**

固定重试次数（如"最多重试 3 次"）看似合理，但实际上过于武断：有些测试失败需要广泛的代码重构（可能需要 10 次尝试），有些则是一行代码就能解决（1 次尝试足够）。通过递归限制（1000 步）提供"全局预算"，而不是"每个测试最多 N 次"，Agent 可以根据任务复杂度自适应地分配迭代预算。LLM 在每次失败后通过分析错误信息自主决定是否继续尝试，这比固定规则更智能，也更符合人类开发者的实际工作方式。

## 本章小结

本章分析了 Open-SWE 测试执行与验证的完整体系。测试执行复用通用 `execute` 工具在沙箱中运行命令，以其灵活性适应了不同项目和测试框架（pytest、Jest、Go test、RSpec 等）的多样性需求。系统提示中的关键规范（`agent/prompt.py` 的 `CODING_STANDARDS_SECTION`）明确要求"仅运行相关测试""禁用颜色输出"，在效率与覆盖率之间取得合理平衡。测试输出以原始文本形式反馈给 LLM，充分利用 LLM 理解半结构化文本（PASSED/FAILED 状态、堆栈追踪、错误消息）的能力。"测试 → 失败 → 分析 → 修复 → 重测"的循环是代理自主性的核心体现，`recursion_limit=1000` 提供全局预算而非固定重试次数，给 Agent 自适应分配迭代资源的空间。`ToolErrorMiddleware` 确保测试执行中的沙箱连接异常不会中断 Agent 运行。整个测试流程与 Git 工作流无缝集成——Verify 阶段是 Submit 阶段的前置条件，lint/format 检查是提交 PR 前的必要步骤（`COMMIT_PR_SECTION` 明确要求）。
