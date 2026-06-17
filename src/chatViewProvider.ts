import * as vscode from 'vscode';
import { WikiSpacesAgent } from './agent';
import { GitHubMcpClient, SpaceInfo } from './mcpClient';
import { getGitHubToken, switchAccount, getAccountLabel } from './githubAuth';

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'pocSpaceExtension.chat';

  private view?: vscode.WebviewView;
  private readonly mcp: GitHubMcpClient;
  private agent: WikiSpacesAgent;
  private currentCts?: vscode.CancellationTokenSource;

  private readonly targetOwner: string;
  private readonly targetSpace: string;
  private activeSpace: { owner: string; name: string };

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel
  ) {
    const cfg = vscode.workspace.getConfiguration('pocSpaceExtension');
    this.targetOwner = cfg.get<string>('targetOwner', 'msanchez-labs');
    this.targetSpace = cfg.get<string>('defaultSpace', 'poc-space-extension');
    this.activeSpace = { owner: this.targetOwner, name: this.targetSpace };

    this.mcp = new GitHubMcpClient(
      () => getGitHubToken(this.context, { createIfNone: false }),
      this.output,
      cfg.get<string>('mcpEndpoint', 'https://api.githubcopilot.com/mcp/'),
      cfg.get<string>('mcpToolsets', 'copilot_spaces')
    );
    this.agent = new WikiSpacesAgent(this.context, this.mcp, this.output);

    // Cambios de sesión de GitHub → reinicia MCP y refresca el estado.
    this.context.subscriptions.push(
      vscode.authentication.onDidChangeSessions((e) => {
        if (e.provider.id === 'github') {
          this.mcp.reset();
          this.post({ type: 'status', text: '🔄 Sesión de GitHub cambió; reconectando…' });
          void this.refreshStatus();
        }
      })
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')]
    };
    view.webview.html = this.getHtml(view.webview);

    view.webview.onDidReceiveMessage(async (msg) => {
      switch (msg?.type) {
        case 'ready':
          await this.refreshStatus();
          break;
        case 'refresh':
          await this.refreshStatus();
          break;
        case 'ask':
          await this.handleAsk(String(msg.text ?? ''));
          break;
        case 'selectSpace':
          this.activeSpace = { owner: String(msg.owner ?? ''), name: String(msg.name ?? '') };
          this.agent.setActiveSpace(this.activeSpace.owner, this.activeSpace.name);
          this.post({
            type: 'status',
            text: `📚 Space activo: ${this.activeSpace.owner}/${this.activeSpace.name}`
          });
          break;
        case 'reset':
          this.agent.reset();
          this.post({ type: 'cleared' });
          break;
        case 'cancel':
          this.currentCts?.cancel();
          break;
        case 'reconnect':
          await this.switchAccountAndReset();
          break;
        case 'dump':
          await this.dumpSpace();
          break;
      }
    });
  }

  focus(): void {
    this.view?.show?.(true);
  }

  resetConnection(): void {
    this.mcp.reset();
    this.agent.reset();
    this.agent.clearSpaceCache();
  }

  /**
   * Debug: vuelca el resultado CRUDO de list_copilot_spaces y get_copilot_space del space
   * activo a un archivo (debug/space-dump.json) y lo abre en un editor, para diagnosticar
   * qué devuelve realmente el MCP (instrucciones vs. cuerpo de las fuentes).
   */
  async dumpSpace(): Promise<void> {
    this.post({ type: 'status', text: '🐞 Volcando contenido crudo del space…' });
    const payload: any = { owner: this.activeSpace.owner, name: this.activeSpace.name };
    try {
      payload.list_copilot_spaces = await this.mcp.callTool('list_copilot_spaces', {});
    } catch (err: any) {
      payload.list_copilot_spaces_error = err?.message ?? String(err);
    }
    try {
      payload.get_copilot_space = await this.mcp.getSpace(
        this.activeSpace.owner,
        this.activeSpace.name
      );
    } catch (err: any) {
      payload.get_copilot_space_error = err?.message ?? String(err);
    }

    const raw = JSON.stringify(payload, null, 2);
    try {
      const dir = vscode.Uri.joinPath(this.context.extensionUri, 'debug');
      await vscode.workspace.fs.createDirectory(dir);
      const file = vscode.Uri.joinPath(dir, 'space-dump.json');
      await vscode.workspace.fs.writeFile(file, Buffer.from(raw, 'utf8'));
      const doc = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(doc, { preview: false });
      this.post({ type: 'status', text: '🐞 Volcado guardado en debug/space-dump.json' });
    } catch (err: any) {
      const doc = await vscode.workspace.openTextDocument({ content: raw, language: 'json' });
      await vscode.window.showTextDocument(doc, { preview: false });
    }
  }

  async switchAccountAndReset(): Promise<void> {
    this.post({ type: 'status', text: '🔐 Abriendo selector de cuentas de GitHub…' });
    await switchAccount(this.context);
    this.resetConnection();
    await this.refreshStatus();
  }

  /**
   * Reúne el estado (cuenta, salud del MCP, spaces visibles) y lo envía al webview
   * para pintar la barra de estado y el selector de spaces.
   */
  private async refreshStatus(): Promise<void> {
    const account = await getAccountLabel(this.context);
    this.post({ type: 'statusInfo', phase: 'account', account: account ?? null });

    if (!account) {
      this.post({
        type: 'statusInfo',
        phase: 'done',
        account: null,
        mcp: 'signedout',
        spaces: [],
        active: this.activeSpace,
        targetPresent: false
      });
      return;
    }

    this.post({ type: 'statusInfo', phase: 'mcp', mcp: 'connecting' });
    let spaces: SpaceInfo[] = [];
    let mcp: 'ok' | 'error' = 'ok';
    let errorText: string | undefined;
    try {
      spaces = await this.mcp.listSpaces();
    } catch (err: any) {
      mcp = 'error';
      errorText = err?.message ?? String(err);
      this.output.appendLine(`[view] refreshStatus listSpaces error: ${err?.stack ?? err}`);
    }

    // Asegura que el space objetivo esté en la lista aunque la API no lo devuelva.
    const targetPresent = spaces.some(
      (s) => s.owner === this.targetOwner && s.name === this.targetSpace
    );
    if (!targetPresent && mcp === 'ok') {
      spaces = [{ owner: this.targetOwner, name: this.targetSpace }, ...spaces];
    }

    this.post({
      type: 'statusInfo',
      phase: 'done',
      account,
      mcp,
      errorText,
      spaces,
      active: this.activeSpace,
      target: { owner: this.targetOwner, name: this.targetSpace },
      targetPresent
    });
  }

  private async handleAsk(text: string): Promise<void> {
    if (!text.trim() || !this.view) {
      return;
    }
    this.currentCts?.cancel();
    this.currentCts = new vscode.CancellationTokenSource();

    this.post({ type: 'userMessage', text });
    this.post({ type: 'assistantStart' });

    try {
      await this.agent.ask(
        text,
        {
          onToken: (t) => this.post({ type: 'assistantToken', text: t }),
          onStatus: (t) => this.post({ type: 'status', text: t })
        },
        this.currentCts.token
      );
    } catch (err: any) {
      this.post({ type: 'assistantToken', text: `\n⚠️ ${err.message ?? err}` });
      this.output.appendLine(`[view] ask error: ${err.stack ?? err}`);
    } finally {
      this.post({ type: 'assistantDone' });
    }
  }

  private post(msg: any): void {
    this.view?.webview.postMessage(msg);
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const cssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'styles.css')
    );
    const jsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.js')
    );
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`
    ].join('; ');

    return /* html */ `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${cssUri}" />
  <title>Wiki Spaces Agent</title>
</head>
<body>
  <header class="topbar">
    <div class="title">Wiki Spaces</div>
    <div class="chips">
      <button id="chipAccount" class="chip" title="Cuenta de GitHub (clic para cambiar)">👤 …</button>
      <span id="chipMcp" class="chip mcp" title="Estado de la conexión MCP">
        <span class="dot gray"></span> MCP
      </span>
      <button id="btnDebug" class="icon" title="Debug: volcar contenido crudo del space">🐞</button>
      <button id="btnReset" class="icon" title="Nueva conversación">＋</button>
    </div>
  </header>

  <div class="spacebar">
    <label for="spaceSelect">Space:</label>
    <select id="spaceSelect" title="Space activo"></select>
    <button id="btnRefresh" class="icon" title="Actualizar estado">⟳</button>
  </div>

  <main id="messages" class="messages">
    <div class="msg agent">
      <div class="bubble" id="welcome">
        Hola 👋 Soy <b>Wiki Spaces</b>. Estoy listo para ayudarte con el space
        <code>${this.targetOwner}/${this.targetSpace}</code>. Hazme una pregunta sobre su contenido.
      </div>
    </div>
  </main>

  <div id="status" class="status" aria-live="polite"></div>

  <footer class="composer">
    <textarea id="input" rows="1" placeholder="Pregunta sobre el space…"></textarea>
    <button id="btnSend" class="send" title="Enviar">➤</button>
  </footer>

  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
