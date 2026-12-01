# Education Software

本仓库将原有的两个独立项目合并为统一 Monorepo，并保留各自完整的 Git 提交历史：

- `ai-tutor/`：一对一 AI 助教（原 `interactive-learning` / `code`）
- `practice-app/`：iPad 网页刷题系统（原 `shuati-code`）

## 本地多 Worktree 开发布局

本机采用 **Bare 仓库 + 多 Worktree** 结构进行并行开发，互不干扰：

```text
education_software/
├── .bare/            # 统一裸仓库（所有 worktree 共享对象库）
├── .git              # 指向 ./.bare
├── _local-data/      # 仓外本地数据（.env、完整题库、Release ZIP 等，软链接进各 worktree）
├── main/             # main 分支（集成与发布基准，保持干净）
├── wt-ai-tutor/      # dev/ai-tutor 分支（AI 助教开发工作区）
└── wt-practice/      # dev/practice-app 分支（刷题系统开发工作区）
```

常用命令：

```bash
# 查看所有 worktree
git worktree list

# 新建其他功能分支 worktree
git worktree add -b feat/<name> wt-<name> main

# 合并某个开发分支回 main（在 main/ 目录执行）
cd main && git merge dev/ai-tutor
```

## 子项目文档

- AI 助教：见 [ai-tutor/README.md](ai-tutor/README.md) 与 [ai-tutor/AGENTS.md](ai-tutor/AGENTS.md)
- 刷题系统：见 [practice-app/README.md](practice-app/README.md) 与 [practice-app/AGENTS.md](practice-app/AGENTS.md)
