# 附录 B 工具 API 速查

本附录汇总了 Open-SWE 中主要工具的接口信息，供开发和调试时快速查阅。Open-SWE 的设计哲学是**刻意精简工具集**——保持约 15 个核心工具，而非不断堆叠功能。每个工具都有明确的职责边界，避免功能重叠。

> **提示：** 下表中的参数标注 `*` 表示必填参数，其余为可选参数。返回类型统一为 JSON 格式的结构化数据。

---

## 文件操作工具（File Tools）

文件操作是 coding agent 最基础的能力。Open-SWE 提供了四个文件工具，覆盖读取、写入、编辑和目录浏览。

| 工具名称 | 说明 | 关键参数 | 返回类型 |
|----------|------|----------|----------|
| `read_file` | 读取指定文件的内容，支持按行范围读取 | `path*`：文件的绝对路径；`offset`：起始行号（从 1 开始）；`limit`：读取的最大行数 | `{ content: string, lines: number }` 文件内容及总行数 |
| `write_file` | 将内容写入指定路径的文件，如果文件已存在则覆盖 | `path*`：目标文件路径；`content*`：要写入的完整文件内容 | `{ success: boolean, bytes_written: number }` 写入是否成功及字节数 |
| `edit_file` | 对文件进行精确的文本替换，支持单次或全局替换 | `path*`：文件路径；`old_string*`：要替换的原始文本；`new_string*`：替换后的文本；`replace_all`：是否替换所有匹配项（默认 `false`） | `{ success: boolean, replacements: number }` 替换是否成功及替换次数 |
| `list_directory` | 列出指定目录下的文件和子目录 | `path*`：目录的绝对路径 | `{ entries: Array<{ name: string, type: "file" \| "directory" }> }` 条目列表 |

**使用建议：**

- 优先使用 `edit_file` 而非 `write_file` 来修改已有文件，因为 `edit_file` 只传输差异部分，节省 Token 开销。
- `read_file` 的 `offset` 和 `limit` 参数在处理大文件时非常有用，可以避免一次性加载过多内容占满 Context Window。
- `list_directory` 返回的结果不递归，如需深层遍历请结合 `find_files` 使用。

---

## Shell 工具（Shell Tools）

Shell 工具允许 agent 在 Sandbox 环境中执行命令行操作。所有命令都在隔离的容器中运行，不会影响宿主机。

| 工具名称 | 说明 | 关键参数 | 返回类型 |
|----------|------|----------|----------|
| `bash` | 在 Sandbox 中执行 Bash 命令并返回输出 | `command*`：要执行的 shell 命令字符串；`timeout`：超时时间（毫秒），默认 120000 | `{ stdout: string, stderr: string, exit_code: number }` 标准输出、标准错误和退出码 |
| `terminal` | 在持久化终端会话中执行命令，工作目录在会话间保持 | `command*`：要执行的命令；`session_id`：终端会话标识符（可选，默认使用主会话） | `{ output: string, exit_code: number, cwd: string }` 输出、退出码和当前工作目录 |

**使用建议：**

- `bash` 每次调用都是独立的 shell 环境，工作目录不会跨调用保持；`terminal` 则维护持久会话状态。
- 执行长耗时命令时应设置合理的 `timeout`，避免 agent 长时间阻塞。
- 出于安全考虑，部分危险命令（如 `rm -rf /`）可能被 Sandbox 策略拦截。

---

## 搜索工具（Search Tools）

搜索工具帮助 agent 在代码库中定位信息，是 "理解代码" 能力的基础。三个工具分别针对内容搜索、文件查找和语义级代码搜索。

| 工具名称 | 说明 | 关键参数 | 返回类型 |
|----------|------|----------|----------|
| `grep_search` | 使用正则表达式在文件内容中搜索匹配的行 | `pattern*`：正则表达式；`path`：搜索的根目录（默认为项目根目录）；`include`：文件名 glob 过滤（如 `*.py`）；`context_lines`：匹配行前后显示的上下文行数 | `{ matches: Array<{ file: string, line: number, content: string }> }` 匹配结果列表 |
| `find_files` | 按文件名模式查找文件，支持 glob 语法 | `pattern*`：glob 模式（如 `**/*.ts`）；`path`：搜索起始目录；`max_results`：最大返回数量 | `{ files: Array<string> }` 匹配的文件路径列表 |
| `code_search` | 语义级代码搜索，可查找函数定义、类声明、引用等 | `query*`：搜索查询（如函数名或类名）；`scope`：搜索范围，可选 `definitions`、`references`、`all`（默认 `all`） | `{ results: Array<{ file: string, line: number, kind: string, snippet: string }> }` 搜索结果，包含类型标注 |

**使用建议：**

- `grep_search` 适合精确的文本匹配，例如查找某个错误消息或配置项。
- `find_files` 适合在不确定文件位置时按名称模式定位，比如查找所有测试文件 `*_test.py`。
- `code_search` 提供比 `grep_search` 更高层次的语义理解，能区分定义（definition）和引用（reference），在大型代码库中特别有用。

---

## Git 工具（Git Tools）

Git 工具让 agent 能够感知代码变更状态并执行版本控制操作。这些工具是 agent 提交代码和创建 Pull Request 的基础。

| 工具名称 | 说明 | 关键参数 | 返回类型 |
|----------|------|----------|----------|
| `git_status` | 获取当前 Git 仓库的工作区状态 | `path`：仓库路径（默认为当前工作目录） | `{ staged: Array<string>, unstaged: Array<string>, untracked: Array<string> }` 各状态的文件列表 |
| `git_diff` | 查看文件的差异内容 | `path`：仓库路径；`staged`：是否查看暂存区差异（默认 `false`）；`file`：限定特定文件 | `{ diff: string, files_changed: number }` diff 文本和变更文件数 |
| `git_commit` | 创建一个新的 Git commit | `message*`：提交信息；`files`：要暂存的文件列表（如果为空则提交所有已暂存的文件） | `{ commit_hash: string, message: string }` 提交的 hash 和信息 |
| `git_apply_patch` | 将一个 diff/patch 应用到当前工作区 | `patch*`：patch 内容（标准 unified diff 格式）；`check`：仅检查是否可以应用而不实际执行（默认 `false`） | `{ success: boolean, files_modified: Array<string> }` 是否成功及修改的文件列表 |

**使用建议：**

- Agent 在修改代码前通常会先调用 `git_status` 确认工作区干净，避免与未提交的变更产生冲突。
- `git_apply_patch` 的 `check` 模式可以在正式应用前验证 patch 的兼容性，减少出错概率。
- 提交代码后，agent 通常会通过 `commit_and_open_pr`（一个更高层的复合工具）来创建 Pull Request。

---

## 测试工具（Test Tools）

测试工具用于在 Sandbox 中运行项目的测试套件，是 agent 验证代码修改正确性的关键手段。

| 工具名称 | 说明 | 关键参数 | 返回类型 |
|----------|------|----------|----------|
| `run_tests` | 运行指定的测试命令或测试文件 | `command`：自定义测试命令（如 `pytest tests/`）；`file`：要测试的特定文件路径；`timeout`：超时时间（毫秒），默认 300000 | `{ passed: number, failed: number, errors: number, output: string }` 测试统计和完整输出 |

**使用建议：**

- 如果项目的 `AGENTS.md` 中定义了标准测试命令，agent 会优先使用该命令，而非自行猜测。
- 建议在 `git_commit` 之前调用 `run_tests` 确保修改不会引入回归问题。
- 测试超时默认为 5 分钟，对于大型测试套件可能需要调大此值。

---

## 工具调用流程概览

一个典型的 bug 修复任务中，agent 的工具调用序列大致如下：

```
grep_search → 定位错误相关代码
read_file   → 阅读上下文
edit_file   → 修复 bug
run_tests   → 验证修复
git_status  → 确认变更范围
git_commit  → 提交代码
```

这个序列体现了 Open-SWE 工具集的设计原则：每个工具只做一件事，通过 agent 的推理能力将它们组合成完整的工作流。
