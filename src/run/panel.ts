/* ============================================================
 * run/panel.ts - 本机运行面板（WebviewView）
 * ------------------------------------------------------------
 * 流程只有三步：编译当前 .slyz3 → 用 slyzhost 在本机跑 → 把输出流回放。
 *
 * 几个刻意的决定：
 *   1. 编译产物不落在工作区里，统一放扩展的 globalStorage。
 *      工作区是用户的项目，不该被一堆 .slyz 中间产物污染。
 *   2. 运行是本机进程，而不是"模拟"。指令语义来自
 *      src/kernel/slyzvm3.c，与裸机内核是同一份实现。
 *   3. 带 screen 块的应用会在无头宿主上跑到界面循环就停下（退出码 125）。
 *      面板会把这件事说清楚，而不是假装运行成功。
 * ============================================================ */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import {
  ChildProcessHandle,
  describeExitCode,
  execFileAsync,
  summarizeCompilerFailure,
  Toolchain
} from '../toolchain';

interface RunStateMessage {
  type: 'state';
  file: string;
  fileLabel: string;
  sourceLanguage: string;
  compiling: boolean;
  running: boolean;
  compiledPath: string;
  hint: string;
}

export class SlyzRunPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewId = 'slyzcormin.runner';

  private view: vscode.WebviewView | undefined;
  private sourcePath = '';
  private compiledPath = '';
  private handle: ChildProcessHandle | undefined;
  private compiling = false;
  private hint = '';

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly tools: Toolchain
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;

    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
    };
    view.webview.html = this.renderHtml(view.webview);

    view.webview.onDidReceiveMessage((message: unknown) => {
      if (typeof message !== 'object' || message === null) return;
      const record = message as Record<string, unknown>;
      const type = typeof record.type === 'string' ? record.type : '';
      void this.handleMessage(type, record);
    });

    view.onDidChangeVisibility(() => {
      if (view.visible) void this.pushState();
    });

    void this.pushState();
  }

  /* ============================================================
   * 对外接口（命令调用）
   * ============================================================ */

  /** 把某个文件设为待运行目标。命令面板触发时由 extension.ts 调用。 */
  setSource(uri: vscode.Uri | undefined): void {
    if (uri === undefined) {
      const active = vscode.window.activeTextEditor;
      if (active !== undefined) uri = active.document.uri;
    }
    if (uri === undefined || uri.scheme !== 'file') return;
    this.sourcePath = uri.fsPath;
    this.compiledPath = '';
    this.hint = '';
    void this.pushState();
  }

  async runFromCommand(uri?: vscode.Uri): Promise<void> {
    this.setSource(uri);
    await vscode.commands.executeCommand('slyzcormin.runner.focus');
    await this.run();
  }

  async compileFromCommand(uri?: vscode.Uri): Promise<void> {
    this.setSource(uri);
    await vscode.commands.executeCommand('slyzcormin.runner.focus');
    await this.compile();
  }

  /* ============================================================
   * 消息
   * ============================================================ */

  private async handleMessage(type: string, message: Record<string, unknown>): Promise<void> {
    switch (type) {
      case 'ready':
        await this.pushState();
        return;
      case 'pickFile':
        await this.pickFile();
        return;
      case 'compile':
        await this.compile();
        return;
      case 'run':
        await this.run();
        return;
      case 'stop':
        this.stop();
        return;
      case 'input': {
        const text = typeof message.text === 'string' ? message.text : '';
        this.handle?.writeLine(text);
        await this.emit('sys', text + '\n');
        return;
      }
      case 'clear':
        return;
      default:
        return;
    }
  }

  private async pickFile(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      title: '选择 SLYZ 源文件或已编译镜像',
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      filters: {
        'SLYZ 源文件': ['slyz3'],
        已编译镜像: ['slyz'],
        全部文件: ['*']
      }
    });
    if (picked === undefined || picked.length === 0) return;
    this.sourcePath = picked[0].fsPath;
    this.compiledPath = '';
    this.hint = '';
    await this.pushState();
  }

  /** 是否选中了已编译好的 .slyz 镜像（直接运行，跳过编译）。 */
  private isCompiledImage(filePath: string): boolean {
    return filePath.toLowerCase().endsWith('.slyz');
  }

  /* ============================================================
   * 编译
   * ============================================================ */

  private outputPath(): string {
    const storage = this.context.globalStorageUri.fsPath;
    const base = path.basename(this.sourcePath, path.extname(this.sourcePath));
    return path.join(storage, 'apps', `${base}.slyz`);
  }

  async compile(): Promise<boolean> {
    if (this.compiling) return false;

    if (this.sourcePath.length === 0) {
      this.setSource(undefined);
      if (this.sourcePath.length === 0) {
        await this.emit('err', '还没有选择文件。先打开一个 .slyz3，或点“选择文件”挑一个源码/镜像。');
        return false;
      }
    }

    /* 选中已经是 .slyz 时不该再编译：这个文件就是编译产物。
     * 直接点“运行”会走 run() 的镜像分支，只有单独点“仅编译”才会到这里。 */
    if (this.isCompiledImage(this.sourcePath)) {
      this.hint = '这是已编译镜像，无需编译';
      await this.emit(
        'sys',
        '当前选中的是已编译镜像（.slyz），点“运行”会直接执行它，不会重新编译。\n'
      );
      await this.pushState();
      return false;
    }

    const exe = this.tools.resolveCompiler();
    if (exe === undefined) {
      this.hint = '缺少 slyz3c';
      await this.emit('err', this.tools.describeMissingCompiler());
      await this.pushState();
      return false;
    }

    const language = this.sourcePath.toLowerCase().endsWith('.slyz3') ? 'slyz' : 'slyzcode';
    if (language === 'slyzcode') {
      this.hint = 'v2 源文件请用 slyzc 编译';
      await this.emit(
        'err',
        '这个面板只驱动 slyz3c（SLYZ v3）。\n' +
          '.slyzcode 是 v2 格式，需要用 slyzc 编译成 .slyz 之后才能运行。'
      );
      await this.pushState();
      return false;
    }

    const outPath = this.outputPath();
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });

    const extra = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<string[]>('run.extraArgs', [])
      .filter((item) => typeof item === 'string' && item.length > 0);

    this.compiling = true;
    this.hint = '正在编译…';
    await this.pushState();
    await this.emit('sys', `› slyz3c compile ${path.basename(this.sourcePath)} -o ${outPath}\n`);

    const started = Date.now();
    try {
      const result = await execFileAsync(
        exe,
        ['compile', this.sourcePath, '-o', outPath, ...extra],
        this.tools.resolveWorkRoot()
      );
      const elapsed = Date.now() - started;

      if (result.code !== 0) {
        this.compiledPath = '';
        this.hint = '编译失败';
        await this.emit('err', summarizeCompilerFailure(result) + '\n');
        await this.emit('err', `✗ 编译失败（${elapsed} ms）\n`);
        return false;
      }

      if (result.stderr.trim().length > 0) {
        await this.emit('sys', result.stderr.trim() + '\n');
      }
      this.compiledPath = outPath;
      this.hint = `编译成功（${elapsed} ms）`;
      await this.emit('sys', `✓ 编译成功，用时 ${elapsed} ms → ${path.basename(outPath)}\n`);
      return true;
    } catch (error) {
      this.hint = '编译器无法启动';
      const message = error instanceof Error ? error.message : String(error);
      await this.emit('err', `无法启动 slyz3c：${message}\n`);
      return false;
    } finally {
      this.compiling = false;
      await this.pushState();
    }
  }

  /* ============================================================
   * 运行
   * ============================================================ */

  async run(): Promise<void> {
    if (this.handle !== undefined) {
      await this.emit('err', '已有进程在运行，先停止它。\n');
      return;
    }

    /* 两条路：给源码就先编译，给 .slyz 就直接跑。
     * 用户手里常常已经有编好的镜像（比如 build/apps/*.slyz），
     * 强迫他绕回去找源文件是多余的。 */
    let imagePath = '';
    if (this.isCompiledImage(this.sourcePath)) {
      imagePath = this.sourcePath;
      await this.emit('sys', `› 直接运行已编译镜像 ${path.basename(imagePath)}\n`);
    } else {
      const ok = await this.compile();
      if (!ok) return;
      imagePath = this.compiledPath;
    }

    if (imagePath.length === 0) {
      await this.emit('err', '没有可运行的镜像。\n');
      return;
    }

    const exe = this.tools.resolveHostTool();
    if (exe === undefined) {
      this.hint = '缺少 slyzhost';
      await this.emit('err', this.tools.describeMissingHostTool());
      await this.pushState();
      return;
    }

    const module = this.tools.resolveFsModule();
    const workRoot = await this.ensureWorkRoot();
    const maxSteps = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<number>('run.maxSteps', 60000000);

    const args = ['run', '--file', imagePath, '--workroot', workRoot];
    if (Number.isFinite(maxSteps) && maxSteps > 0) {
      args.push('--max-steps', String(Math.floor(maxSteps)));
    }

    await this.emit('sys', `\n› slyzhost run ${path.basename(imagePath)}（工作目录 ${workRoot}）\n`);
    if (module !== undefined) {
      await this.emit('sys', `  文件系统模块：${path.basename(module)}\n`);
    }

    const handle = new ChildProcessHandle(exe, args, {
      cwd: workRoot,
      onStdout: (chunk) => {
        void this.emit('out', chunk);
      },
      onStderr: (chunk) => {
        void this.emit('err', chunk);
      },
      onError: (error) => {
        void this.emit('err', `启动失败：${error.message}\n`);
      }
    });

    this.handle = handle;
    this.hint = '运行中…';
    await this.pushState();

    const code = await handle.done;
    this.handle = undefined;
    this.hint = describeExitCode(code);

    const stream = code === 0 ? 'sys' : 'err';
    await this.emit(stream, `\n■ ${describeExitCode(code)}（退出码 ${code}）\n`);
    await this.pushState();
  }

  private stop(): void {
    if (this.handle === undefined) return;
    this.handle.endInput();
    this.handle.kill();
    this.hint = '已请求停止';
  }

  /**
   * 运行需要一个确定的根目录（对应 SaylterOS 里的 C:\）。
   *
   * 没有打开工作区时不能退到 process.cwd()：那是扩展宿主的工作目录，
   * 通常是 VS Code 的安装目录，往那儿写文件既没意义也可能没权限。
   * 改为在扩展的 globalStorage 下开一个专用目录，并确保它存在。
   */
  private async ensureWorkRoot(): Promise<string> {
    const configured = this.tools.resolveWorkRoot();
    if (configured !== undefined) return configured;

    const fallback = path.join(this.context.globalStorageUri.fsPath, 'workroot');
    await fs.promises.mkdir(fallback, { recursive: true });
    return fallback;
  }

  /* ============================================================
   * 与 Webview 通信
   * ============================================================ */

  private async emit(stream: 'out' | 'err' | 'sys', text: string): Promise<void> {
    if (text.length === 0) return;
    await this.view?.webview.postMessage({ type: 'output', stream, text });
  }

  private async pushState(): Promise<void> {
    if (this.view === undefined) return;

    const running = this.handle !== undefined;
    const label = this.sourcePath.length > 0 ? path.basename(this.sourcePath) : '（未选择文件）';

    let language = 'slyz';
    const lower = this.sourcePath.toLowerCase();
    if (lower.endsWith('.slyz')) language = 'image';
    else if (lower.endsWith('.slyzcode')) language = 'slyzcode';

    const message: RunStateMessage = {
      type: 'state',
      file: this.sourcePath,
      fileLabel: label,
      sourceLanguage: language,
      compiling: this.compiling,
      running,
      compiledPath: this.compiledPath,
      hint: this.hint
    };
    await this.view.webview.postMessage(message);
  }

  /* ============================================================
   * HTML
   * ============================================================ */

  private renderHtml(webview: vscode.Webview): string {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'run.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'run.js'));
    const nonce = createNonce();

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>本机运行</title>
</head>
<body>
  <div id="app">
    <header class="head">
      <div class="file-line">
        <span id="file-label" class="file-label">（未选择文件）</span>
        <button id="btn-pick" class="btn btn-small" type="button">选择文件</button>
      </div>
      <div class="action-line">
        <button id="btn-run" class="btn btn-primary" type="button">运行</button>
        <button id="btn-compile" class="btn" type="button">仅编译</button>
        <button id="btn-stop" class="btn btn-danger" type="button" disabled>停止</button>
        <button id="btn-clear" class="btn btn-ghost" type="button">清屏</button>
      </div>
      <div id="hint" class="hint"></div>
    </header>

    <main id="terminal" class="terminal"></main>

    <footer class="input-line">
      <span class="prompt">›</span>
      <input id="stdin" class="stdin" type="text" placeholder="输入内容并按回车送入运行中的应用（应用不读输入时无效）" autocomplete="off" spellcheck="false">
    </footer>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.stop();
    this.view = undefined;
  }
}

function createNonce(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += alphabet.charAt(Math.floor(Math.random() * alphabet.length));
  }
  return out;
}
