import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider';
import { signIn, setToken, clearToken } from './githubAuth';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Wiki Spaces Agent');
  context.subscriptions.push(output);

  const provider = new ChatViewProvider(context, output);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('pocSpaceExtension.openChat', async () => {
      await vscode.commands.executeCommand('pocSpaceExtension.chat.focus');
      provider.focus();
    }),
    vscode.commands.registerCommand('pocSpaceExtension.signIn', () => signIn(context)),
    vscode.commands.registerCommand('pocSpaceExtension.reconnect', async () => {
      await vscode.commands.executeCommand('pocSpaceExtension.chat.focus');
      await provider.switchAccountAndReset();
    }),
    vscode.commands.registerCommand('pocSpaceExtension.dumpSpace', async () => {
      await vscode.commands.executeCommand('pocSpaceExtension.chat.focus');
      await provider.dumpSpace();
    }),
    vscode.commands.registerCommand('pocSpaceExtension.setToken', () => setToken(context)),
    vscode.commands.registerCommand('pocSpaceExtension.clearToken', () => clearToken(context))
  );

  output.appendLine('[wiki-spaces] Extensión activada.');
}

export function deactivate(): void {
  // nada que limpiar
}
