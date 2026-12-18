# SlyzCormin

SaylterOS 的 SLYZ 语言支持与开发面板。这个扩展本身不含语言实现，它把工作交给
仓库里已有的两个可执行文件：

| 工具 | 作用 |
| --- | --- |
| `slyz3c` | SLYZ v3 编译器；`slyz3c lsp` 提供语言服务 |
| `slyzhost` | 宿主后端：`fs` 子命令读写 SlyzFS v2，`run` 子命令解释执行 `.slyz` |

`extensions/slyzfs2.slys` 是 SlyzFS v2 本体（由 `src/fs/slyzfs2.slyz3` 编译而来），
`slyzhost` 会把这份模块加载进自己的地址空间运行，因此开发机上看到的卷内容
与 SaylterOS 内核里完全一致。

## 功能

### 语言支持（`.slyz3`）

诊断、补全、悬停、跳转定义、文档符号、折叠、文档内高亮、选择范围、语义高亮、
引用查找、重命名、工作区符号——全部来自 `slyz3c lsp`，没有任何"编辑器自己猜"的
规则。改编译器就是改编辑器行为。

`.slyzcode`（SLYZ v2）只提供语法着色：v2 编译器没有 lsp 子命令，硬接只会得到
一堆假诊断。

### 面板一：SlyzFS 浏览器

- 打开磁盘镜像（`.img` / `.bin`）或读取物理盘
- 在 C: / R: / D: 三个卷之间切换，查看容量与占用
- 目录浏览、文件预览（文本直接显示，二进制提示大小）
- 导入 / 导出（二进制安全，走原字节）
- 新建目录、重命名、删除
- 从零格式化一块新镜像

所有对话框都是自绘的：不使用浏览器原生 `alert` / `confirm` / `prompt`。

### 面板二：本机运行

- 一键"编译 + 运行"当前 `.slyz3`
- 输出流式回放到面板，错误单独上色
- 支持向运行中的应用写入 stdin（交互式程序可用）
- 可随时停止；带死循环保护的步数上限
- 退出码有明确解释（正常结束 / 运行时错误 / 需要图形宿主 / 超步数）

带 `screen` 块的应用会在无头宿主上跑到界面循环就停下，退出码 125，面板会说明
"界面效果请到 SaylterOS 桌面里验证"，而不是假装运行成功。

## 前置条件

1. 在 SaylterOS 仓库里跑一次 `build.ps1`，得到：
   - `build/slyz3c.exe`
   - `build/slyzhost.exe`
   - `build/slyzfs2.slys`
2. 三者与工作区在同一棵树里时，扩展会自动找到它们；否则用下面的设置项指定。

## 设置

| 设置项 | 说明 |
| --- | --- |
| `slyzcormin.slyz3c.path` | `slyz3c` 的绝对路径 |
| `slyzcormin.slyzhost.path` | `slyzhost` 的绝对路径 |
| `slyzcormin.slyzfs.modulePath` | `slyzfs2.slys` 的绝对路径 |
| `slyzcormin.languageServer.enable` | 是否启动语言服务 |
| `slyzcormin.run.workRoot` | 运行时应用的根目录（对应 `C:\`），默认工作区根 |
| `slyzcormin.run.maxSteps` | 单次运行的虚拟机步数上限 |
| `slyzcormin.run.extraArgs` | 编译时附加参数，例如 `--icon` |
| `slyzcormin.fs.defaultVolume` | 打开镜像时默认卷 |

## 命令

- `SlyzCormin: 编译当前 SLYZ 文件`
- `SlyzCormin: 编译并在本机运行`
- `SlyzCormin: 重启语言服务器`
- `SlyzCormin: 显示语言服务器输出`
- `SlyzCormin: 刷新 SlyzFS 卷`（SlyzFS 面板标题栏）

## 从源码构建

```bash
pnpm install
pnpm run compile      # 产出 dist/extension.js
pnpm run typecheck    # 类型检查
pnpm run package      # 产出 .vsix
```

`media/` 下的 `fs.js` / `run.js` 是 Webview 脚本，不参与打包，保持原样便于调试。

## 许可证

MIT
