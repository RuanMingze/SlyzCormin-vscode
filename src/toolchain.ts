/* ============================================================
 * toolchain.ts - 外部工具的定位、调用与编译
 * ------------------------------------------------------------
 * 扩展本身不实现任何语法分析或文件系统逻辑，全部交给仓库里的两个
 * 可执行文件：
 *
 *   slyz3c  - 编译器 / 语言服务器（lsp 子命令走 stdio）
 *   slyzhost - 宿主后端（fs 子命令读写 SlyzFS v2，run 子命令跑 .slyz）
 *
 * 这一层只解决"它们在哪儿"和"怎么调用"，不掺业务判断。
 * 找不到工具时必须给出可操作的提示，而不是一句"命令失败"。
 * ============================================================ */

import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SpawnCallbacks {
  cwd?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onError?: (error: Error) => void;
}

/** 一个正在运行的子进程。面板需要能中断它、向它喂输入。 */
export class ChildProcessHandle {
  private readonly child: cp.ChildProcessWithoutNullStreams;
  private ended = false;

  readonly done: Promise<number>;

  constructor(exe: string, args: string[], callbacks: SpawnCallbacks) {
    this.child = cp.spawn(exe, args, {
      cwd: callbacks.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');

    this.child.stdout.on('data', (chunk: string) => {
      callbacks.onStdout?.(chunk);
    });
    this.child.stderr.on('data', (chunk: string) => {
      callbacks.onStderr?.(chunk);
    });
    this.child.on('error', (error) => {
      callbacks.onError?.(error);
    });

    this.done = new Promise<number>((resolve) => {
      this.child.on('close', (code) => {
        resolve(code ?? -1);
      });
    });
  }

  /** 往子进程的 stdin 写一行。用于交互式 SLYZ 应用的 input()。 */
  writeLine(text: string): void {
    if (this.ended) return;
    this.child.stdin.write(text.endsWith('\n') ? text : `${text}\n`);
  }

  /** 关闭 stdin。宿主会把"stdin 关闭"当成 Ctrl+D，正常收尾。 */
  endInput(): void {
    if (this.ended) return;
    this.ended = true;
    this.child.stdin.end();
  }

  kill(): void {
    if (this.child.killed) return;
    if (process.platform === 'win32' && this.child.pid !== undefined) {
      /* Windows 上杀进程树：只 kill 父进程会留下孤立的解释器。 */
      cp.execFile('taskkill', ['/pid', String(this.child.pid), '/T', '/F']);
      return;
    }
    this.child.kill('SIGTERM');
  }
}

function pathExtensions(): string[] {
  if (process.platform !== 'win32') return [''];
  const raw = process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM';
  return ['', ...raw.split(';').filter((item) => item.length > 0)];
}

function findOnPath(names: string[]): string | undefined {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((d) => d.length > 0);
  const exts = pathExtensions();

  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        } catch {
          /* 权限不足或路径失效的目录直接跳过，不值得中断查找。 */
        }
      }
    }
  }
  return undefined;
}

function workspaceCandidates(relativePath: string): string[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const out: string[] = [];
  for (const folder of folders) {
    if (folder.uri.scheme !== 'file') continue;
    out.push(path.join(folder.uri.fsPath, relativePath));
  }
  return out;
}

function firstExisting(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* 同上：单个候选查不了就跳过。 */
    }
  }
  return undefined;
}

export class Toolchain {
  constructor(private readonly extensionPath: string) {}

  /**
   * 扩展自带的工具目录。
   *
   * 当前只随包发布 Windows x64 版本：slyzhost 要把 .slys 裸机模块
   * 加载进本进程执行 x86-64 代码，其他平台没有对应产物。平台不符时
   * 返回 undefined，调用方会回退到工作区构建或 PATH。
   */
  private bundledDir(): string | undefined {
    if (process.platform !== 'win32' || process.arch !== 'x64') return undefined;
    const dir = path.join(this.extensionPath, 'bin', 'win32-x64');
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch {
      /* 目录存在但读不了（权限/被占用）时当作没有自带工具。 */
    }
    return undefined;
  }

  /** 是否随包带了工具链。面板用它决定要不要显示"需要先构建"的提示。 */
  hasBundledTools(): boolean {
    const dir = this.bundledDir();
    if (dir === undefined) return false;
    return fs.existsSync(path.join(dir, 'slyz3c.exe'));
  }

  /**
   * 判断当前工作区是不是 SaylterOS 源码主仓。
   *
   * 这个判定是整套查找逻辑的关键。使用环境里不可能预先存在
   * build/slyz3c.exe —— 新用户装的是一台干净的机器，只有扩展本身。
   * 所以"去工作区找构建产物"绝不能作为通用路径：只要用户的项目里
   * 恰好有个同名文件，就会静默用错版本。
   *
   * 这里用两个只有源码主仓才有的东西做双重确认：
   *   src/kernel/slyzvm3.c  虚拟机的真源
   *   build.ps1             整套构建脚本
   * 两个同时存在，才认为"这是开发编译器的那个人在自己的仓库里"。
   */
  private isSaylterRepoWorkspace(): boolean {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const folder of folders) {
      if (folder.uri.scheme !== 'file') continue;
      const root = folder.uri.fsPath;
      try {
        if (
          fs.existsSync(path.join(root, 'src', 'kernel', 'slyzvm3.c')) &&
          fs.existsSync(path.join(root, 'build.ps1'))
        ) {
          return true;
        }
      } catch {
        /* 路径读不了就跳过，不影响其他工作区文件夹判定。 */
      }
    }
    return false;
  }

  /**
   * 统一的查找顺序：
   *   1. 用户显式配置（他明确要用哪一份，尊重选择）
   *   2. SaylterOS 源码主仓的 build/（开发者刚编出来的那份）
   *   3. 扩展自带 bin/win32-x64（使用环境的唯一可靠来源）
   *   4. PATH（最后的兜底）
   *
   * 注意 2 带严格前提：必须确认是源码主仓。普通项目里哪怕有
   * build/slyz3c.exe 也不会被采用，避免版本错配这种最难查的问题。
   */
  private pick(
    configuredPath: string,
    buildName: string,
    pathNames: string[]
  ): string | undefined {
    const configured = configuredPath.trim();
    if (configured.length > 0 && fs.existsSync(configured)) return configured;

    if (this.isSaylterRepoWorkspace()) {
      const inRepo = firstExisting(workspaceCandidates(path.join('build', buildName)));
      if (inRepo !== undefined) return inRepo;
    }

    const bundled = this.bundledDir();
    if (bundled !== undefined) {
      const candidate = path.join(bundled, buildName);
      if (fs.existsSync(candidate)) return candidate;
    }

    return findOnPath(pathNames);
  }

  resolveCompiler(): string | undefined {
    return this.pick(
      vscode.workspace.getConfiguration('slyzcormin').get<string>('slyz3c.path', ''),
      'slyz3c.exe',
      ['slyz3c']
    );
  }

  resolveHostTool(): string | undefined {
    return this.pick(
      vscode.workspace.getConfiguration('slyzcormin').get<string>('slyzhost.path', ''),
      'slyzhost.exe',
      ['slyzhost']
    );
  }

  /**
   * slyzfs2.slys 必须和 slyzhost 配对使用：模块是宿主加载的文件系统本体，
   * 两者版本错配会直接导致卷挂载失败或解析出错误的目录结构。
   * 因此优先取"宿主工具同目录"的那一份，而不是各自独立地找。
   */
  resolveFsModule(): string | undefined {
    const configured = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<string>('slyzfs.modulePath', '')
      .trim();
    if (configured.length > 0 && fs.existsSync(configured)) return configured;

    const host = this.resolveHostTool();
    if (host !== undefined) {
      const sibling = path.join(path.dirname(host), 'slyzfs2.slys');
      if (fs.existsSync(sibling)) return sibling;
    }

    const bundled = this.bundledDir();
    if (bundled !== undefined) {
      const candidate = path.join(bundled, 'slyzfs2.slys');
      if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
  }

  /**
   * 一句话说明当前实际用的是哪一份工具链。
   * 写进语言服务器输出通道，排查"为什么诊断和同事不一样"时最先看这行。
   */
  describeActiveToolchain(): string {
    const compiler = this.resolveCompiler();
    if (compiler === undefined) return '工具链：未找到 slyz3c';
    if (compiler.startsWith(this.extensionPath)) {
      return `工具链：扩展自带（${compiler}）`;
    }
    return `工具链：外部（${compiler}）`;
  }

  /** 运行时的根目录：对应 SaylterOS 里的 C:\。 */
  resolveWorkRoot(): string | undefined {
    const configured = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<string>('run.workRoot', '')
      .trim();
    if (configured.length > 0) return configured;

    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0 && folders[0].uri.scheme === 'file') {
      return folders[0].uri.fsPath;
    }
    return undefined;
  }

  /** 收集"工具缺失"的完整说明，避免用户只看到一句失败。 */
  describeMissingCompiler(): string {
    const platform = `${process.platform}-${process.arch}`;
    const lines: string[] = ['找不到 slyz3c（SLYZ 编译器与语言服务器）。'];

    if (this.hasBundledTools()) {
      lines.push(
        '扩展自带的编译器本应位于 bin/win32-x64 下，但没能读到——',
        '可能是扩展目录权限异常，或文件被安全软件隔离。'
      );
    } else {
      lines.push(`本扩展只自带 win32-x64 版本的工具链，当前平台是 ${platform}。`);
    }

    lines.push(
      '可以任选一种方式补上：',
      '  · 在 SaylterOS 仓库里跑 build.ps1，然后把该仓库作为工作区打开；',
      '  · 在设置 slyzcormin.slyz3c.path 里填写绝对路径；',
      '  · 把 slyz3c 放进 PATH。'
    );
    return lines.join('\n');
  }

  describeMissingHostTool(): string {
    const platform = `${process.platform}-${process.arch}`;
    const lines: string[] = ['找不到 slyzhost（SlyzFS 读写与本机运行的后端）。'];

    if (this.hasBundledTools()) {
      lines.push(
        '扩展自带的 slyzhost 本应位于 bin/win32-x64 下，但没能读到——',
        '可能是扩展目录权限异常，或文件被安全软件隔离。'
      );
    } else {
      lines.push(`本扩展只自带 win32-x64 版本的工具链，当前平台是 ${platform}。`);
    }

    lines.push(
      '可以任选一种方式补上：',
      '  · 在 SaylterOS 仓库里跑 build.ps1，然后把该仓库作为工作区打开；',
      '  · 在设置 slyzcormin.slyzhost.path 里填写绝对路径；',
      '  · 把 slyzhost 放进 PATH。'
    );
    return lines.join('\n');
  }
}

/** 同步执行一次外部命令。用于短命令（编译、列目录），不适合长时间运行。 */
export function execFileAsync(exe: string, args: string[], cwd?: string): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    cp.execFile(
      exe,
      args,
      {
        cwd,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (error && typeof (error as NodeJS.ErrnoException).code === 'string') {
          /* 只有"进程根本起不来"才是异常；退出码非零属于正常业务结果。 */
          reject(error);
          return;
        }
        const code = error ? ((error as cp.ExecFileException).code ?? -1) : 0;
        resolve({
          code: typeof code === 'number' ? code : -1,
          stdout: stdout ?? '',
          stderr: stderr ?? ''
        });
      }
    );
  });
}

/** 从 slyz3c 的 stderr 里提取人类可读的编译错误。 */
export function summarizeCompilerFailure(result: ExecResult): string {
  const text = `${result.stderr}\n${result.stdout}`.trim();
  if (text.length === 0) {
    return `slyz3c 退出码 ${result.code}，没有输出任何诊断。`;
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.slice(0, 8).join('\n');
}

/** 应用运行退出码的语义，与 slyzhost run 的约定一致。 */
export function describeExitCode(code: number): string {
  switch (code) {
    case 0:
      return '正常结束';
    case 2:
      return '宿主参数或镜像有问题';
    case 3:
      return '运行时错误（详见上方诊断）';
    case 124:
      return '超过步数上限，可能有死循环';
    case 125:
      return '应用需要图形界面，已在无头宿主上停止';
    case 126:
      return '输出超过 8MB，已强制停止';
    default:
      return `应用自己返回了退出码 ${code}`;
  }
}
