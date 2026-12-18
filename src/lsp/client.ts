/* ============================================================
 * lsp/client.ts - 连接 slyz3c lsp 的语言客户端
 * ------------------------------------------------------------
 * 编辑器侧不做任何语法判断：诊断、补全、悬停、跳转、符号、语义高亮、
 * 引用与重命名全部来自编译器本体的 lsp 服务端。这样编辑器与编译器
 * 永远不会各认一套语法。
 *
 * 服务端只支持 .slyz3（SLYZ v3）。.slyzcode 是 v2 的旧格式，编译器
 * 没有为它提供 lsp 子命令，这里也就不硬接——接了只会得到一堆假诊断。
 * ============================================================ */

import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  State,
  TransportKind
} from 'vscode-languageclient/node';

export const SLYZ_LANGUAGE_ID = 'slyz';

export class SlyzLanguageClient implements vscode.Disposable {
  private client: LanguageClient | undefined;
  private starting: Promise<void> | undefined;
  private readonly output: vscode.OutputChannel;

  constructor(
    private readonly resolveExecutable: () => string | undefined,
    private readonly describeMissing: string,
    private readonly describeActive: () => string
  ) {
    this.output = vscode.window.createOutputChannel('SlyzCormin 语言服务器');
  }

  private buildClient(exe: string): LanguageClient {
    const serverOptions: ServerOptions = {
      run: {
        command: exe,
        args: ['lsp'],
        transport: TransportKind.stdio
      },
      debug: {
        command: exe,
        args: ['lsp'],
        transport: TransportKind.stdio
      }
    };

    const clientOptions: LanguageClientOptions = {
      documentSelector: [{ scheme: 'file', language: SLYZ_LANGUAGE_ID }],
      outputChannel: this.output,
      synchronize: {
        /* 编辑器外被改动的文件也要通知服务端，否则诊断会停在旧版本。 */
        fileEvents: vscode.workspace.createFileSystemWatcher('**/*.slyz3')
      },
      markdown: {
        isTrusted: true
      }
    };

    const client = new LanguageClient(
      'slyzcormin',
      'SlyzCormin 语言服务器',
      serverOptions,
      clientOptions
    );

    client.onDidChangeState((event) => {
      if (event.newState === State.Running) {
        this.output.appendLine('[slyzcormin] 语言服务器已就绪');
      } else if (event.newState === State.Stopped) {
        this.output.appendLine('[slyzcormin] 语言服务器已停止');
      }
    });

    return client;
  }

  async start(): Promise<void> {
    if (this.client !== undefined) return;
    if (this.starting !== undefined) return this.starting;

    const enabled = vscode.workspace
      .getConfiguration('slyzcormin')
      .get<boolean>('languageServer.enable', true);
    if (!enabled) {
      this.output.appendLine('[slyzcormin] 设置里关闭了语言服务，跳过启动');
      return;
    }

    const exe = this.resolveExecutable();
    if (exe === undefined) {
      this.output.appendLine(this.describeMissing);
      /* 这里只记日志不弹窗：用户可能只是想用 SlyzFS 面板，
       * 工具没装齐不该在每次打开工作区时都吵一次。 */
      return;
    }

    this.starting = (async () => {
      const client = this.buildClient(exe);
      this.client = client;
      /* 先把"用的是哪一份工具"写进输出通道：诊断行为异常时，
       * 版本错配是最常见的原因，这行是第一现场。 */
      this.output.appendLine(`[slyzcormin] ${this.describeActive()}`);
      try {
        await client.start();
      } catch (error) {
        this.client = undefined;
        const message = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`[slyzcormin] 启动失败：${message}`);
        this.output.show(true);
        throw error;
      } finally {
        this.starting = undefined;
      }
    })();

    return this.starting;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async stop(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client === undefined) return;
    try {
      await client.stop();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[slyzcormin] 停止时出错：${message}`);
    }
  }

  showOutput(): void {
    this.output.show(true);
  }

  dispose(): void {
    void this.stop();
    this.output.dispose();
  }
}
