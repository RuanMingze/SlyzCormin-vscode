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
  /** slyz3c 的绝对路径。返回值用于诊断，找不到时由调用方报错。 */
  resolveCompiler(): string | undefined {
    const configured = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<string>('slyz3c.path', '')
      .trim();
    if (configured.length > 0 && fs.existsSync(configured)) return configured;

    const inWorkspace = firstExisting(workspaceCandidates(path.join('build', 'slyz3c.exe')));
    if (inWorkspace) return inWorkspace;

    return findOnPath(['slyz3c']);
  }

  resolveHostTool(): string | undefined {
    const configured = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<string>('slyzhost.path', '')
      .trim();
    if (configured.length > 0 && fs.existsSync(configured)) return configured;

    const inWorkspace = firstExisting(workspaceCandidates(path.join('build', 'slyzhost.exe')));
    if (inWorkspace) return inWorkspace;

    return findOnPath(['slyzhost']);
  }

  /** slyzfs2.slys。slyzhost 也会自己找同目录，这里主要给报错信息用。 */
  resolveFsModule(): string | undefined {
    const configured = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<string>('slyzfs.modulePath', '')
      .trim();
    if (configured.length > 0 && fs.existsSync(configured)) return configured;

    const inWorkspace = firstExisting(workspaceCandidates(path.join('build', 'slyzfs2.slys')));
    if (inWorkspace) return inWorkspace;

    const host = this.resolveHostTool();
    if (host) {
      const sibling = path.join(path.dirname(host), 'slyzfs2.slys');
      if (fs.existsSync(sibling)) return sibling;
    }
    return undefined;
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
    return [
      '找不到 slyz3c。请任选一种方式：',
      '  · 在 SaylterOS 仓库里跑 build.ps1 生成 build/slyz3c.exe；',
      '  · 在设置 slyzcormin.slyz3c.path 里填写它的绝对路径；',
      '  · 把 slyz3c 放进 PATH。'
    ].join('\n');
  }

  describeMissingHostTool(): string {
    return [
      '找不到 slyzhost。它负责读写 SlyzFS v2 卷并在本机运行应用：',
      '  · 在 SaylterOS 仓库里跑 build.ps1 生成 build/slyzhost.exe；',
      '  · 在设置 slyzcormin.slyzhost.path 里填写它的绝对路径；',
      '  · 把 slyzhost 放进 PATH。'
    ].join('\n');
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
