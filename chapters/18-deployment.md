# 第18章 部署与扩展

> "Make it work, make it right, make it fast." —— Kent Beck

从本地开发到生产部署，是每一个软件系统都必须跨越的关键门槛。对于 Open-SWE 这样的自主编码 Agent 来说，这个门槛尤其具有挑战性：它需要管理隔离的沙箱环境、处理来自多个平台的并发请求、安全地存储和使用各种 API 密钥，同时保证系统的可用性和可扩展性。本章从 Docker 配置到生产运维，从环境变量管理到自定义扩展，全面覆盖 Open-SWE 的部署与扩展实践。

## 18.1 Docker 镜像架构

Open-SWE 的 Docker 镜像是一个精心构建的多语言开发环境，基于 Python 3.12 slim 镜像，预装了多种运行时和工具：

```dockerfile
# Dockerfile
FROM python:3.12.12-slim-trixie

# 设置非交互模式
ENV DEBIAN_FRONTEND=noninteractive

# 安装系统依赖
RUN apt-get update && apt-get install -y \
    git curl wget gnupg build-essential \
    && rm -rf /var/lib/apt/lists/*

# 安装 Docker CLI（用于容器内的 Docker 操作）
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg \
    | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) \
    signed-by=/etc/apt/keyrings/docker.gpg] \
    https://download.docker.com/linux/debian trixie stable" \
    > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y docker-ce-cli=5:29.1.5-1~debian.13~trixie

# 安装 Node.js 22 和 Yarn 4
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs=22.22.0-1nodesource1 \
    && corepack enable \
    && corepack prepare yarn@4.12.0 --activate

# 安装 UV 包管理器（带架构检测和 SHA256 校验）
RUN ARCH=$(dpkg --print-architecture) \
    && if [ "$ARCH" = "amd64" ]; then \
        UV_URL="https://github.com/astral-sh/uv/releases/download/0.9.26/uv-x86_64-unknown-linux-gnu.tar.gz"; \
    elif [ "$ARCH" = "arm64" ]; then \
        UV_URL="https://github.com/astral-sh/uv/releases/download/0.9.26/uv-aarch64-unknown-linux-gnu.tar.gz"; \
    fi \
    && curl -LsSf "$UV_URL" | tar xz -C /usr/local/bin

# 安装 Go 1.23.5
RUN curl -LO https://go.dev/dl/go1.23.5.linux-amd64.tar.gz \
    && tar -C /usr/local -xzf go1.23.5.linux-amd64.tar.gz \
    && rm go1.23.5.linux-amd64.tar.gz

ENV GOPATH=/root/go
ENV PATH="/usr/local/go/bin:${GOPATH}/bin:${PATH}"
WORKDIR /workspace

# 验证安装
RUN python --version && uv --version && node --version \
    && yarn --version && go version && docker --version && git --version
```

这个"胖镜像"策略看似违反了容器化的最小化原则，但对于编码 Agent 来说是必要的。Agent 需要处理各种编程语言的项目——Python 后端、Node.js 前端、Go 微服务。如果每次遇到新语言都需要安装运行时，不仅浪费时间，还可能因为网络问题或版本不匹配而失败。预装所有常用运行时是"牺牲镜像大小换取运行可靠性"的务实选择。

## 18.2 LangGraph 配置

Open-SWE 使用 `langgraph.json` 作为核心配置文件，定义图、依赖和 HTTP 服务：

```json
{
    "$schema": "https://langgra.ph/schema.json",
    "python_version": "3.12",
    "graphs": {
        "agent": "agent.server:get_agent"
    },
    "dependencies": ["."],
    "http": {
        "app": "agent.webapp:app"
    },
    "env": ".env"
}
```

这个配置文件的简洁性掩盖了它的强大功能：

- **`graphs`**：指定图的入口点。`"agent.server:get_agent"` 告诉 LangGraph 从 `agent/server.py` 的 `get_agent` 函数获取编译好的图
- **`dependencies`**：`["."]` 表示使用当前目录的 `pyproject.toml` 来解析 Python 依赖
- **`http`**：指定自定义 HTTP 应用。`"agent.webapp:app"` 加载 FastAPI 应用，提供 webhook 端点
- **`env`**：从 `.env` 文件加载环境变量

将图定义和 HTTP 应用分离是 Open-SWE 架构的一个关键决策。图负责 Agent 的核心逻辑（推理、工具调用、中间件），HTTP 应用负责外部集成（webhook 接收、请求验证、消息路由）。这种分离使得你可以独立地测试和修改任何一方。

### 核心流程

从代码到生产环境的部署全流程：

```
+--------+     +--------------+     +------------------+
|  Code  +---->| Docker Build +---->| LangGraph Config |
| (源代码)|     | (构建镜像)    |     | (langgraph.json) |
+--------+     +--------------+     +--------+---------+
                                             |
                                             v
                              +--------------+--------------+
                              |                             |
                              v                             v
                    +---------+----------+      +-----------+----------+
                    | Deploy: Cloud      |      | Deploy: Self-hosted  |
                    | (LangGraph Cloud   |      | (Docker Compose /    |
                    |  自动构建与编排)    |      |  Kubernetes)         |
                    +---------+----------+      +-----------+----------+
                              |                             |
                              +-------------+---------------+
                                            |
                                            v
                                 +----------+----------+
                                 | Webhook Setup       |
                                 | (GitHub/Linear/Slack |
                                 |  URL 配置)           |
                                 +----------+----------+
                                            |
                                            v
                                    +-------+--------+
                                    | Health Check   |
                                    | (GET /health)  |
                                    +----------------+
```

### 模块关系

部署架构的分层结构：

```
┌─────────────────────────────────────────────┐
│         External Platforms                  │  ← 触发层
│  (GitHub / Linear / Slack Webhooks)         │
├─────────────────────────────────────────────┤
│         HTTP Application                    │  ← 接入层
│  (FastAPI webapp: 路由 / 验证 / 消息分发)    │
├─────────────────────────────────────────────┤
│         LangGraph Engine                    │  ← 编排层
│  (图执行 / 检查点 / 中间件 / KV Store)       │
├─────────────────────────────────────────────┤
│         Agent Core                          │  ← 逻辑层
│  (LLM 推理 / 工具调用 / 系统提示)            │
├─────────────────────────────────────────────┤
│         Sandbox Backends                    │  ← 执行层
│  (LangSmith / Daytona / Modal / Runloop)    │
├─────────────────────────────────────────────┤
│         Infrastructure                      │  ← 基础设施层
│  (Docker / PostgreSQL / Redis)              │
└─────────────────────────────────────────────┘
```

**设计取舍：** Open-SWE 采用了"胖镜像"策略（fat Docker image），将 Python、Node.js、Go、Docker CLI 等多种运行时预装在同一个镜像中，而非使用最小化基础镜像（minimal image）按需安装。胖镜像的劣势显而易见——镜像体积大（通常 2-3 GB）、构建时间长、安全攻击面更大。但对于编码 Agent 来说，运行时可靠性比镜像大小更重要：Agent 处理的项目可能涉及任意编程语言，如果在执行过程中需要临时安装运行时，不仅浪费宝贵的执行时间，还可能因为网络问题、版本冲突或权限不足而失败。预装所有常用运行时将这类不确定性消除在构建阶段，换取了执行阶段的确定性和可靠性。

## 18.3 环境变量管理

Open-SWE 使用大量环境变量来配置其行为。一个完整的 `.env` 文件包含以下类别：

```bash
# .env 配置文件

# ===== LangSmith（追踪与可观测性）=====
LANGSMITH_API_KEY=lsv2_pt_xxxxxxxxxxxxx
LANGSMITH_TENANT_ID_PROD=your-tenant-uuid
LANGSMITH_TRACING_PROJECT_ID_PROD=your-project-uuid
LANGSMITH_URL_PROD=https://smith.langchain.com

# ===== LLM 提供商 =====
ANTHROPIC_API_KEY=sk-ant-xxxxxxxxxxxxx

# ===== GitHub App =====
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
GITHUB_APP_INSTALLATION_ID=78901234
GITHUB_WEBHOOK_SECRET=your-webhook-secret-hex

# ===== GitHub OAuth（可选）=====
GITHUB_OAUTH_PROVIDER_ID=your-oauth-provider-id

# ===== 组织白名单（可选）=====
ALLOWED_GITHUB_ORGS=your-org,partner-org

# ===== Linear（可选）=====
LINEAR_API_KEY=lin_api_xxxxxxxxxxxxx
LINEAR_WEBHOOK_SECRET=your-linear-webhook-secret

# ===== Slack（可选）=====
SLACK_BOT_TOKEN=xoxb-xxxxxxxxxxxxx
SLACK_SIGNING_SECRET=your-slack-signing-secret
SLACK_REPO_OWNER=your-org
SLACK_REPO_NAME=default-repo

# ===== 沙箱配置 =====
SANDBOX_TYPE=langsmith  # langsmith | daytona | modal | runloop | local
DEFAULT_SANDBOX_TEMPLATE_NAME=my-template
DEFAULT_SANDBOX_TEMPLATE_IMAGE=my-org/my-image:latest

# ===== 加密（Token 存储）=====
TOKEN_ENCRYPTION_KEY=base64-encoded-32-byte-key
```

环境变量是容器化部署中配置管理的标准做法。将所有敏感信息（API 密钥、私钥、webhook 密钥）存储在环境变量中而不是代码中，既遵循了安全最佳实践，又使得同一份代码可以在不同环境（开发、测试、生产）中运行，只需切换 `.env` 文件。

## 18.4 本地开发部署

本地开发是 Open-SWE 部署的第一步。整个流程只需要三个终端窗口：

```bash
# 终端 1：启动 ngrok 隧道（将本地端口暴露到公网）
ngrok http 2024 --url https://your-url.ngrok.dev

# 终端 2：安装依赖并启动 LangGraph 开发服务器
uv sync
uv run langgraph dev --no-browser

# 开发服务器会：
# 1. 读取 langgraph.json 配置
# 2. 加载 .env 环境变量
# 3. 启动 HTTP 服务器（默认端口 2024）
# 4. 注册 webhook 端点：
#    - POST /webhooks/github
#    - POST /webhooks/linear
#    - POST /webhooks/slack
#    - GET  /health
```

`ngrok` 隧道是本地开发的关键组件，因为 GitHub、Linear 和 Slack 的 webhook 需要一个公网可达的 URL。`--url` 参数使用固定的 URL，避免每次重启 ngrok 后需要更新所有平台的 webhook 配置。

## 18.5 生产部署：LangGraph Cloud

Open-SWE 推荐使用 LangGraph Cloud 进行生产部署，这是 LangChain 提供的托管服务：

```python
# 生产部署流程
DEPLOYMENT_STEPS = """
1. 将代码推送到 GitHub 仓库

2. 在 LangGraph Cloud 控制台中：
   - 连接 GitHub 仓库
   - 选择分支（通常是 main）
   - 配置环境变量（从 .env 迁移）

3. 更新 webhook URL：
   - GitHub App: Settings → Webhook URL → 生产 URL
   - Linear: Settings → Webhooks → 更新 URL
   - Slack App: Event Subscriptions → Request URL → 更新 URL

4. 验证部署：
   - 访问 /health 端点确认服务可用
   - 在各平台发送测试消息
   - 检查 LangSmith 中是否有新的 trace
"""
```

LangGraph Cloud 自动处理以下生产环境的复杂性：

- **容器编排**：自动构建 Docker 镜像并部署到 Kubernetes 集群
- **检查点存储**：使用 PostgreSQL 作为持久化检查点存储
- **水平扩展**：根据负载自动伸缩 Agent 实例
- **KV Store**：提供持久化存储，用于消息队列等功能

## 18.6 自托管部署

对于不希望使用托管服务的团队，Open-SWE 也支持自托管部署：

```python
# 自托管部署的 docker-compose.yml 示例
DOCKER_COMPOSE = """
version: '3.8'

services:
  agent:
    build: .
    ports:
      - "2024:2024"
    env_file:
      - .env
    environment:
      - LANGGRAPH_STORE_URI=postgresql://user:pass@postgres:5432/langgraph
    depends_on:
      - postgres
      - redis
    restart: unless-stopped

  postgres:
    image: postgres:16
    environment:
      POSTGRES_DB: langgraph
      POSTGRES_USER: user
      POSTGRES_PASSWORD: pass
    volumes:
      - pgdata:/var/lib/postgresql/data
    restart: unless-stopped

  redis:
    image: redis:7
    restart: unless-stopped

volumes:
  pgdata:
"""
```

自托管部署需要团队自行管理基础设施，但提供了完全的控制权——这对于有严格数据合规要求的组织来说可能是必须的。

## 18.7 沙箱提供商配置

Open-SWE 的沙箱系统是可插拔的，支持多个提供商：

```python
# agent/utils/sandbox.py
from agent.integrations.langsmith import create_langsmith_sandbox
from agent.integrations.daytona import create_daytona_sandbox
from agent.integrations.modal import create_modal_sandbox
from agent.integrations.runloop import create_runloop_sandbox
from agent.integrations.local import create_local_sandbox

SANDBOX_FACTORIES = {
    "langsmith": create_langsmith_sandbox,
    "daytona": create_daytona_sandbox,
    "modal": create_modal_sandbox,
    "runloop": create_runloop_sandbox,
    "local": create_local_sandbox,
}


async def create_sandbox(sandbox_id: str | None = None):
    """工厂函数：根据环境变量选择沙箱提供商。"""
    sandbox_type = os.environ.get("SANDBOX_TYPE", "langsmith")

    if sandbox_type not in SANDBOX_FACTORIES:
        raise ValueError(
            f"Unknown sandbox type: {sandbox_type}. "
            f"Available: {list(SANDBOX_FACTORIES.keys())}"
        )

    factory = SANDBOX_FACTORIES[sandbox_type]
    return await factory(sandbox_id=sandbox_id)
```

每个沙箱提供商需要不同的配置：

```bash
# LangSmith 沙箱（默认）
SANDBOX_TYPE=langsmith
# 使用 LANGSMITH_API_KEY 进行身份验证
DEFAULT_SANDBOX_TEMPLATE_NAME=open-swe-default

# Daytona 沙箱
SANDBOX_TYPE=daytona
DAYTONA_API_KEY=your-daytona-api-key
DAYTONA_SERVER_URL=https://your-daytona-server.com

# Modal 沙箱
SANDBOX_TYPE=modal
MODAL_TOKEN_ID=your-modal-token-id
MODAL_TOKEN_SECRET=your-modal-token-secret

# Runloop 沙箱
SANDBOX_TYPE=runloop
RUNLOOP_API_KEY=your-runloop-api-key

# 本地沙箱（仅用于开发）
SANDBOX_TYPE=local
```

沙箱的可插拔性是 Open-SWE 与许多竞争方案的关键差异。锁定在单一沙箱提供商上会限制团队的选择——不同的组织有不同的基础设施偏好、合规要求和成本考量。通过定义清晰的沙箱接口（`SandboxBackendProtocol`），Open-SWE 让团队可以自由选择甚至自行实现沙箱后端。

## 18.8 自定义沙箱模板

对于有特殊依赖需求的项目，可以创建自定义的沙箱 Docker 模板：

```dockerfile
# 自定义沙箱模板示例
FROM open-swe-base:latest

# 预安装项目特定的系统依赖
RUN apt-get update && apt-get install -y \
    libpq-dev \
    libxml2-dev \
    && rm -rf /var/lib/apt/lists/*

# 预安装常用的 Python 包
RUN pip install \
    django==5.0 \
    celery==5.4 \
    redis==5.0

# 预安装公司内部的工具链
RUN pip install company-internal-linter==2.1
```

```bash
# 在 .env 中指定自定义模板
DEFAULT_SANDBOX_TEMPLATE_NAME=my-org-template
DEFAULT_SANDBOX_TEMPLATE_IMAGE=my-org/open-swe-sandbox:latest
```

预装依赖可以显著减少每次任务执行的启动时间——Agent 不需要在运行时安装这些包。

## 18.9 扩展：添加自定义工具

Open-SWE 的工具系统设计为易于扩展。添加新工具只需三步：

```python
# 步骤 1：创建工具文件 agent/tools/my_custom_tool.py
from langchain_core.tools import tool


@tool
async def query_internal_api(
    endpoint: str,
    params: dict | None = None,
) -> str:
    """Query the internal company API.

    Use this tool to fetch data from the company's internal
    services. Available endpoints:
    - /api/users: User information
    - /api/services: Service registry
    - /api/config: Configuration values

    Args:
        endpoint: The API endpoint path
        params: Optional query parameters
    """
    import httpx

    base_url = os.environ["INTERNAL_API_BASE_URL"]
    api_key = os.environ["INTERNAL_API_KEY"]

    async with httpx.AsyncClient() as client:
        response = await client.get(
            f"{base_url}{endpoint}",
            params=params,
            headers={"Authorization": f"Bearer {api_key}"},
        )
        response.raise_for_status()
        return response.text
```

```python
# 步骤 2：在 agent/server.py 中注册工具
from agent.tools.my_custom_tool import query_internal_api

async def get_agent(config):
    tools = [
        # ... 现有工具 ...
        execute_tool,
        fetch_url,
        http_request,
        commit_and_open_pr,
        # 添加自定义工具
        query_internal_api,
    ]

    # ... 其余配置不变 ...
```

```python
# 步骤 3：（可选）在系统提示中添加工具说明
# agent/prompt.py
CUSTOM_TOOL_DOCS = """
### query_internal_api
Query the company's internal API for user data,
service registry, or configuration values.
Use this when you need information about internal
systems that isn't available through public APIs.
"""
```

Open-SWE 选择"少而精"的工具策略（约 15 个核心工具），而不是提供数百个工具。这种策略基于一个关键观察：工具越多，模型就越难选择正确的工具。但通过让工具注册变得简单，组织可以根据自己的需求添加特定的工具——内部 API 查询、自定义代码分析、部署触发器等。

## 18.10 扩展：添加自定义中间件

中间件是 Open-SWE 最强大的扩展点之一。以下是创建自定义中间件的示例：

```python
# agent/middleware/custom_audit_log.py
import json
import logging
from datetime import datetime, timezone

from deep_agents.middleware import before_model, after_model

logger = logging.getLogger(__name__)


@before_model
async def audit_log_before_model(state, config):
    """在每次模型调用前记录审计日志。"""
    thread_id = config["configurable"]["thread_id"]
    message_count = len(state.get("messages", []))

    logger.info(
        json.dumps({
            "event": "model_invocation",
            "thread_id": thread_id,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "message_count": message_count,
            "last_message_type": type(
                state["messages"][-1]
            ).__name__ if state.get("messages") else None,
        })
    )

    return None  # 不修改状态


@after_model
async def enforce_tool_policy(state, config):
    """强制执行工具使用策略。"""
    last_message = state["messages"][-1]

    # 禁止执行特定的危险命令
    BLOCKED_PATTERNS = [
        "rm -rf /",
        "DROP TABLE",
        "FORMAT C:",
        ":(){ :|:& };:",
    ]

    for tool_call in (last_message.tool_calls or []):
        if tool_call["name"] == "execute":
            command = tool_call["args"].get("command", "")
            for pattern in BLOCKED_PATTERNS:
                if pattern in command:
                    logger.warning(
                        f"Blocked dangerous command: {command}"
                    )
                    # 替换为安全的错误消息
                    from langchain_core.messages import ToolMessage
                    return {
                        "messages": [
                            ToolMessage(
                                content=json.dumps({
                                    "error": "Command blocked by security policy",
                                    "blocked_pattern": pattern,
                                }),
                                tool_call_id=tool_call["id"],
                                status="error",
                            )
                        ]
                    }

    return None
```

## 18.11 扩展资源与水平伸缩

生产环境中的资源管理需要考虑多个维度：

```python
# 资源需求估算
RESOURCE_REQUIREMENTS = {
    "agent_server": {
        "cpu": "2 cores (推荐 4 cores)",
        "memory": "4 GB (推荐 8 GB)",
        "storage": "20 GB (用于 Docker 镜像和临时文件)",
        "notes": "Agent 服务器本身的资源消耗较低，大部分计算在 LLM API 和沙箱中完成",
    },
    "sandbox_per_task": {
        "cpu": "1-2 cores",
        "memory": "2-4 GB",
        "storage": "10-20 GB (取决于项目大小)",
        "lifetime": "任务持续时间 + 缓存时间",
        "notes": "每个并行任务需要一个独立的沙箱实例",
    },
    "database": {
        "cpu": "1-2 cores",
        "memory": "2-4 GB",
        "storage": "取决于检查点数据量",
        "notes": "PostgreSQL 用于检查点和 KV store",
    },
}
```

水平伸缩的关键在于 Agent 服务器的无状态设计：

```python
# agent/server.py（无状态设计的体现）
# SANDBOX_BACKENDS 是进程内缓存，用于沙箱复用
# 如果 Agent 服务器重启，沙箱可以通过 sandbox_id 重连
SANDBOX_BACKENDS: dict[str, Any] = {}

# 检查点存储在外部数据库（PostgreSQL）
# KV store 存储在外部（LangGraph store）
# 消息队列存储在外部（LangGraph store）

# 这意味着可以运行多个 Agent 服务器实例
# 每个实例通过共享的外部存储协调状态
```

将所有持久状态外部化（数据库、KV store、对象存储）使得 Agent 服务器本身是无状态的——你可以随时添加或移除实例，流量负载均衡器会将请求路由到任何可用实例。这是云原生应用的标准模式，但对于有状态的 Agent 系统来说，实现起来需要格外小心，确保沙箱连接和检查点恢复在任何实例上都能正确工作。

## 18.12 CI/CD 集成

Open-SWE 的部署可以集成到标准的 CI/CD 流水线中：

```yaml
# .github/workflows/deploy.yml
name: Deploy Open-SWE

on:
  push:
    branches: [main]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@v4
      - run: uv sync --dev
      - run: uv run pytest tests/ -v
      - run: uv run ruff check .

  deploy:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      # 方案 A：LangGraph Cloud 自动部署
      # 推送到 main 后 LangGraph Cloud 自动检测并部署
      # 无需额外的部署步骤

      # 方案 B：自托管部署
      - name: Build and push Docker image
        run: |
          docker build -t my-registry/open-swe:${{ github.sha }} .
          docker push my-registry/open-swe:${{ github.sha }}

      - name: Deploy to Kubernetes
        run: |
          kubectl set image deployment/open-swe \
            agent=my-registry/open-swe:${{ github.sha }}
```

```python
# tests/ 目录结构
# tests/
# ├── test_tools.py          # 工具单元测试
# ├── test_middleware.py      # 中间件测试
# ├── test_prompt.py          # 系统提示构造测试
# └── test_integration.py     # 端到端集成测试
```

```python
# pyproject.toml（测试配置）
# [tool.pytest.ini_options]
# asyncio_mode = "auto"
# testpaths = ["tests"]

# [dependency-groups]
# dev = [
#     "pytest>=8.0",
#     "pytest-asyncio>=0.25",
#     "ruff>=0.11",
# ]
```

## 18.13 安全加固

生产部署需要额外的安全措施：

```python
# agent/encryption.py（Token 加密存储）
# Open-SWE 使用加密来保护存储的 GitHub OAuth token

import base64
import os
from cryptography.fernet import Fernet


def get_encryption_key() -> bytes:
    """从环境变量获取加密密钥。"""
    key = os.environ.get("TOKEN_ENCRYPTION_KEY")
    if not key:
        raise ValueError("TOKEN_ENCRYPTION_KEY must be set")
    return base64.urlsafe_b64decode(key)


def encrypt_token(token: str) -> str:
    """加密 GitHub OAuth token。"""
    f = Fernet(get_encryption_key())
    return f.encrypt(token.encode()).decode()


def decrypt_token(encrypted: str) -> str:
    """解密 GitHub OAuth token。"""
    f = Fernet(get_encryption_key())
    return f.decrypt(encrypted.encode()).decode()
```

```python
# agent/webapp.py（Webhook 签名验证）
import hashlib
import hmac

def verify_github_signature(
    request_body: bytes,
    signature: str,
    secret: str,
) -> bool:
    """验证 GitHub webhook 签名。"""
    expected = hmac.new(
        secret.encode(),
        request_body,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(
        f"sha256={expected}",
        signature,
    )

def verify_linear_signature(
    request_body: bytes,
    signature: str,
    secret: str,
) -> bool:
    """验证 Linear webhook 的 HMAC-SHA256 签名。"""
    expected = hmac.new(
        secret.encode(),
        request_body,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, signature)
```

这些安全措施确保了：
1. 只有合法的 webhook 请求会被处理（签名验证）
2. 用户的 GitHub token 即使在存储中泄露也无法被直接使用（加密存储）
3. 只有授权的组织能够使用 Agent（组织白名单）

## 18.14 监控与健康检查

生产部署需要健康检查端点来支持负载均衡器和容器编排：

```python
# agent/webapp.py
@app.get("/health")
async def health_check():
    """健康检查端点。"""
    return {"status": "healthy", "timestamp": datetime.utcnow().isoformat()}
```

结合第 16 章讨论的 LangSmith 可观测性，一个完整的生产监控方案包括：

- **健康检查**：负载均衡器定期调用 `/health` 确认服务可用
- **LangSmith 追踪**：所有 Agent 运行的详细 trace
- **应用日志**：结构化日志输出到日志聚合系统
- **指标监控**：请求计数、延迟分布、错误率
- **告警**：异常错误率或延迟触发通知

## 18.15 未来方向

Open-SWE 作为一个活跃的开源项目，有几个重要的发展方向：

1. **更多沙箱提供商**：随着云开发环境市场的增长，更多的沙箱后端将被添加
2. **多模态支持**：消息队列已经支持图像内容注入，未来可能扩展到屏幕截图分析、UI 测试等场景
3. **更细粒度的权限控制**：基于角色的工具访问控制，让不同用户拥有不同的 Agent 能力
4. **评估自动化**：将 SWE-bench 评估集成到 CI/CD 中，每次代码变更自动运行评估
5. **多 Agent 协作**：多个 Agent 实例协作处理大型任务，如大规模代码迁移

## 部署架构的关键设计取舍

**设计取舍：为什么选择 LangGraph Cloud 而非自托管 LangGraph Server？**

自托管 LangGraph Server 提供了完全的控制权和无厂商锁定，但需要维护 Kubernetes/Docker Compose 的运行、处理 LangGraph 服务器的升级、管理持久化存储（PostgreSQL + Redis）。LangGraph Cloud 的优势是零运维——LangChain 团队负责扩容、高可用、升级。代价是数据存储在 LangChain 的基础设施上（需要评估数据安全合规要求）和额外的 SaaS 费用。对于大多数团队，运维成本远高于 Cloud 费用，但对于有严格数据驻留要求的组织（如金融、医疗），自托管是唯一选项。

**设计取舍：为什么用环境变量而非配置文件管理敏感凭证？**

配置文件（`config.yaml`、`secrets.json`）的优势是可读性好、可以版本控制（非敏感部分）。但敏感凭证（API keys、GitHub tokens）存在配置文件中有严重风险：开发者容易不小心 `git add secrets.yaml`，即使 `.gitignore` 也无法 100% 防止误提交。环境变量的优势是与代码严格分离——在容器化部署中，环境变量通过 Kubernetes Secrets 或云服务的密钥管理（AWS SSM / GCP Secret Manager）注入，不存在版本控制中。这是"敏感信息不进代码仓库"原则的最佳实践。

**设计取舍：`SANDBOX_BACKENDS` 字典缓存沙箱实例 vs. 每次请求创建新沙箱？**

每次 Webhook 请求都创建新沙箱可以保证完全的状态隔离，避免不同任务之间的状态污染。但创建沙箱需要 10-30 秒（容器启动、依赖加载），对于同一 thread 的后续消息（如用户补充需求），重新克隆仓库显然是浪费的。通过 `SANDBOX_BACKENDS[thread_id]` 缓存沙箱实例，同一任务的所有消息复用同一个沙箱环境（包括已安装的依赖、已克隆的仓库），既保留了任务内的状态连续性，又通过 `SandboxClientError` 检测到沙箱失效时自动重建。

**设计取舍：Webhook 签名验证为什么使用 `hmac.compare_digest` 而非 `==` 比较？**

```python
# 安全做法
return hmac.compare_digest(expected_signature, actual_signature)

# 不安全的做法（Open-SWE 明确避免）
return expected_signature == actual_signature
```

字符串的 `==` 操作在 CPython 中使用短路比较——一旦发现不匹配的字符就立即返回 False。这意味着比较时间与正确前缀的长度成正比，攻击者可以通过测量响应时间来逐位猜测正确的 HMAC 值（时序攻击）。`hmac.compare_digest` 使用恒定时间比较，无论字符串在哪里不匹配，比较时间都相同，消除了时序攻击向量。这个细节体现了生产安全代码的严谨性。

## 本章小结

Open-SWE 的部署与扩展设计围绕几个核心原则展开：Docker 化确保环境一致性，环境变量外部化实现配置与代码分离（敏感凭证通过 K8s Secrets 注入），可插拔的沙箱系统（`SANDBOX_FACTORIES` 注册机制）避免厂商锁定，`SANDBOX_BACKENDS[thread_id]` 缓存实现沙箱复用，无状态的 FastAPI 服务支持水平伸缩。从本地开发（`langgraph dev`）到生产部署（LangGraph Cloud 或自托管），Open-SWE 提供了渐进式的部署路径。通过工具列表和中间件列表的扩展机制，组织可以在不 fork 代码库的前提下定制 Agent 的行为。Webhook 安全措施（HMAC 签名验证用 `hmac.compare_digest`、Token 加密、组织白名单）为生产环境提供了必要的保护。整个部署架构的设计目标是让团队能够快速上手、渐进扩展，最终构建出适合自身需求的生产级编码 Agent。
