import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'Open-SWE 源码解析',
  description: 'LangChain 开源的异步编码 Agent——自主软件工程师的实现原理与架构深度剖析',
  head: [
    ['link', { rel: 'icon', href: '/logo.png' }],
  ],
  themeConfig: {
    logo: '/logo.png',
    nav: [
      { text: '首页', link: '/' },
      { text: '开始阅读', link: '/chapters/01-overview' },
      { text: 'GitHub', link: 'https://github.com/langchain-ai/open-swe' },
    ],
    sidebar: [
      {
        text: '基础篇',
        items: [
          { text: '第1章 项目概览', link: '/chapters/01-overview' },
          { text: '第2章 Repo 结构与模块划分', link: '/chapters/02-repo-structure' },
          { text: '第3章 异步架构设计', link: '/chapters/03-async-architecture' },
          { text: '第4章 LangGraph 集成与状态图', link: '/chapters/04-langgraph-integration' },
        ],
      },
      {
        text: '核心工具篇',
        items: [
          { text: '第5章 任务规划与分解', link: '/chapters/05-planner' },
          { text: '第6章 代码生成与编辑工具', link: '/chapters/06-code-generation' },
          { text: '第7章 文件系统操作工具', link: '/chapters/07-filesystem-tools' },
          { text: '第8章 终端执行工具', link: '/chapters/08-shell-tools' },
          { text: '第9章 代码搜索与导航', link: '/chapters/09-code-search' },
          { text: '第10章 Git 操作集成', link: '/chapters/10-git-integration' },
        ],
      },
      {
        text: '高级机制篇',
        items: [
          { text: '第11章 测试执行与验证', link: '/chapters/11-testing' },
          { text: '第12章 错误处理与重试', link: '/chapters/12-error-handling' },
          { text: '第13章 上下文管理', link: '/chapters/13-context-management' },
          { text: '第14章 多步骤任务编排', link: '/chapters/14-multi-step-orchestration' },
          { text: '第15章 人机协作', link: '/chapters/15-human-in-the-loop' },
        ],
      },
      {
        text: '生态与部署篇',
        items: [
          { text: '第16章 可观测性与追踪', link: '/chapters/16-observability' },
          { text: '第17章 评估框架', link: '/chapters/17-evaluation' },
          { text: '第18章 部署与扩展', link: '/chapters/18-deployment' },
        ],
      },
      {
        text: '附录',
        items: [
          { text: '附录A 推荐阅读路径', link: '/chapters/appendix-a' },
          { text: '附录B 工具 API 速查', link: '/chapters/appendix-b' },
          { text: '附录C 名词解释', link: '/chapters/appendix-c' },
        ],
      },
    ],
    outline: { level: [2, 3], label: '本页目录' },
    search: { provider: 'local' },
    docFooter: { prev: '上一章', next: '下一章' },
    footer: {
      message: '基于 Open-SWE 开源项目的源码解析',
      copyright: 'Copyright © 2025',
    },
  },
})
