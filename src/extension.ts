/* ============================================================
 * extension.ts - SlyzCormin 扩展的激活入口
 * ------------------------------------------------------------
 * 这个扩展本身不含任何语言实现，它只做三件编排：
 *
 *   1. 把 .slyz3 交给 slyz3c lsp（实时诊断 / 补全 / 跳转 / 重构）；
 *   2. 把 SlyzFS v2 的磁盘操作交给 slyzhost fs（加载 slyzfs2.slys 模块）；
 *   3. 把「编译 + 本机运行」串成一条链路，输出回放到面板。
 *
 * 这样的分层意味着：编译器或文件系统改了什么，扩展不需要跟着改。
 * 需要改的时候，改的是仓库里的真源，而不是这里。
 * ============================================================ */

import * as vscode from 'vscode';

import { SlyzFsPanel } from './fs/panel';
import { SlyzLanguageClient } from './lsp/client';
import { SlyzRunPanel } from './run/panel';
import { Toolchain } from './toolchain';

export function activate(context: vscode.ExtensionContext): void {
  const tools = new Toolchain(context.extensionPath);

  const fsPanel = new SlyzFsPanel(context, tools);
  const runPanel = new SlyzRunPanel(context, tools);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SlyzFsPanel.viewId, fsPanel, {
      webviewOptions: { retainContextWhenHidden: false }
    }),
    vscode.window.registerWebviewViewProvider(SlyzRunPanel.viewId, runPanel, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  const languageClient = new SlyzLanguageClient(
    () => tools.resolveCompiler(),
    tools.describeMissingCompiler(),
    () => tools.describeActiveToolchain()
  );
  context.subscriptions.push(languageClient);

  /* 语言服务只在当前工作区确实存在 SLYZ 源文件时才启动，
   * 避免在一个无关项目里也拉起一个进程。 */
  const hasSlyzSource = vscode.workspace.textDocuments.some(
    (doc) => doc.languageId === 'slyz'
  );
  if (hasSlyzSource || vscode.workspace.workspaceFolders !== undefined) {
    void languageClient.start().catch(() => {
      /* 启动失败的详情已经写进输出通道；这里不打断激活流程，
       * 否则用户连 SlyzFS 面板都用不了。 */
    });
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('slyzcormin.runFile', async (uri?: vscode.Uri) => {
      await vscode.commands.executeCommand('workbench.view.extension.slyzcormin');
      await runPanel.runFromCommand(uri);
    }),

    vscode.commands.registerCommand('slyzcormin.compileFile', async (uri?: vscode.Uri) => {
      await vscode.commands.executeCommand('workbench.view.extension.slyzcormin');
      await runPanel.compileFromCommand(uri);
    }),

    vscode.commands.registerCommand('slyzcormin.restartLanguageServer', async () => {
      await languageClient.restart();
      vscode.window.setStatusBarMessage('SlyzCormin：语言服务器已重启', 3000);
    }),

    vscode.commands.registerCommand('slyzcormin.showLanguageServerOutput', () => {
      languageClient.showOutput();
    }),

    vscode.commands.registerCommand('slyzcormin.refreshVolumes', async () => {
      await fsPanel.refresh();
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('slyzcormin.slyz3c.path') ||
        event.affectsConfiguration('slyzcormin.languageServer.enable')
      ) {
        void languageClient.restart();
      }
    }),

    vscode.workspace.onDidOpenTextDocument((document) => {
      if (document.languageId === 'slyz') {
        void languageClient.start().catch(() => {
          /* 同激活路径：失败细节已在输出通道里。 */
        });
      }
    })
  );

  /* 用户在工作区外打开 .slyz3 时，上面那条 onDidOpenTextDocument 会兜住。
   * 这里不再额外注册 onStartupFinished，避免重复启动。 */
}

export function deactivate(): void {
  /* 所有资源都挂在 context.subscriptions 上，VS Code 会依次 dispose。
   * 这里保持空实现，避免误以为有什么需要手工收尾。 */
}
