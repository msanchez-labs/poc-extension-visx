import * as vscode from 'vscode';
import { GitHubMcpClient, McpToolDef } from './mcpClient';

/**
 * El "custom agent" Wiki Spaces implementado sobre la Language Model API.
 *
 * Replica el comportamiento del agente declarativo (agents/wiki-spaces.agent.md):
 * carga su persona como contexto y ejecuta un bucle de tool-calling contra las
 * herramientas del MCP de GitHub (list_copilot_spaces / get_copilot_space).
 */

export interface AgentCallbacks {
  onToken: (text: string) => void;
  onStatus: (text: string) => void;
}

const MAX_TOOL_ITERATIONS = 5;

export class WikiSpacesAgent {
  private persona: string | undefined;
  private history: vscode.LanguageModelChatMessage[] = [];
  private activeSpace: { owner: string; name: string };
  private spaceContentCache = new Map<string, string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly mcp: GitHubMcpClient,
    private readonly output: vscode.OutputChannel
  ) {
    const cfg = vscode.workspace.getConfiguration('pocSpaceExtension');
    this.activeSpace = {
      owner: cfg.get<string>('targetOwner', 'msanchez-labs'),
      name: cfg.get<string>('defaultSpace', 'poc-space-extension')
    };
  }

  reset(): void {
    this.history = [];
  }

  /** Define el space sobre el que el agente fundamenta sus respuestas por defecto. */
  setActiveSpace(owner: string, name: string): void {
    this.activeSpace = { owner, name };
  }

  /** Limpia la caché de contenido (p. ej. tras reconectar o cambiar de cuenta). */
  clearSpaceCache(): void {
    this.spaceContentCache.clear();
  }

  /**
   * Pre-carga el contenido del space activo vía `get_copilot_space` y lo cachea.
   * Esto es el grounding determinista: en vez de esperar a que el modelo decida
   * llamar la tool, inyectamos el contenido del space directamente en el prompt.
   */
  private async getSpaceContent(): Promise<string> {
    const key = `${this.activeSpace.owner}/${this.activeSpace.name}`;
    const cached = this.spaceContentCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const content = await this.mcp.getSpace(this.activeSpace.owner, this.activeSpace.name);
    this.spaceContentCache.set(key, content);
    return content;
  }

  /** Lee la persona desde el .agent.md empaquetado (quitando el frontmatter). */
  private async getPersona(): Promise<string> {
    if (this.persona) {
      return this.persona;
    }
    const uri = vscode.Uri.joinPath(this.context.extensionUri, 'agents', 'wiki-spaces.agent.md');
    const bytes = await vscode.workspace.fs.readFile(uri);
    const md = Buffer.from(bytes).toString('utf8');
    this.persona = md.replace(/^---[\s\S]*?---\s*/m, '').trim();
    return this.persona;
  }

  /** Directiva por turno que fija el space activo y evita volcar la lista completa. */
  private activeSpaceDirective(): string {
    const { owner, name } = this.activeSpace;
    return (
      `## Space activo (por defecto)\n` +
      `Tu base de conocimiento ACTIVA es el space \`${owner}/${name}\`.\n` +
      `- El contenido de ese space (instrucciones y fuentes) viene **precargado más abajo** en ` +
      `el mensaje "Contenido del space activo". Responde fundamentándote en ESE contenido.\n` +
      `- NO necesitas volver a llamar \`get_copilot_space\`: ya lo tienes precargado.\n` +
      `- Un Space NO es un repositorio. Usa \`get_file_contents\` SOLO si el contenido precargado ` +
      `referencia explícitamente un archivo de repositorio con owner + repo + path reales. ` +
      `NUNCA inventes esos valores ni asumas que el nombre del space es un repo.\n` +
      `- Si la respuesta no está en el contenido precargado, dilo claramente ("No consta en el ` +
      `space") en vez de inventarla.\n` +
      `- NO listes todos los spaces del usuario salvo que lo pida explícitamente.`
    );
  }

  private async pickModel(): Promise<vscode.LanguageModelChat | undefined> {
    const family = vscode.workspace
      .getConfiguration('pocSpaceExtension')
      .get<string>('modelFamily', 'gpt-4o');
    let [model] = await vscode.lm.selectChatModels({ vendor: 'copilot', family });
    if (!model) {
      [model] = await vscode.lm.selectChatModels({ vendor: 'copilot' });
    }
    return model;
  }

  private toLmTools(tools: McpToolDef[]): vscode.LanguageModelChatTool[] {
    return tools.map((t) => ({
      name: t.name,
      description: t.description ?? t.name,
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} }
    }));
  }

  /**
   * Procesa un turno del usuario: arma el prompt (persona + historial + pregunta),
   * llama al modelo con las tools MCP y resuelve el bucle de tool-calling.
   */
  async ask(userText: string, cb: AgentCallbacks, token: vscode.CancellationToken): Promise<void> {
    const model = await this.pickModel();
    if (!model) {
      cb.onToken(
        '⚠️ No hay un modelo de Copilot disponible. Asegúrate de tener GitHub Copilot activo y de haber dado consentimiento.'
      );
      return;
    }

    // Descubre las tools del MCP (puede fallar si no hay auth/permiso).
    let mcpTools: McpToolDef[] = [];
    try {
      cb.onStatus('🔌 Conectando al MCP de GitHub…');
      mcpTools = await this.mcp.listTools();
      cb.onStatus(`🧰 Tools MCP disponibles: ${mcpTools.map((t) => t.name).join(', ') || 'ninguna'}`);
    } catch (err: any) {
      cb.onStatus(`⚠️ No se pudieron cargar las tools del MCP: ${err.message}`);
      this.output.appendLine(`[agent] listTools error: ${err.stack ?? err}`);
    }
    const lmTools = this.toLmTools(mcpTools);

    // Grounding determinista: pre-carga el contenido del space activo y lo inyecta.
    let spaceContext = '';
    try {
      cb.onStatus(`📚 Cargando contenido del space ${this.activeSpace.owner}/${this.activeSpace.name}…`);
      const raw = await this.getSpaceContent();
      spaceContext =
        `## Contenido del space activo (FUENTE DE CONOCIMIENTO — úsala para responder)\n` +
        `Space: ${this.activeSpace.owner}/${this.activeSpace.name}\n\n` +
        raw;
      this.output.appendLine(`[agent] space content precargado (${raw.length} chars).`);
    } catch (err: any) {
      cb.onStatus(`⚠️ No se pudo precargar el space: ${err.message ?? err}`);
      this.output.appendLine(`[agent] getSpaceContent error: ${err?.stack ?? err}`);
    }

    const persona = await this.getPersona();
    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(persona),
      vscode.LanguageModelChatMessage.User(this.activeSpaceDirective())
    ];
    if (spaceContext) {
      messages.push(vscode.LanguageModelChatMessage.User(spaceContext));
    }
    messages.push(...this.history, vscode.LanguageModelChatMessage.User(userText));

    let finalText = '';

    for (let i = 0; i < MAX_TOOL_ITERATIONS; i++) {
      if (token.isCancellationRequested) {
        return;
      }

      const options: vscode.LanguageModelChatRequestOptions =
        lmTools.length > 0 ? { tools: lmTools } : {};

      let response: vscode.LanguageModelChatResponse;
      try {
        response = await model.sendRequest(messages, options, token);
      } catch (err: any) {
        if (err instanceof vscode.LanguageModelError) {
          cb.onToken(`\n⚠️ Error del modelo (${err.code}): ${err.message}`);
        } else {
          cb.onToken(`\n⚠️ Error inesperado: ${err.message ?? err}`);
        }
        this.output.appendLine(`[agent] sendRequest error: ${err.stack ?? err}`);
        return;
      }

      const toolCalls: vscode.LanguageModelToolCallPart[] = [];
      const assistantParts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart)[] = [];
      let turnText = '';

      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) {
          turnText += part.value;
          finalText += part.value;
          cb.onToken(part.value);
          assistantParts.push(part);
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          toolCalls.push(part);
          assistantParts.push(part);
        }
      }

      // Sin llamadas a herramientas → respuesta final.
      if (toolCalls.length === 0) {
        this.history.push(vscode.LanguageModelChatMessage.User(userText));
        this.history.push(vscode.LanguageModelChatMessage.Assistant(turnText));
        return;
      }

      // Registra el mensaje del asistente (texto + tool calls) y resuelve cada call.
      messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));

      for (const call of toolCalls) {
        cb.onStatus(`🛰️ Ejecutando MCP: ${call.name}(${JSON.stringify(call.input)})`);
        let resultText: string;
        try {
          resultText = await this.mcp.callTool(call.name, call.input);
        } catch (err: any) {
          resultText = `ERROR ejecutando ${call.name}: ${err.message ?? err}`;
          this.output.appendLine(`[agent] callTool error: ${err.stack ?? err}`);
        }
        messages.push(
          vscode.LanguageModelChatMessage.User([
            new vscode.LanguageModelToolResultPart(call.callId, [
              new vscode.LanguageModelTextPart(resultText)
            ])
          ])
        );
      }
    }

    // Si se agotaron las iteraciones, persiste lo que haya.
    this.history.push(vscode.LanguageModelChatMessage.User(userText));
    this.history.push(vscode.LanguageModelChatMessage.Assistant(finalText || '(sin respuesta)'));
  }
}
