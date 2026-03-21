# 第17章 评估框架（SWE-bench）

> "In God we trust; all others must bring data." —— W. Edwards Deming

构建一个编码 Agent 的挑战不仅在于让它能够工作，更在于如何客观地衡量它的能力。"能工作"和"工作得好"之间有巨大的差距——Agent 能修复简单的 typo 不代表它能处理复杂的跨模块 bug。SWE-bench 作为目前最权威的软件工程 Agent 评估基准，为这个问题提供了标准化的答案。本章详细介绍 SWE-bench 的评估框架，以及 Open-SWE 如何与之集成来验证和改进 Agent 的能力。

## 17.1 什么是 SWE-bench

SWE-bench（Software Engineering Benchmark）是由普林斯顿大学研究团队创建的评估基准，专门用于衡量 AI 系统解决真实世界 GitHub issue 的能力。与合成的编码题目不同，SWE-bench 的每一个测试用例都来自真实的开源项目：

```python
# SWE-bench 测试用例的数据结构
swe_bench_instance = {
    "instance_id": "django__django-16379",
    "repo": "django/django",
    "base_commit": "a1b2c3d4e5f6",
    "problem_statement": (
        "FileBasedCache has_key is susceptible to "
        "race conditions. The has_key method checks "
        "if a file exists and then reads it, but ..."
    ),
    "hints_text": "",
    "test_patch": "diff --git a/tests/cache/tests.py ...",
    "patch": "diff --git a/django/core/cache/backends/filebased.py ...",
    "FAIL_TO_PASS": [
        "test_has_key_race_handling (cache.tests.FileBasedCacheTests)"
    ],
    "PASS_TO_PASS": [
        "test_has_key (cache.tests.FileBasedCacheTests)",
        "test_cache_write_unpicklable_type (cache.tests.FileBasedCacheTests)",
    ],
}
```

每个测试用例包含：

- **问题描述**（problem_statement）：原始 GitHub issue 的内容
- **基础提交**（base_commit）：Agent 需要在这个版本上进行修改
- **测试补丁**（test_patch）：用于验证修复是否正确的测试代码
- **参考补丁**（patch）：人类开发者提交的正确修复方案
- **FAIL_TO_PASS**：修复前应该失败、修复后应该通过的测试
- **PASS_TO_PASS**：修复前后都应该通过的测试（确保没有引入回归）

## 17.2 SWE-bench 的变体

SWE-bench 有多个变体，覆盖不同的评估范围和难度：

```python
# SWE-bench 数据集变体
DATASETS = {
    "swe-bench-full": {
        "size": 2294,
        "description": "完整数据集，包含所有测试用例",
        "difficulty": "混合",
    },
    "swe-bench-lite": {
        "size": 300,
        "description": "精选子集，过滤掉过于简单或模糊的用例",
        "difficulty": "中等偏上",
    },
    "swe-bench-verified": {
        "size": 500,
        "description": "经人工验证的高质量子集",
        "difficulty": "标准化",
    },
}
```

大多数 Agent 论文和排行榜使用 SWE-bench Verified 作为标准评估集，因为它经过人工验证，测试质量更可靠。Open-SWE 在评估时通常同时运行多个数据集以获得全面的能力画像。

## 17.3 评估流水线架构

Open-SWE 的 SWE-bench 评估流水线包含以下关键步骤：

```python
# 评估流水线的整体流程（概念示意）
async def run_evaluation(dataset: str, model: str):
    """运行 SWE-bench 评估的主流程。"""
    # 1. 加载测试用例
    instances = load_swe_bench_dataset(dataset)

    # 2. 对每个实例运行 Agent
    results = []
    for instance in instances:
        result = await evaluate_single_instance(instance, model)
        results.append(result)

    # 3. 执行测试验证
    validated = await run_test_validation(results)

    # 4. 计算指标
    metrics = compute_metrics(validated)

    return metrics


async def evaluate_single_instance(instance: dict, model: str):
    """评估单个 SWE-bench 实例。"""
    # 准备沙箱环境
    sandbox = await create_sandbox()

    # 克隆仓库到指定提交
    await sandbox.execute(
        f"git clone https://github.com/{instance['repo']}.git /workspace/repo"
    )
    await sandbox.execute(
        f"cd /workspace/repo && git checkout {instance['base_commit']}"
    )

    # 安装项目依赖
    await sandbox.execute(
        "cd /workspace/repo && pip install -e ."
    )

    # 运行 Agent
    agent = await get_agent(config={
        "model": model,
        "working_directory": "/workspace/repo",
    })

    result = await agent.ainvoke({
        "messages": [
            HumanMessage(content=instance["problem_statement"])
        ],
    })

    # 提取 Agent 产生的 diff
    diff = await sandbox.execute(
        "cd /workspace/repo && git diff"
    )

    return {
        "instance_id": instance["instance_id"],
        "model_patch": diff,
        "messages": result["messages"],
    }
```

这个流水线的核心设计决策是隔离性——每个测试用例在独立的沙箱中运行，从干净的仓库状态开始。这确保了一个用例的结果不会影响另一个用例。

### 核心流程

单个 SWE-bench 实例的评估全流程：

```
+--------------+     +-------------+     +---------------------+
| Load Dataset +---->| Clone Repo  +---->| Checkout Base Commit|
| (加载测试用例)|     | (克隆仓库)   |     | (切换到基础版本)     |
+--------------+     +-------------+     +----------+----------+
                                                    |
                                                    v
                                           +--------+---------+
                                           | Run Agent        |
                                           | (Agent 自主修复)  |
                                           +--------+---------+
                                                    |
                                                    v
                                           +--------+---------+
                                           | Extract Diff     |
                                           | (提取 Agent 补丁) |
                                           +--------+---------+
                                                    |
                                                    v
                                         +----------+----------+
                                         | Apply Test Patch   |
                                         | (应用验证测试)       |
                                         +----------+----------+
                                                    |
                                                    v
                                           +--------+---------+
                                           | Validate         |
                                           | (FAIL_TO_PASS +  |
                                           |  PASS_TO_PASS)   |
                                           +--------+---------+
                                                    |
                                                    v
                                             +------+------+
                                             |   Metrics   |
                                             | (Resolve    |
                                             |  Rate 等)   |
                                             +-------------+
```

**设计取舍：** Open-SWE 选择了每个测试用例使用独立沙箱（isolated sandbox per test case），而非多个用例共享同一环境（shared environment）。独立沙箱的优势在于完全隔离——一个用例的副作用（安装的依赖、修改的文件、残留的进程）不会污染其他用例，保证了评估结果的可复现性。劣势是资源开销更大：每个沙箱都需要独立的 Docker 实例、独立的仓库克隆和依赖安装，这增加了时间和计算成本。共享环境可以通过复用已克隆的仓库和已安装的依赖来加速评估，但需要在用例之间做精确的状态重置，一旦遗漏就会导致测试结果不可信。在评估场景中，结果的可靠性远比执行速度重要，因此 Open-SWE 选择了隔离优先的策略。

## 17.4 Docker 化的评估环境

SWE-bench 的评估需要在隔离的 Docker 环境中运行，因为不同的测试用例可能需要不同的 Python 版本和依赖：

```python
# Docker 化的评估环境配置
EVALUATION_DOCKERFILE = """
FROM python:3.12.12-slim-trixie

# 安装基础工具
RUN apt-get update && apt-get install -y \\
    git curl build-essential \\
    && rm -rf /var/lib/apt/lists/*

# 安装评估工具
RUN pip install swebench pytest

# 设置工作目录
WORKDIR /workspace
"""
```

Open-SWE 使用的 Docker 镜像已经预装了多种编程语言和工具，这对于 SWE-bench 的评估尤为重要，因为测试用例覆盖了多个 Python 版本和各种依赖：

```python
# Dockerfile（Open-SWE 的主 Docker 镜像）
# 基于 Python 3.12，预装了：
# - Node.js 22.22.0（用于前端相关项目）
# - Go 1.23.5（用于 Go 相关项目）
# - Docker CLI（用于容器化操作）
# - UV 包管理器（快速的依赖安装）
```

SWE-bench 中的项目覆盖了 Django、Flask、scikit-learn、sympy 等多个知名 Python 库。这些项目有不同的构建系统、不同的依赖版本要求。使用全功能的 Docker 环境确保了 Agent 能够处理这些多样化的项目，而不会因为缺少某个系统依赖而失败。

## 17.5 测试验证机制

Agent 产生的补丁通过以下流程进行验证：

```python
# 测试验证的核心逻辑
async def validate_patch(
    instance: dict,
    model_patch: str,
    sandbox,
) -> dict:
    """验证 Agent 产生的补丁是否正确。"""
    repo_dir = "/workspace/repo"

    # 1. 重置到基础提交
    await sandbox.execute(
        f"cd {repo_dir} && git checkout {instance['base_commit']} -- ."
    )

    # 2. 应用测试补丁（添加验证测试）
    await sandbox.execute(
        f"cd {repo_dir} && git apply <<'PATCH'\n"
        f"{instance['test_patch']}\n"
        f"PATCH"
    )

    # 3. 验证 FAIL_TO_PASS 测试在修复前确实失败
    pre_fix_results = {}
    for test in instance["FAIL_TO_PASS"]:
        result = await sandbox.execute(
            f"cd {repo_dir} && python -m pytest {test} -x 2>&1"
        )
        pre_fix_results[test] = "FAILED" in result

    # 4. 应用 Agent 的补丁
    await sandbox.execute(
        f"cd {repo_dir} && git apply <<'PATCH'\n"
        f"{model_patch}\n"
        f"PATCH"
    )

    # 5. 验证 FAIL_TO_PASS 测试现在通过
    post_fix_f2p = {}
    for test in instance["FAIL_TO_PASS"]:
        result = await sandbox.execute(
            f"cd {repo_dir} && python -m pytest {test} -x 2>&1"
        )
        post_fix_f2p[test] = "passed" in result.lower()

    # 6. 验证 PASS_TO_PASS 测试仍然通过（无回归）
    post_fix_p2p = {}
    for test in instance["PASS_TO_PASS"]:
        result = await sandbox.execute(
            f"cd {repo_dir} && python -m pytest {test} -x 2>&1"
        )
        post_fix_p2p[test] = "passed" in result.lower()

    # 7. 判定最终结果
    resolved = (
        all(post_fix_f2p.values()) and
        all(post_fix_p2p.values())
    )

    return {
        "instance_id": instance["instance_id"],
        "resolved": resolved,
        "fail_to_pass": post_fix_f2p,
        "pass_to_pass": post_fix_p2p,
    }
```

验证分为两个维度：

1. **FAIL_TO_PASS**：Agent 的修复是否让之前失败的测试通过——这验证了修复的正确性
2. **PASS_TO_PASS**：之前通过的测试是否仍然通过——这验证了修复没有引入回归

一个只看 FAIL_TO_PASS 的评估体系是不完整的。Agent 可能通过"作弊"方式让测试通过——比如删除导致失败的断言、硬编码预期值等。PASS_TO_PASS 检查确保 Agent 的修改不会破坏已有功能，这是软件工程质量的基本要求。

## 17.6 核心指标：Resolve Rate

SWE-bench 的核心指标是 **Resolve Rate**（解决率），计算方式简单直接：

```python
# Resolve Rate 计算
def compute_resolve_rate(results: list[dict]) -> dict:
    """计算 SWE-bench 评估的核心指标。"""
    total = len(results)
    resolved = sum(1 for r in results if r["resolved"])
    resolve_rate = resolved / total if total > 0 else 0

    return {
        "total_instances": total,
        "resolved": resolved,
        "resolve_rate": resolve_rate,
        "resolve_rate_pct": f"{resolve_rate * 100:.1f}%",
    }

# 示例结果
# {
#     "total_instances": 500,
#     "resolved": 255,
#     "resolve_rate": 0.51,
#     "resolve_rate_pct": "51.0%",
# }
```

截至 2025 年，最先进的编码 Agent 在 SWE-bench Verified 上的解决率通常在 40-60% 范围内。这意味着即使是最好的 Agent 也只能解决约一半的真实世界 bug——这既说明了 Agent 技术的进步，也展示了仍然存在的巨大挑战。

## 17.7 评估结果的深度分析

仅看总体 resolve rate 不足以理解 Agent 的能力特征。更深入的分析包括：

```python
# 按项目维度分析
def analyze_by_repo(results: list[dict]) -> dict:
    """按仓库分析解决率。"""
    by_repo = {}
    for r in results:
        repo = r["instance_id"].split("__")[0].replace("__", "/")
        if repo not in by_repo:
            by_repo[repo] = {"total": 0, "resolved": 0}
        by_repo[repo]["total"] += 1
        if r["resolved"]:
            by_repo[repo]["resolved"] += 1

    return {
        repo: {
            **stats,
            "rate": f"{stats['resolved'] / stats['total'] * 100:.1f}%",
        }
        for repo, stats in sorted(
            by_repo.items(),
            key=lambda x: x[1]["resolved"] / x[1]["total"],
            reverse=True,
        )
    }

# 示例结果：
# {
#     "django/django": {"total": 120, "resolved": 72, "rate": "60.0%"},
#     "scikit-learn/scikit-learn": {"total": 45, "resolved": 22, "rate": "48.9%"},
#     "sympy/sympy": {"total": 80, "resolved": 28, "rate": "35.0%"},
# }
```

```python
# 按难度维度分析
def analyze_by_difficulty(results: list[dict], metadata: dict) -> dict:
    """按补丁大小（作为难度代理）分析。"""
    difficulty_buckets = {
        "trivial": {"max_lines": 5, "total": 0, "resolved": 0},
        "small": {"max_lines": 20, "total": 0, "resolved": 0},
        "medium": {"max_lines": 50, "total": 0, "resolved": 0},
        "large": {"max_lines": 200, "total": 0, "resolved": 0},
        "very_large": {"max_lines": float("inf"), "total": 0, "resolved": 0},
    }

    for r in results:
        patch_lines = metadata[r["instance_id"]]["patch_line_count"]
        for bucket_name, bucket in difficulty_buckets.items():
            if patch_lines <= bucket["max_lines"]:
                bucket["total"] += 1
                if r["resolved"]:
                    bucket["resolved"] += 1
                break

    return difficulty_buckets
```

这种分析可以揭示 Agent 的强项和弱项：它可能在 Django 相关的 issue 上表现很好（因为训练数据中 Django 的代码较多），但在 sympy 的数学相关 bug 上表现较差。

## 17.8 并行评估与成本管理

SWE-bench 包含数百个测试用例，串行评估可能需要数天时间。Open-SWE 支持并行评估：

```python
# 并行评估执行器
import asyncio
from typing import Sequence

async def run_parallel_evaluation(
    instances: Sequence[dict],
    model: str,
    max_concurrency: int = 10,
) -> list[dict]:
    """并行运行多个评估实例。"""
    semaphore = asyncio.Semaphore(max_concurrency)
    results = []

    async def evaluate_with_limit(instance):
        async with semaphore:
            try:
                return await evaluate_single_instance(instance, model)
            except Exception as e:
                return {
                    "instance_id": instance["instance_id"],
                    "error": str(e),
                    "resolved": False,
                }

    tasks = [
        evaluate_with_limit(instance)
        for instance in instances
    ]

    results = await asyncio.gather(*tasks)
    return list(results)
```

并行评估引入了成本管理的考量。以 500 个 SWE-bench Verified 实例为例，如果每个实例平均消耗 200K tokens，总 token 消耗为 1 亿 tokens，按 Claude Opus 的定价计算，单次评估运行的 LLM 成本可能达到数千美元。

```python
# 评估成本估算
def estimate_evaluation_cost(
    num_instances: int,
    avg_tokens_per_instance: int = 200_000,
    input_price_per_m: float = 15.0,   # $/M tokens
    output_price_per_m: float = 75.0,  # $/M tokens
    input_output_ratio: float = 0.8,   # 80% input, 20% output
) -> dict:
    total_tokens = num_instances * avg_tokens_per_instance
    input_tokens = total_tokens * input_output_ratio
    output_tokens = total_tokens * (1 - input_output_ratio)

    input_cost = input_tokens / 1_000_000 * input_price_per_m
    output_cost = output_tokens / 1_000_000 * output_price_per_m

    return {
        "total_tokens": f"{total_tokens:,.0f}",
        "input_cost": f"${input_cost:,.2f}",
        "output_cost": f"${output_cost:,.2f}",
        "total_cost": f"${input_cost + output_cost:,.2f}",
    }

# estimate_evaluation_cost(500)
# {
#     "total_tokens": "100,000,000",
#     "input_cost": "$1,200.00",
#     "output_cost": "$1,500.00",
#     "total_cost": "$2,700.00"
# }
```

并行评估是平衡速度和成本的关键杠杆。`max_concurrency` 参数允许团队根据预算和时间要求调整并行度——更高的并行度意味着更快的完成时间，但也意味着更高的峰值资源需求（沙箱实例数量、API 速率限制等）。

## 17.9 与其他 Agent 的对比

SWE-bench 排行榜提供了不同 Agent 系统之间的客观比较。以下是一些代表性的评估结果（截至 2025 年中期，SWE-bench Verified）：

```python
# SWE-bench Verified 排行榜数据（示意）
LEADERBOARD = [
    {"agent": "OpenAI Codex CLI",  "resolve_rate": "72.0%", "model": "codex"},
    {"agent": "Amazon Kiro",       "resolve_rate": "61.6%", "model": "mixed"},
    {"agent": "Open-SWE",          "resolve_rate": "56.0%", "model": "claude-opus"},
    {"agent": "SWE-Agent",         "resolve_rate": "43.0%", "model": "gpt-4o"},
    {"agent": "AutoCodeRover",     "resolve_rate": "38.4%", "model": "gpt-4"},
    {"agent": "Moatless Tools",    "resolve_rate": "35.2%", "model": "gpt-4o"},
]
```

Open-SWE 的定位不是追求排行榜的最高分，而是提供一个可定制、可扩展的框架，让组织能够构建适合自己需求的编码 Agent。在 SWE-bench 上的评估证明了框架的基础能力，而组织可以通过定制提示词、工具和中间件来针对自己的代码库进一步优化。

## 17.10 评估驱动的改进循环

SWE-bench 评估不是一次性的——它应该是一个持续的改进循环：

```python
# 评估驱动的改进循环
IMPROVEMENT_CYCLE = """
1. 运行基线评估 → 获得 resolve rate 和详细结果
2. 分析失败用例 → 识别 Agent 的弱点模式
   - 代码搜索不够精确？→ 改进搜索工具
   - 测试执行策略不当？→ 优化系统提示
   - 上下文窗口耗尽？→ 调整上下文管理策略
3. 实施改进 → 修改提示词、工具或中间件
4. 运行回归评估 → 确认改进没有引入退化
5. 重复
"""

# 失败用例的常见模式分析
def categorize_failures(results: list[dict]) -> dict:
    """对失败用例进行归类分析。"""
    categories = {
        "wrong_file_edited": 0,
        "incomplete_fix": 0,
        "introduced_regression": 0,
        "timeout": 0,
        "environment_error": 0,
        "wrong_approach": 0,
    }

    for r in results:
        if r["resolved"]:
            continue

        # 基于失败特征进行归类
        if r.get("error") and "timeout" in r["error"].lower():
            categories["timeout"] += 1
        elif not all(r.get("pass_to_pass", {}).values()):
            categories["introduced_regression"] += 1
        elif any(r.get("fail_to_pass", {}).values()):
            categories["incomplete_fix"] += 1
        else:
            categories["wrong_approach"] += 1

    return categories
```

通过系统性地分析失败模式，团队可以有针对性地改进 Agent。例如，如果大量失败是因为 Agent 编辑了错误的文件，可能需要改进代码搜索工具或在系统提示中加入更明确的文件定位策略。

## 17.11 超越 SWE-bench：实际场景评估

SWE-bench 虽然是最权威的基准，但它有其局限性——它只测试 bug 修复，不覆盖功能开发、代码重构、文档编写等场景。对于生产部署，团队还应该建立自己的评估体系：

```python
# 自定义评估用例的框架
custom_test_cases = [
    {
        "id": "internal-001",
        "type": "feature_implementation",
        "repo": "org/internal-api",
        "description": "Add rate limiting to the /api/v2/users endpoint",
        "acceptance_criteria": [
            "Rate limit of 100 requests per minute per API key",
            "Returns 429 status code when limit exceeded",
            "Rate limit headers included in response",
        ],
        "validation": "manual_review",
    },
    {
        "id": "internal-002",
        "type": "code_review_feedback",
        "repo": "org/frontend",
        "description": "Address PR review comments on accessibility improvements",
        "acceptance_criteria": [
            "All ARIA labels added as requested",
            "Keyboard navigation works for all interactive elements",
        ],
        "validation": "automated_tests + manual_review",
    },
]
```

## 评估体系的关键设计取舍

**设计取舍：为什么选择 SWE-bench 而非自建评估数据集？**

自建数据集的优势是可以针对实际使用场景（如公司内部代码库的 bug 类型）定制。但自建数据集有两个根本性缺陷：第一，缺乏外部可比性——无法知道自己的 Agent 相对于业界水平处于什么位置；第二，"研究者偏差"——自己设计的测试倾向于覆盖自己已知的边界情况，而 SWE-bench 来自真实的开源 Issue，代表了开发者实际遇到的问题分布。SWE-bench 作为业界标准评估基准，提供了客观的横向比较，同时 500 个真实 Issue 的覆盖度远超大多数团队能负担的自建数据集规模。

**设计取舍：为什么 `max_concurrency` 默认不设最大值，而是通过参数控制？**

不同团队的资源约束差异极大：有的团队有 API 配额限制（如每分钟 100 个 LLM 调用），有的团队有沙箱实例数限制，有的团队需要控制总成本。通过 `max_concurrency` 参数让调用方自行决定并行度，而非硬编码一个"合理"的默认值，实现了对不同场景的适配。默认不限制并行度的选择优先了"速度最大化"——在有足够配额的情况下尽可能快。限制是外加的约束，而非内置的限制。

**设计取舍：评估结果为什么分析"失败模式"而不只关注通过率数字？**

通过率是一个聚合指标，隐藏了重要的改进信号：如果 10 个失败都是因为"找不到正确文件"，那优化搜索工具可能使通过率提升 5-8%；如果失败均匀分散在所有类型，则需要不同的优化策略。失败模式分析将"如何提升 56% 到 60%"这个模糊问题转化为"修复 category_X 的失败会带来 N% 的提升"这个精确可行动的问题。这是数据驱动迭代的核心方法论。

**设计取舍：为什么不把 SWE-bench 评估集成到每次 PR 的 CI 中？**

将 SWE-bench 评估集成到 CI 看起来很理想（每次代码变更自动验证效果），但实际可行性很低：500 个实例 × 平均 15 分钟/实例 = 约 7500 分钟的计算时间，即使 50 倍并行也需要 2.5 小时，且成本约 $2700 每次运行。这个成本和时间对 CI 来说完全不可接受。合理的策略是：日常 PR 只运行单元测试和快速集成测试；每周或重大变更时运行 SWE-bench 评估子集（如 50 个代表性 Instance）；完整评估只在重要 milestone 时运行。

## 本章小结

SWE-bench 为编码 Agent 的评估提供了标准化的框架和客观的度量标准。Open-SWE 通过 Docker 化的隔离评估环境（每个 Instance 独立沙箱）、并行评估执行器（`max_concurrency` 参数控制）和深度结果分析（失败模式分类），实现了高效的 SWE-bench 评估流水线。评估的核心不仅是获得一个 resolve rate 数字，更是通过系统性地分析失败模式来驱动 Agent 的持续改进——"上下文理解失败"、"测试遗漏"、"代码风格不匹配"等类别让优化有的放矢。同时，团队应该意识到 SWE-bench 的局限性（Python/JS 偏向、单文件偏向、无多步骤依赖），建立覆盖实际使用场景的补充评估体系。评估是一个持续的过程——每次系统提示的修改、每次工具的优化、每次中间件的调整，都应该通过评估来验证其效果。SWE-bench 成本约 $2700/次完整运行，日常开发可用子集评估控制成本。
