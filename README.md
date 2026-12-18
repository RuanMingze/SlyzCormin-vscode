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

## 开箱即用

扩展自带 `bin/win32-x64/` 下的完整工具链（约 740 KB）：

| 文件 | 作用 |
| --- | --- |
| `slyz3c.exe` | 编译器 + 语言服务器 |
| `slyzhost.exe` | SlyzFS 读写与本机运行后端 |
| `slyzfs2.slys` | SlyzFS v2 文件系统本体（Slyz 语言编译出的裸机模块） |

装上就能用：不需要 clone SaylterOS，不需要装 MSYS2，也不需要跑任何构建脚本。
第一次打开 SlyzFS 面板时点「新建」，直接生成一块 32MB 的磁盘（C/R/D 三个卷就绪），
马上就能浏览和读写。

工具查找顺序：

1. 设置项（`slyzcormin.slyz3c.path` 等，显式指定优先）
2. **SaylterOS 源码主仓**的 `build/` —— 只有打开的确实是主仓时才生效
   （同时存在 `src/kernel/slyzvm3.c` 与 `build.ps1`），普通项目里的同名文件不会被采用
3. 自带的 `bin/win32-x64/`
4. `PATH`

第 2 条是给改编译器的人准备的：把 SaylterOS 仓库作为工作区打开，就会自动用你刚编出来的
那份，不用手填路径。

平台说明：当前只随包发布 Windows x64 产物。`slyzhost` 需要把 `.slys` 裸机模块加载进本
进程执行 x86-64 代码，其他平台没有对应实现，此时会回退到工作区构建或 PATH。

## 设置

| 设置项 | 说明 |
| --- | --- |
| `slyzcormin.slyz3c.path` | 覆盖自带的 `slyz3c` |
| `slyzcormin.slyzhost.path` | 覆盖自带的 `slyzhost` |
| `slyzcormin.slyzfs.modulePath` | 覆盖自带的 `slyzfs2.slys` |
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
node scripts/bundle-tools.mjs --repo <SaylterOS 路径>   # 把工具链复制进 bin/
pnpm run typecheck                                     # 类型检查
pnpm run package                                       # 产出 win32-x64 的 .vsix
```

`bundle-tools.mjs` 会对复制进来的二进制做**能力探测**：`slyz3c` 必须认识 `lsp` 子命令，
`slyzhost` 必须报告自己是 SlyzFS v2。任何一项不过就拒绝打包——这条检查是被真事故逼出来
的：`build/` 里曾经躺着一个 LSP 实现之前的旧编译器，名字对、体积也正常，装进包里却让
语言服务完全无法启动。

`media/` 下的 `fs.js` / `run.js` 是 Webview 脚本，不参与打包，保持原样便于调试。

后端契约测试（需要 SaylterOS 的构建产物）：

```bash
node scripts/smoke.mjs --repo <SaylterOS 路径>
```

## 许可证

MIT
