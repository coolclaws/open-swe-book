---
layout: home
hero:
  name: Open-SWE 源码解析
  text: 自主软件工程师的实现原理与架构深度剖析
  tagline: LangChain 开源的异步编码 Agent——从架构设计到工具链实现，全面解读 Open-SWE 的核心源码
  image:
    src: /logo.png
    alt: Open-SWE
  actions:
    - theme: brand
      text: 开始阅读
      link: /chapters/01-overview
    - theme: alt
      text: GitHub 仓库
      link: https://github.com/langchain-ai/open-swe
features:
  - icon:
      src: /icons/async.svg
    title: 异步架构
    details: 基于 Python async/await 的全异步设计，高效处理并发任务，最大化利用 I/O 等待时间
  - icon:
      src: /icons/langgraph.svg
    title: LangGraph 驱动
    details: 以 LangGraph 状态图为核心编排引擎，实现灵活的多步骤推理与工具调用流程
  - icon:
      src: /icons/benchmark.svg
    title: SWE-bench 验证
    details: 通过 SWE-bench 标准评估框架验证 Agent 能力，确保真实场景下的代码修复质量
  - icon:
      src: /icons/toolchain.svg
    title: 可扩展工具链
    details: 模块化的工具注册机制，支持文件操作、Shell 执行、Git 集成等丰富的开发者工具
---
