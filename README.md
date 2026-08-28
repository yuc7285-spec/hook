# Claude Code 交付验收 Stop Hook

一个 Claude Code 的 **Stop hook**：在 Claude 准备结束本轮时做「交付验收」，防止它改了代码/配置却没跑验证就收工。

## 它做什么

Claude 每次准备结束（Stop）时，本 hook 检查本轮 transcript：

- 如果本轮**修改了代码/配置/文件**（`Edit` / `Write` / `NotebookEdit`，或 `git add/commit`、`cp/mv/rm/touch/mkdir`、`npm install`、`sed -i` 等改动文件的命令）
- 且**没有运行并说明验证结果**（测试 / lint / typecheck / 功能验证 / TODO 检查）

就**拦截结束（exit 2）**，把提示反馈给 Claude，让它继续完成验证后再收工。

## 判定细节

**「已验证」满足其一即可放行：**

- 最终回复里**说明了验证结果**（如「测试通过 / 测试失败 / lint clean / 类型检查通过 / 无 TODO」等）
- 本轮**跑过验证命令**（`npm test` / `pytest` / `go test` / `cargo test` / `eslint` / `tsc` / `npm run typecheck` / `mypy` / `grep -r TODO` 等），且结果没有明显失败

**失败检测**：结合「正文失败标记」（`N failed` / `FAILED` / `Traceback` / `✖` 等）和「退出码」（Bash 非零退出时结果以 `Exit code N` 开头）。其中 `grep/rg/git grep` 搜索 TODO 时的 `exit 1` 视为「没匹配 = 成功」。

**防死循环**：每个 turn 最多拦截一次（`stop_hook_active`）；第二次触发即便仍无验证也放行，并输出告警，避免无限循环。

## 依赖

- [Node.js](https://nodejs.org/)（v18+，只用内置 `fs` / `path`，无第三方依赖）
- Windows 上建议用 Git Bash（配置里 `shell: "bash"`）；macOS / Linux 直接用默认 shell

## 安装

### 方式一：项目级（只对某个项目生效）

1. 把 `hooks/delivery-acceptance.js` 复制到项目的 `.claude/hooks/` 下
2. 在项目的 `.claude/settings.json` 里加入 [settings.example.json](settings.example.json) 的 `hooks` 段，并把路径改成你的实际路径

### 方式二：全局（所有项目生效）

1. 把脚本放到 `~/.claude/hooks/delivery-acceptance.js`
2. 在 `~/.claude/settings.json` 里加入 `hooks` 段

示例（Windows，`你的用户名` 改成实际值）：

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"C:/Users/你的用户名/.claude/hooks/delivery-acceptance.js\"",
            "shell": "bash",
            "timeout": 30,
            "statusMessage": "交付验收检查中…"
          }
        ]
      }
    ]
  }
}
```

macOS / Linux 把路径改成 `node "/Users/你/.claude/hooks/delivery-acceptance.js"` 即可。

改完配置后，在 Claude Code 里输入 `/hooks`（触发重载）或重启会话即可生效。

## 临时关闭

两种方式，任一命中即跳过验收：

- 环境变量：`CLAUDE_SKIP_DELIVERY_HOOK=1`
- 项目根目录放一个空文件：`.claude/no-verify`

## 工作原理

hook 从 stdin 读取 JSON（含 `transcript_path`、`stop_hook_active`、`cwd`），解析本轮 transcript，判断是否「改了没验证」，据此返回 `exit 0`（放行）或 `exit 2`（拦截）。

## 目录结构

```
delivery-hook/
├── hooks/
│   └── delivery-acceptance.js   # hook 脚本
├── settings.example.json        # 配置示例
└── README.md
```

## License

MIT
