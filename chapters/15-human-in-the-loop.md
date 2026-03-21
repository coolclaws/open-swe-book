# 第15章 人机协作（Human-in-the-loop）

> "The real problem is not whether machines think but whether men do." —— B.F. Skinner

完全自主的 AI Agent 是一个诱人的愿景，但在生产环境中，人类监督仍然是不可或缺的。一个编码 Agent 可能误解需求、引入安全漏洞，或者对代码库做出不可逆的破坏性变更。Open-SWE 的设计哲学不是追求完全自主，而是在自主执行与人类控制之间寻找平衡点。本章探讨 Open-SWE 如何通过 LangGraph 的中断机制、消息队列系统以及多平台集成实现灵活的人机协作模式。

## 15.1 LangGraph 的中断机制

LangGraph 提供了两种核心的中断模式，允许图执行在指定节点暂停，等待外部输入后再继续：

```python
# LangGraph 中断机制（概念示意）
from langgraph.graph import StateGraph
from langgraph.types import interrupt

# 方式一：interrupt_before — 在节点执行之前暂停
graph = StateGraph(AgentState)
graph.add_node("model", model_node)
graph.add_node("tools", tool_node)

# 在工具执行之前暂停，等待人类审批
compiled = graph.compile(
    checkpointer=checkpointer,
    interrupt_before=["tools"],
)

# 方式二：interrupt_after — 在节点执行之后暂停
compiled = graph.compile(
    checkpointer=checkpointer,
    interrupt_after=["model"],
)
```

`interrupt_before` 在目标节点执行之前暂停图的执行，适用于需要人类审批工具调用的场景。例如，在 Agent 执行 `commit_and_open_pr` 之前暂停，让人类确认提交内容是否正确。

`interrupt_after` 在目标节点执行之后暂停，适用于需要人类审查执行结果的场景。例如，在工具执行后暂停，让人类检查命令输出是否符合预期。

这两种模式覆盖了人机协作的两种基本需求："做之前问我"（审批模式）和"做完了给我看"（审查模式）。LangGraph 将中断实现为图执行引擎的一等公民，而不是在应用层的 hack，确保了中断状态的可靠持久化和恢复。

## 15.2 Open-SWE 的实时消息注入

Open-SWE 的人机协作主要通过消息队列机制实现，而非显式的中断点。这种设计反映了 Open-SWE 的使用场景——Agent 被触发后自主工作，人类通过原始平台（Slack、Linear、GitHub）随时提供追加指令：

```python
# agent/webapp.py（消息队列逻辑）
async def queue_message_for_thread(
    thread_id: str,
    message_payload: dict,
    langgraph_client,
):
    """将消息排队到正在运行的 Agent 线程。"""
    namespace = ("queue", thread_id)
    key = str(uuid.uuid4())
    await langgraph_client.store.put(
        namespace=namespace,
        key=key,
        value=message_payload,
    )
```

当一个 Agent 线程正在运行时，新到达的用户消息不会创建新的运行实例，而是被存储到 LangGraph store 中。`check_message_queue_before_model` 中间件在每次模型推理前将这些排队消息注入到对话历史中：

```python
# agent/middleware/check_message_queue.py
@before_model
async def check_message_queue_before_model(state, config):
    thread_id = config["configurable"]["thread_id"]
    store = config["configurable"]["store"]
    namespace = ("queue", thread_id)

    queued_items = await store.alist(namespace)
    if not queued_items:
        return None

    # 按创建时间排序，确保 FIFO 顺序
    new_messages = []
    for item in sorted(queued_items, key=lambda x: x.created_at):
        blocks = await _build_blocks_from_payload(item.value)
        new_messages.append(HumanMessage(content=blocks))
        await store.adelete(namespace, item.key)

    return {"messages": new_messages}
```

Open-SWE 的用户是通过 Slack 消息、Linear 评论或 GitHub issue 评论与 Agent 交互的开发者。他们不会（也不应该）在一个专门的 Agent UI 上等待审批弹窗。消息队列机制将人机协作嵌入到开发者已有的工作流中——在 Slack 中多发一条消息，Agent 就能在下一轮推理时接收到新指令。

### 核心流程

用户消息从平台到达 Agent 的完整路径如下：

```
+----------------+     +-------------------+     +---------------------+
| User Message   +---->| Platform Webhook  +---->| Thread Active Check |
| (Slack/Linear/ |     | (签名验证/解析)    |     | (is_thread_active)  |
|  GitHub)       |     +-------------------+     +----------+----------+
+----------------+                                          |
                                          +-----------------+-----------------+
                                          |                                   |
                                          v                                   v
                                 +--------+--------+               +---------+---------+
                                 | Queue Message   |               | Create New Run    |
                                 | (store.put)     |               | (新线程/首条消息)  |
                                 +--------+--------+               +---------+---------+
                                          |                                   |
                                          v                                   |
                              +-----------+-----------+                       |
                              | Middleware Injection  |                       |
                              | (@before_model 注入   |<----------------------+
                              |  排队消息到对话历史)   |
                              +-----------+-----------+
                                          |
                                          v
                                    +-----+-----+
                                    |    LLM    |
                                    | (模型推理) |
                                    +-----------+
```

**设计取舍：** Open-SWE 选择了消息队列注入（message queue injection）而非显式中断点（explicit interrupt points）来实现人机协作。消息队列注入的优势在于非侵入性——Agent 的执行不会被暂停，用户消息在下一轮推理前自然地融入对话历史，保持了执行的连续性。显式中断点的优势在于确定性——你可以精确控制 Agent 在哪一步接收反馈，并且保证消息一定会被处理。队列注入的风险是消息可能在 Agent 已经做出关键决策之后才被读取；显式中断则会降低 Agent 的自主性和执行效率。Open-SWE 的选择反映了其"高自主性 + 事后审查"的设计哲学，适合异步协作场景。

## 15.3 线程活跃状态检测

实现消息队列的前提是准确判断一个 Agent 线程是否正在运行。Open-SWE 使用 LangGraph 的 API 来检测线程状态：

```python
# agent/webapp.py
async def is_thread_active(thread_id: str, langgraph_client) -> bool:
    """检查指定线程是否有正在执行的运行。"""
    try:
        runs = await langgraph_client.runs.list(
            thread_id=thread_id,
            status="running",
        )
        return len(runs) > 0
    except Exception:
        return False
```

这个检测决定了消息的处理路径：

- **线程活跃**：消息进入队列，等待中间件注入
- **线程不活跃**：创建新的运行实例，消息作为初始输入

这种两路分发机制防止了一个常见问题：如果用户在 Agent 运行期间发送的消息总是创建新的运行实例，就会出现两个运行实例操作同一个沙箱的竞态条件。通过队列机制，后续消息被序列化地注入到正在运行的实例中，保证了执行的一致性。

## 15.4 多平台触发与交互

Open-SWE 支持三个平台作为人机交互通道，每个平台都有独特的交互模式：

### Slack 集成

```python
# agent/webapp.py（Slack webhook 处理）
@app.post("/webhooks/slack")
async def handle_slack_webhook(request: Request):
    body = await request.json()
    event = body.get("event", {})

    # 验证请求签名
    if not verify_slack_signature(request):
        raise HTTPException(status_code=401)

    # 提取用户消息和上下文
    text = event.get("text", "")
    thread_ts = event.get("thread_ts", event.get("ts"))
    channel = event.get("channel")

    # 生成确定性 thread_id
    thread_id = generate_thread_id(channel, thread_ts)

    # 检查线程状态并路由
    if await is_thread_active(thread_id, client):
        await queue_message_for_thread(thread_id, {"text": text})
    else:
        await create_new_run(thread_id, text, config)
```

Slack 的交互模式最接近即时通讯——用户在 Slack 线程中 `@openswe`，Agent 收到消息后开始工作。用户可以在同一线程中继续发送消息来补充需求或调整方向。Agent 通过 `slack_thread_reply` 工具在同一线程中回复结果。

### Linear 集成

```python
# agent/webapp.py（Linear webhook 处理）
@app.post("/webhooks/linear")
async def handle_linear_webhook(request: Request):
    body = await request.json()

    # 验证 HMAC-SHA256 签名
    if not verify_linear_signature(request, body):
        raise HTTPException(status_code=401)

    # 提取 issue 详情
    issue_id = body["data"]["issueId"]
    comment_body = body["data"]["body"]

    # 确定性 thread_id 基于 issue ID
    thread_id = uuid5_from_string(f"linear-{issue_id}")

    # 获取完整 issue 上下文（包括历史评论和附件）
    issue_context = await fetch_linear_issue_details(issue_id)

    if await is_thread_active(thread_id, client):
        await queue_message_for_thread(thread_id, {
            "text": comment_body,
            "images": extract_images(comment_body),
        })
    else:
        prompt = build_linear_prompt(issue_context)
        await create_new_run(thread_id, prompt, config)
```

Linear 的交互模式是基于工单的——开发者在 Linear issue 中 `@openswe`，Agent 根据 issue 的完整上下文开始工作。后续评论通过消息队列注入到运行中的 Agent。

### GitHub 集成

```python
# agent/webapp.py（GitHub webhook 处理）
@app.post("/webhooks/github")
async def handle_github_webhook(request: Request):
    event_type = request.headers.get("X-GitHub-Event")
    body = await request.json()

    # 处理 issue 评论、PR 评论和 review 评论
    if event_type == "issue_comment":
        comment = body["comment"]["body"]
        if "@open-swe" not in comment:
            return  # 忽略未 @ 的评论

        # 组织白名单检查
        org = body["repository"]["owner"]["login"]
        if not is_org_allowed(org):
            return

        # 添加 emoji 反应确认收到
        await add_reaction(body["comment"]["id"], "eyes")

        # 路由消息
        # ...
```

GitHub 集成支持三种场景：issue 评论（新任务）、PR 评论（代码审查反馈）和 review 评论（逐行代码审查）。对于 PR 相关的评论，Agent 可以在已有的代码变更上下文中进行修改。

通过支持三个主要的开发者平台，Open-SWE 让人机协作发生在开发者已经工作的地方。这大大降低了"协作摩擦"——开发者不需要切换到一个专门的 Agent 管理界面，只需要在他们习惯的工具中 `@` 一下即可。

## 15.5 即时确认与反馈循环

Open-SWE 在收到用户消息后会立即给出视觉反馈，让用户知道 Agent 已经"听到"了他们的请求：

```python
# agent/webapp.py（即时反馈机制）
# GitHub: 对评论添加 emoji 反应
await github_client.post(
    f"/repos/{owner}/{repo}/issues/comments/{comment_id}/reactions",
    json={"content": "eyes"},
)

# Slack: 发送处理中的消息
await slack_client.chat_postMessage(
    channel=channel,
    thread_ts=thread_ts,
    text=f"Got it! Working on this now. "
         f"Trace: {trace_url}",
)
```

这种即时确认机制是人机协作中经常被忽视但极其重要的细节。想象一下：你在 Slack 中发了一条消息给 Agent，然后等了 30 秒没有任何反应——你会开始怀疑消息是否送达、Agent 是否在线、是否需要重新发送。emoji 反应和确认消息消除了这种不确定性。

## 15.6 审批工作流的实现模式

虽然 Open-SWE 的默认模式是自主执行（Agent 不需要逐步审批），但 LangGraph 的中断机制使得添加审批工作流变得简单：

```python
# 自定义审批工作流示例
from langgraph.types import interrupt

async def approval_gate(state, config):
    """在敏感操作前请求人类审批。"""
    last_message = state["messages"][-1]

    # 检查是否有敏感工具调用
    sensitive_tools = {"commit_and_open_pr", "execute"}
    pending_tools = [
        tc for tc in last_message.tool_calls
        if tc["name"] in sensitive_tools
    ]

    if pending_tools:
        # 中断执行，等待人类审批
        human_input = interrupt({
            "type": "approval_request",
            "pending_actions": [
                {
                    "tool": tc["name"],
                    "args": tc["args"],
                }
                for tc in pending_tools
            ],
            "message": "以下操作需要您的审批，是否继续？",
        })

        if human_input.get("approved"):
            return None  # 继续执行
        else:
            # 人类拒绝，注入拒绝消息
            return {
                "messages": [
                    HumanMessage(
                        content=f"操作被拒绝: {human_input.get('reason', '未提供原因')}"
                    )
                ]
            }
```

这种模式可以选择性地应用于特定的高风险操作。例如，一个组织可能允许 Agent 自主地读取文件和运行测试，但要求在创建 PR 之前获得人类审批。

LangGraph 的 `interrupt` 函数是一个一等原语，它将图的执行状态序列化并持久化，然后挂起执行。当人类通过 API 提供输入后，图从保存的状态恢复执行。这种机制的关键优势是状态的完整保留——Agent 不会因为暂停而丢失任何上下文。

## 15.7 从中断恢复

当图执行被中断后，恢复执行需要通过 LangGraph 的 API 提供人类的输入：

```python
# 从中断点恢复执行
from langgraph_sdk import get_client

client = get_client(url="http://localhost:2024")

# 获取当前等待中断的状态
thread_state = await client.threads.get_state(thread_id)

# 检查是否有等待中的中断
if thread_state.next:  # next 不为空表示有等待的节点
    # 提供人类输入来恢复执行
    await client.threads.update_state(
        thread_id,
        values={
            "approved": True,
            "reason": "LGTM, proceed with the PR",
        },
        as_node="approval_gate",
    )

    # 恢复图的执行
    async for event in client.runs.stream(
        thread_id,
        assistant_id="agent",
        input=None,  # 不需要新的输入，从检查点恢复
        stream_mode="events",
    ):
        print(event)
```

检查点系统确保中断期间的所有状态都被保留：对话历史、工具调用记录、沙箱状态等。即使 Agent 服务重启，只要检查点存储（如 PostgreSQL）是持久的，执行就可以从中断点恢复。

## 15.8 自主与控制的平衡

Open-SWE 在系统提示中明确要求 Agent 自主行动，而不是反复请求许可：

```python
# agent/prompt.py（关键要求片段）
CRITICAL_REQUIREMENTS = """
## Critical Requirements
- You must call tools in every message
- Never ask permission before calling commit_and_open_pr
- Only claim PR success if the tool returns success with a link
- Always run linters/formatters before submitting
"""
```

"Never ask permission before calling `commit_and_open_pr`" 这条规则看似与人机协作的理念矛盾，实际上反映了 Open-SWE 对自主性与控制平衡的深思熟虑：

1. **高自主性**：Agent 被设计为独立完成从理解到提交的全流程，不需要人类逐步引导
2. **事后审查**：人类通过 PR review 来审查 Agent 的工作成果
3. **实时干预**：如果人类在 Agent 工作过程中发现方向错误，可以通过消息队列注入修正指令

频繁的审批请求会严重降低 Agent 的效率和用户体验。想象一下，如果 Agent 每次要执行 shell 命令都需要你批准——一个需要 50 次工具调用的任务就意味着 50 次中断。通过将审查点推迟到 PR 阶段，Open-SWE 在保持效率的同时给人类留出了审查和修改的机会。

## 15.9 组织级访问控制

Open-SWE 实现了组织级的访问控制，确保 Agent 只服务于授权的用户和组织：

```python
# agent/webapp.py（组织白名单）
ALLOWED_GITHUB_ORGS = os.environ.get("ALLOWED_GITHUB_ORGS", "").split(",")

def is_org_allowed(org: str) -> bool:
    """检查组织是否在白名单中。"""
    if not ALLOWED_GITHUB_ORGS or ALLOWED_GITHUB_ORGS == [""]:
        return True  # 未配置白名单，允许所有
    return org in ALLOWED_GITHUB_ORGS
```

访问控制是人机协作的前提——在允许人类与 Agent 交互之前，首先要验证交互方的身份和权限。Open-SWE 还支持 GitHub OAuth，让 Agent 使用用户自己的 GitHub token 而不是共享的 bot token 来执行操作，确保变更的权限和责任归属清晰。

## 15.10 LangSmith trace 链接的协作价值

Open-SWE 在每次运行时都会生成 LangSmith trace URL，并通过 Slack 或其他平台分享给用户：

```python
# agent/utils/langsmith.py
def get_langsmith_trace_url(run_id: str) -> str | None:
    try:
        base_url = _compose_langsmith_url_base()
        return f"{base_url}/r/{run_id}?poll=true"
    except Exception as e:
        logger.warning("Failed to compose LangSmith trace URL: %s", e)
        return None
```

Trace URL 是人机协作的重要辅助工具。当 Agent 正在执行长时间任务时，用户可以通过 trace URL 实时观察 Agent 的执行过程——它在读取哪些文件、执行哪些命令、做出什么样的推理。如果用户发现 Agent 走偏了，可以立即通过消息队列发送修正指令。

## 15.11 构建自定义的人机协作界面

对于需要更精细控制的场景，组织可以基于 LangGraph API 构建自定义的人机协作界面：

```python
# 自定义审批 UI 的后端 API 示例
from fastapi import FastAPI
from langgraph_sdk import get_client

app = FastAPI()
lg_client = get_client(url=os.environ["LANGGRAPH_URL"])

@app.get("/pending-approvals")
async def list_pending_approvals():
    """列出所有等待人类审批的 Agent 运行。"""
    threads = await lg_client.threads.list()
    pending = []
    for thread in threads:
        state = await lg_client.threads.get_state(thread["thread_id"])
        if state.next:  # 有等待中的中断
            pending.append({
                "thread_id": thread["thread_id"],
                "pending_node": state.next[0],
                "context": state.values.get("messages", [])[-3:],
            })
    return pending

@app.post("/approve/{thread_id}")
async def approve_action(thread_id: str, approved: bool, reason: str = ""):
    """审批或拒绝 Agent 的待执行操作。"""
    await lg_client.threads.update_state(
        thread_id,
        values={"approved": approved, "reason": reason},
    )
    # 恢复执行
    await lg_client.runs.create(thread_id, assistant_id="agent")
    return {"status": "resumed"}
```

这种模式适合大型组织，其中 Agent 的操作可能影响生产环境，需要专门的审批流程和审计日志。

## 本章小结

## 人机协作的关键设计取舍

**设计取舍：为什么选择消息队列（异步注入）而非 `interrupt_before`（显式中断）作为主要协作模式？**

`interrupt_before` 是更"安全"的协作模式——Agent 每次调用工具前都暂停等待人类审批，完全防止了未审批的操作。但这种模式使 Agent 的自主性大幅降低，用户需要频繁介入每一步操作，效率极低。消息队列（`check_message_queue_before_model`）的模式允许 Agent 自主工作，用户只在必要时（如发现 Agent 走偏）才发送指令。这是"效率优先"还是"安全优先"的取舍——Open-SWE 默认选择效率优先，通过 Draft PR + 人工审查作为最终质量门控。

**设计取舍：为什么通过发送平台消息（Slack/GitHub/Linear 评论）注入指令，而非提供专用的"Agent 控制 API"？**

专用控制 API（如 `POST /api/agents/{id}/inject-message`）的优势是更结构化、权限控制更精细。但通过原始平台发送消息的优势是：用户不需要学习新工具，在 Slack 里回复就等于给 Agent 发指令，零认知成本。Agent 接收的上下文也更丰富——平台消息通常包含线程上下文，让 Agent 理解指令的背景。代价是消息的意图可能不够明确（用户发的是给 Agent 看的指令，还是给其他人看的讨论？），需要系统提示中的指导让 Agent 正确理解哪些消息是给自己的。

**设计取舍：Trace URL 分享为什么是人机协作的重要组成部分？**

用户在等待 Agent 完成任务时，最大的焦虑是"它在做什么？是不是卡住了？"。通过在任务开始时立即发送 Trace URL，用户可以实时观察 Agent 的每个动作（读了哪些文件、运行了哪些命令、LLM 在思考什么）。这将"黑盒执行"变成了"透明执行"，显著提升了用户信任度。更重要的是，用户在观察 Trace 时可能发现 Agent 走偏（如在修改错误的文件），可以及时通过消息队列注入纠正指令，而不是等到 Agent 提交了错误的 PR 才发现问题。

**设计取舍：为什么 Open-SWE 不提供"撤销上一步操作"的功能？**

LangGraph 的检查点机制理论上支持回滚到任意先前状态（通过 `update_state` 重写检查点）。但实现"撤销"的挑战在于：沙箱中的文件系统变更（如已修改的代码文件）是沙箱状态的一部分，不在 LangGraph 的状态中，无法简单地"回滚"。实现真正的撤销需要沙箱层面的快照机制（类似 Docker commit），复杂度很高。Open-SWE 选择不提供撤销功能，而是通过 Git 的自然版本控制（`git reset`）让用户在沙箱中手动回滚，保持了系统的简单性。

## 本章小结

Open-SWE 的人机协作设计体现了一种务实的平衡：Agent 默认自主执行以最大化效率，人类通过多平台消息注入（`check_message_queue_before_model`）实现实时干预，事后通过 PR review 进行质量控制。消息队列机制（LangGraph Store + `namespace = ("queue", thread_id)`）是这种协作模式的核心基础设施，它将人类反馈无缝地融入 Agent 的编排循环。LangGraph 的 `interrupt` 原语和检查点系统为需要显式审批工作流的场景提供了底层支持，使得组织可以根据自身的安全需求灵活配置人机协作的粒度。Trace URL 分享（`agent/utils/langsmith.py`）将黑盒执行变成透明执行，提升用户信任度并支持实时干预。从即时 emoji 确认到完整的审批流程，Open-SWE 展示了一个从高度自主到细粒度控制的完整频谱，让每个组织都能找到适合自己需求的平衡点。
