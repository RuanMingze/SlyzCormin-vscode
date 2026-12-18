/* ============================================================
 * fs/panel.ts - SlyzFS 浏览器面板（WebviewView）
 * ------------------------------------------------------------
 * 这个面板只做一件事：把 SlyzFS v2 卷的真实内容呈现出来，并且让人
 * 能像资源管理器一样操作它。所有文件操作都通过 slyzhost 的 fs 子命令
 * 完成，扩展自身不解析任何磁盘结构。
 *
 * 之所以需要 slyzhost 而不是直接读镜像：
 *   SlyzFS v2 是带日志的 NTFS 风格文件系统，挂载要重放日志、重建位图，
 *   这些逻辑只在 slyzfs2.slyz3 里。slyzhost 负责把那个 .slys 模块加载
 *   起来，这里只按 SFS_OP 的语义调用。
 *
 * 面板内的所有对话框（新建、重命名、删除确认、格式化确认）都由
 * Webview 自己实现，不使用浏览器原生 alert/confirm/prompt。
 * ============================================================ */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { execFileAsync, Toolchain } from '../toolchain';

const PREVIEW_LIMIT = 1024 * 1024;

interface VolumeSummary {
  drive: number;
  letter: string;
  role: string;
  mounted: boolean;
  base_lba?: number;
  sectors?: number;
  clusters?: number;
  cluster_bytes?: number;
  total_bytes?: number;
  used_bytes?: number;
  free_bytes?: number;
}

interface FsEntryInfo {
  name: string;
  type: string;
  size: number;
  start_lba: number;
  mode: number;
  mode_text: string;
  uid: number;
  gid: number;
  created: number;
  modified: number;
  protected: boolean;
}

interface PanelState {
  phase: 'noimage' | 'loading' | 'ready' | 'error';
  imagePath: string;
  imageName: string;
  writable: boolean;
  volume: string;
  volumes: VolumeSummary[];
  volumeInfo: VolumeSummary | undefined;
  currentPath: string;
  entries: FsEntryInfo[];
  message: string;
}

export class SlyzFsPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewId = 'slyzcormin.fsBrowser';

  private view: vscode.WebviewView | undefined;
  private imagePath = '';
  private volume = 'C';
  private currentPath = '';
  private volumes: VolumeSummary[] = [];
  private entries: FsEntryInfo[] = [];
  private busy = false;
  private lastError = '';
  private lastImageWritable = true;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly tools: Toolchain
  ) {
    const configured = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<string>('fs.defaultVolume', 'C');
    if (configured === 'C' || configured === 'R' || configured === 'D') {
      this.volume = configured;
    }
  }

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
      if (view.visible) void this.refresh();
    });

    void this.refresh();
  }

  /* ============================================================
   * 消息分发
   * ============================================================ */

  private async handleMessage(type: string, message: Record<string, unknown>): Promise<void> {
    try {
      switch (type) {
        case 'ready':
          await this.refresh();
          return;
        case 'pickImage':
          await this.pickImage();
          return;
        case 'createImage':
          await this.createImage();
          return;
        case 'closeImage':
          this.imagePath = '';
          this.currentPath = '';
          this.volumes = [];
          this.entries = [];
          this.lastError = '';
          await this.refresh();
          return;
        case 'selectVolume': {
          const letter = typeof message.volume === 'string' ? message.volume : 'C';
          this.volume = letter;
          this.currentPath = '';
          await this.refresh();
          return;
        }
        case 'navigate': {
          const target = typeof message.path === 'string' ? message.path : '';
          this.currentPath = target;
          await this.refresh();
          return;
        }
        case 'up': {
          this.currentPath = SlyzFsPanel.parentPath(this.currentPath);
          await this.refresh();
          return;
        }
        case 'refresh':
          await this.refresh();
          return;
        case 'preview':
          await this.preview(typeof message.path === 'string' ? message.path : '');
          return;
        case 'mkdir':
          await this.makeDirectory(typeof message.name === 'string' ? message.name : '');
          return;
        case 'import':
          await this.importFile();
          return;
        case 'export':
          await this.exportFile(typeof message.path === 'string' ? message.path : '');
          return;
        case 'remove':
          await this.removeEntry(
            typeof message.path === 'string' ? message.path : '',
            message.isDirectory === true
          );
          return;
        case 'rename':
          await this.renameEntry(
            typeof message.path === 'string' ? message.path : '',
            typeof message.to === 'string' ? message.to : ''
          );
          return;
        case 'format':
          await this.formatImage();
          return;
        case 'copyPath': {
          const value = typeof message.path === 'string' ? message.path : '';
          await vscode.env.clipboard.writeText(value);
          this.toast('info', `已复制 ${value}`);
          return;
        }
        default:
          return;
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      this.lastError = text;
      this.toast('error', text);
      await this.post({
        type: 'busy',
        on: false
      });
    }
  }

  /* ============================================================
   * 后端调用
   * ============================================================ */

  private requireHost(): string {
    const host = this.tools.resolveHostTool();
    if (host === undefined) throw new Error(this.tools.describeMissingHostTool());
    return host;
  }

  private baseArgs(): string[] {
    const args: string[] = ['fs'];
    if (this.imagePath.length > 0) {
      args.push('--image', this.imagePath);
    }
    const module = this.tools.resolveFsModule();
    if (module !== undefined) {
      args.push('--module', module);
    }
    return args;
  }

  private async runFs(extra: string[]): Promise<Record<string, unknown>> {
    const host = this.requireHost();
    const args = [...this.baseArgs(), ...extra];
    const cwd = this.tools.resolveWorkRoot();

    const result = await execFileAsync(host, args, cwd);
    const text = result.stdout.trim();
    if (text.length === 0) {
      throw new Error(
        `slyzhost 没有输出（退出码 ${result.code}）。${result.stderr.trim()}`
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`slyzhost 返回了无法解析的内容：${text.slice(0, 400)}`);
    }

    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('slyzhost 返回的不是 JSON 对象');
    }

    const record = parsed as Record<string, unknown>;
    if (record.ok !== true) {
      const reason = typeof record.error === 'string' ? record.error : '未知错误';
      throw new Error(reason);
    }
    return record;
  }

  /* ============================================================
   * 状态与渲染
   * ============================================================ */

  private snapshot(): PanelState {
    const info = this.volumes.find((item) => item.letter === this.volume);
    return {
      phase: this.imagePath.length === 0 ? 'noimage' : this.lastError ? 'error' : 'ready',
      imagePath: this.imagePath,
      imageName: this.imagePath.length > 0 ? path.basename(this.imagePath) : '',
      writable: this.lastImageWritable,
      volume: this.volume,
      volumes: this.volumes,
      volumeInfo: info,
      currentPath: this.currentPath,
      entries: this.entries,
      message: this.lastError
    };
  }

  private async post(message: Record<string, unknown>): Promise<void> {
    await this.view?.webview.postMessage(message);
  }

  private toast(kind: 'info' | 'error' | 'success', text: string): void {
    void this.post({ type: 'toast', kind, text });
  }

  private async setBusy(on: boolean, text: string): Promise<void> {
    this.busy = on;
    await this.post({ type: 'busy', on, text });
  }

  async refresh(): Promise<void> {
    if (this.view === undefined) return;

    if (this.imagePath.length === 0) {
      this.lastError = '';
      await this.post({ type: 'state', state: this.snapshot() });
      return;
    }

    if (this.busy) return;
    await this.setBusy(true, '正在读取卷…');

    try {
      const volumesResult = await this.runFs(['volumes']);
      this.volumes = SlyzFsPanel.readVolumes(volumesResult);

      const disk = volumesResult.disk;
      if (typeof disk === 'object' && disk !== null) {
        const writable = (disk as Record<string, unknown>).writable;
        this.lastImageWritable = writable !== false;
      }

      const current = this.volumes.find((item) => item.letter === this.volume);
      if (current === undefined || !current.mounted) {
        const fallback = this.volumes.find((item) => item.mounted);
        if (fallback !== undefined) {
          this.volume = fallback.letter;
          this.currentPath = '';
        }
      }

      this.entries = await this.listPath(this.currentPath);
      this.lastError = '';
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.entries = [];
    } finally {
      await this.setBusy(false, '');
      await this.post({ type: 'state', state: this.snapshot() });
    }
  }

  private async listPath(target: string): Promise<FsEntryInfo[]> {
    const result = await this.runFs([
      'list',
      '--volume',
      this.volume,
      '--path',
      target
    ]);
    return SlyzFsPanel.readEntries(result);
  }

  private static readVolumes(payload: Record<string, unknown>): VolumeSummary[] {
    const raw = payload.volumes;
    if (!Array.isArray(raw)) return [];
    const out: VolumeSummary[] = [];
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as Record<string, unknown>;
      out.push({
        drive: typeof record.drive === 'number' ? record.drive : 0,
        letter: typeof record.letter === 'string' ? record.letter : '?',
        role: typeof record.role === 'string' ? record.role : '',
        mounted: record.mounted === true,
        base_lba: typeof record.base_lba === 'number' ? record.base_lba : undefined,
        sectors: typeof record.sectors === 'number' ? record.sectors : undefined,
        clusters: typeof record.clusters === 'number' ? record.clusters : undefined,
        cluster_bytes:
          typeof record.cluster_bytes === 'number' ? record.cluster_bytes : undefined,
        total_bytes: typeof record.total_bytes === 'number' ? record.total_bytes : undefined,
        used_bytes: typeof record.used_bytes === 'number' ? record.used_bytes : undefined,
        free_bytes: typeof record.free_bytes === 'number' ? record.free_bytes : undefined
      });
    }
    return out;
  }

  private static readEntries(payload: Record<string, unknown>): FsEntryInfo[] {
    const raw = payload.entries;
    if (!Array.isArray(raw)) return [];
    const out: FsEntryInfo[] = [];
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as Record<string, unknown>;
      out.push({
        name: typeof record.name === 'string' ? record.name : '',
        type: typeof record.type === 'string' ? record.type : 'file',
        size: typeof record.size === 'number' ? record.size : 0,
        start_lba: typeof record.start_lba === 'number' ? record.start_lba : 0,
        mode: typeof record.mode === 'number' ? record.mode : 0,
        mode_text: typeof record.mode_text === 'string' ? record.mode_text : '0000',
        uid: typeof record.uid === 'number' ? record.uid : 0,
        gid: typeof record.gid === 'number' ? record.gid : 0,
        created: typeof record.created === 'number' ? record.created : 0,
        modified: typeof record.modified === 'number' ? record.modified : 0,
        protected: record.protected === true
      });
    }
    return out;
  }

  private static parentPath(current: string): string {
    if (current.length === 0) return '';
    const index = current.lastIndexOf('\\');
    if (index < 0) return '';
    return current.slice(0, index);
  }

  private static joinPath(parent: string, name: string): string {
    return parent.length === 0 ? name : `${parent}\\${name}`;
  }

  /* ============================================================
   * 具体操作
   * ============================================================ */

  private async pickImage(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      title: '选择 SlyzFS v2 磁盘镜像',
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      filters: {
        磁盘镜像: ['img', 'bin', 'vhd', 'raw'],
        全部文件: ['*']
      }
    });
    if (picked === undefined || picked.length === 0) return;

    this.imagePath = picked[0].fsPath;
    this.currentPath = '';
    this.lastError = '';
    await this.refresh();
  }

  private async preview(target: string): Promise<void> {
    if (target.length === 0 || this.busy) return;
    await this.setBusy(true, '正在读取文件…');

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'slyzcormin-'));
    const tempFile = path.join(tempDir, 'preview.bin');

    try {
      const host = this.requireHost();
      const args = [
        ...this.baseArgs(),
        'read',
        '--volume',
        this.volume,
        '--path',
        target,
        '--out',
        tempFile,
        '--max',
        String(PREVIEW_LIMIT)
      ];
      const result = await execFileAsync(host, args, this.tools.resolveWorkRoot());
      const text = result.stdout.trim();
      if (text.length > 0) {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.ok !== true) {
          throw new Error(typeof parsed.error === 'string' ? parsed.error : '读取失败');
        }
      }

      const buffer = await fs.promises.readFile(tempFile);
      const binary = SlyzFsPanel.looksBinary(buffer);
      const clipped = buffer.length >= PREVIEW_LIMIT;

      await this.post({
        type: 'preview',
        path: target,
        binary,
        clipped,
        size: buffer.length,
        text: binary ? '' : buffer.toString('utf8')
      });
    } finally {
      await fs.promises.rm(tempFile, { force: true });
      await fs.promises.rm(tempDir, { recursive: true, force: true });
      await this.setBusy(false, '');
    }
  }

  private static looksBinary(buffer: Buffer): boolean {
    const probe = Math.min(buffer.length, 4096);
    for (let i = 0; i < probe; i++) {
      const byte = buffer[i];
      if (byte === 0) return true;
    }
    return false;
  }

  private async makeDirectory(name: string): Promise<void> {
    const trimmed = name.trim();
    if (trimmed.length === 0) throw new Error('目录名不能为空');
    if (trimmed.includes('\\') || trimmed.includes('/')) {
      throw new Error('目录名不能包含路径分隔符');
    }

    await this.setBusy(true, '正在创建目录…');
    try {
      const target = SlyzFsPanel.joinPath(this.currentPath, trimmed);
      await this.runFs(['mkdir', '--volume', this.volume, '--path', target]);
      this.toast('success', `已创建 ${target}`);
    } finally {
      await this.setBusy(false, '');
    }
    await this.refresh();
  }

  private async importFile(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      title: '选择要导入到当前目录的文件',
      canSelectMany: true,
      canSelectFiles: true,
      canSelectFolders: false
    });
    if (picked === undefined || picked.length === 0) return;

    await this.setBusy(true, '正在导入…');
    let imported = 0;
    try {
      for (const uri of picked) {
        const name = path.basename(uri.fsPath);
        const target = SlyzFsPanel.joinPath(this.currentPath, name);
        await this.runFs([
          'write',
          '--volume',
          this.volume,
          '--path',
          target,
          '--src',
          uri.fsPath
        ]);
        imported++;
      }
      this.toast('success', `已导入 ${imported} 个文件`);
    } finally {
      await this.setBusy(false, '');
    }
    await this.refresh();
  }

  private async exportFile(target: string): Promise<void> {
    if (target.length === 0) return;

    const suggested = path.basename(target.replace(/\\/g, '/'));
    const destination = await vscode.window.showSaveDialog({
      title: '导出到本地',
      saveLabel: '导出',
      defaultUri: vscode.Uri.file(
        path.join(this.tools.resolveWorkRoot() ?? os.homedir(), suggested)
      )
    });
    if (destination === undefined) return;

    await this.setBusy(true, '正在导出…');
    try {
      await this.runFs([
        'read',
        '--volume',
        this.volume,
        '--path',
        target,
        '--out',
        destination.fsPath
      ]);
      this.toast('success', `已导出到 ${destination.fsPath}`);
    } finally {
      await this.setBusy(false, '');
    }
  }

  private async removeEntry(target: string, isDirectory: boolean): Promise<void> {
    if (target.length === 0) return;

    await this.setBusy(true, '正在删除…');
    try {
      await this.runFs([
        isDirectory ? 'rmdir' : 'remove',
        '--volume',
        this.volume,
        '--path',
        target
      ]);
      this.toast('success', `已删除 ${target}`);
    } finally {
      await this.setBusy(false, '');
    }
    await this.refresh();
  }

  private async renameEntry(target: string, nextName: string): Promise<void> {
    const trimmed = nextName.trim();
    if (target.length === 0 || trimmed.length === 0) return;
    if (trimmed.includes('\\') || trimmed.includes('/')) {
      throw new Error('新名字不能包含路径分隔符');
    }

    const parent = SlyzFsPanel.parentPath(target);
    const destination = SlyzFsPanel.joinPath(parent, trimmed);

    await this.setBusy(true, '正在重命名…');
    try {
      await this.runFs([
        'rename',
        '--volume',
        this.volume,
        '--path',
        target,
        '--to',
        destination
      ]);
      this.toast('success', `已重命名为 ${trimmed}`);
    } finally {
      await this.setBusy(false, '');
    }
    await this.refresh();
  }

  private async formatImage(): Promise<void> {
    if (this.imagePath.length === 0) return;

    await this.setBusy(true, '正在格式化，这会重建分区表并清空三个卷…');
    try {
      await this.runFs(['format', '--yes', '--sectors', '65536']);
      this.currentPath = '';
      this.volume = 'C';
      this.toast('success', '已重建为全新的 SlyzFS v2 磁盘');
    } finally {
      await this.setBusy(false, '');
    }
    await this.refresh();
  }

  /**
   * 从零创建一块磁盘镜像。
   *
   * 这是新用户的第一条路径：他机器上没有任何 SaylterOS 镜像，
   * 光靠"打开镜像"永远进不去面板。这里让他选一个路径，直接生成
   * 32MB 的镜像并格式化出 C/R/D 三个卷。
   *
   * 32MB 是 SlyzFS v2 的实用下限：一个卷要容纳 4MB 环形日志加 MFT，
   * 再被分区表切成三份，小于这个数会在格式化阶段失败。
   */
  private async createImage(): Promise<void> {
    const suggestedDir = this.tools.resolveWorkRoot() ?? os.homedir();
    const destination = await vscode.window.showSaveDialog({
      title: '新建 SlyzFS v2 磁盘镜像',
      saveLabel: '创建',
      defaultUri: vscode.Uri.file(path.join(suggestedDir, 'slyzfs.img')),
      filters: {
        磁盘镜像: ['img']
      }
    });
    if (destination === undefined) return;

    const target = destination.fsPath;
    const previous = this.imagePath;

    await this.setBusy(true, '正在创建并格式化镜像…');
    try {
      /* runFs 依赖 this.imagePath 拼参数，这里临时切到目标路径；
       * 失败则回滚，避免面板停在一个不存在的镜像上。 */
      this.imagePath = target;
      try {
        await this.runFs(['format', '--yes', '--sectors', '65536']);
      } catch (error) {
        this.imagePath = previous;
        throw error;
      }

      this.currentPath = '';
      this.volume = 'C';
      this.lastError = '';
      this.toast('success', `已创建 ${path.basename(target)}：32MB，C/R/D 三个卷就绪`);
    } finally {
      await this.setBusy(false, '');
    }
    await this.refresh();
  }

  /* ============================================================
   * HTML
   * ============================================================ */

  private renderHtml(webview: vscode.Webview): string {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'fs.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'fs.js'));
    const nonce = createNonce();

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${styleUri}">
<title>SlyzFS 浏览器</title>
</head>
<body>
  <div id="app">
    <header class="toolbar">
      <div class="disk-line">
        <span id="disk-name" class="disk-name">未打开镜像</span>
        <button id="btn-pick" class="btn btn-small" type="button" title="打开已有磁盘镜像">打开</button>
        <button id="btn-create" class="btn btn-small" type="button" title="新建一块 32MB 的 SlyzFS v2 磁盘">新建</button>
        <button id="btn-close" class="btn btn-small btn-ghost" type="button" title="关闭当前镜像">关闭</button>
      </div>
      <div id="volume-tabs" class="volume-tabs" role="tablist"></div>
      <div class="path-line">
        <button id="btn-up" class="btn btn-icon" type="button" title="上一层">↑</button>
        <span id="path" class="path">\</span>
        <button id="btn-refresh" class="btn btn-icon" type="button" title="刷新">⟳</button>
      </div>
    </header>

    <div id="usage" class="usage hidden">
      <div class="usage-bar"><div id="usage-fill" class="usage-fill"></div></div>
      <div id="usage-text" class="usage-text"></div>
    </div>

    <main id="list" class="list" tabindex="0"></main>
    <div id="empty" class="empty hidden"></div>

    <section id="preview" class="preview closed">
      <div class="preview-head">
        <span id="preview-title" class="preview-title">预览</span>
        <div class="preview-actions">
          <button id="btn-export" class="btn btn-small" type="button">导出</button>
          <button id="btn-preview-close" class="btn btn-icon" type="button" title="关闭预览">✕</button>
        </div>
      </div>
      <pre id="preview-body" class="preview-body"></pre>
    </section>

    <footer class="actions">
      <button id="btn-mkdir" class="btn" type="button">新建目录</button>
      <button id="btn-import" class="btn" type="button">导入文件</button>
      <button id="btn-format" class="btn btn-danger" type="button">格式化磁盘</button>
    </footer>
  </div>

  <div id="overlay" class="overlay hidden">
    <div class="dialog" role="dialog" aria-modal="true">
      <h2 id="dialog-title" class="dialog-title">标题</h2>
      <p id="dialog-message" class="dialog-message"></p>
      <input id="dialog-input" class="dialog-input hidden" type="text" autocomplete="off">
      <div class="dialog-actions">
        <button id="dialog-cancel" class="btn btn-ghost" type="button">取消</button>
        <button id="dialog-ok" class="btn" type="button">确定</button>
      </div>
    </div>
  </div>

  <div id="toasts" class="toasts"></div>
  <div id="busy" class="busy hidden"><span class="spinner"></span><span id="busy-text">处理中…</span></div>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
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
