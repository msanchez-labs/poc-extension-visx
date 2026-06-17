import * as vscode from 'vscode';

/**
 * Cliente MCP minimalista (transporte Streamable HTTP, JSON-RPC 2.0) para el
 * servidor MCP remoto de GitHub: https://api.githubcopilot.com/mcp/
 *
 * Implementado a mano con `fetch` (disponible en el host Node de VS Code) para
 * no añadir dependencias externas ni bundling al scaffold. Soporta respuestas
 * tanto en JSON como en text/event-stream (SSE).
 */

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: any;
}

export interface SpaceInfo {
  owner: string;
  name: string;
  description?: string;
}

/** Parser defensivo del resultado de list_copilot_spaces (JSON o texto). */
export function parseSpaces(text: string): SpaceInfo[] {
  const fromArray = (v: any): SpaceInfo[] => {
    if (!Array.isArray(v)) {
      return [];
    }
    const out: SpaceInfo[] = [];
    for (const it of v) {
      if (it && typeof it === 'object') {
        const name = it.name ?? it.space ?? it.title ?? it.slug;
        const ownerRaw = it.owner ?? it.owner_login ?? it.org ?? it.organization ?? it.namespace;
        const owner = ownerRaw && typeof ownerRaw === 'object' ? ownerRaw.login ?? ownerRaw.name : ownerRaw;
        if (name) {
          out.push({ owner: String(owner ?? ''), name: String(name), description: it.description });
        }
      }
    }
    return out;
  };
  try {
    const j = JSON.parse(text);
    const direct = fromArray(j);
    if (direct.length) {
      return direct;
    }
    return fromArray(j.spaces ?? j.items ?? j.data ?? []);
  } catch {
    // No es JSON: busca patrones owner/name como último recurso.
    const out: SpaceInfo[] = [];
    const re = /([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      out.push({ owner: m[1], name: m[2] });
    }
    return out;
  }
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

const PROTOCOL_VERSION = '2025-06-18';

export class GitHubMcpClient {
  private sessionId: string | undefined;
  private nextId = 1;
  private initialized = false;

  constructor(
    private readonly getToken: () => Promise<string | undefined>,
    private readonly output: vscode.OutputChannel,
    private readonly endpoint: string,
    private readonly toolsets: string
  ) {}

  /** Olvida la sesión MCP y fuerza un nuevo handshake en la próxima llamada. */
  reset(): void {
    this.sessionId = undefined;
    this.initialized = false;
    this.nextId = 1;
    this.output.appendLine('[mcp] estado reiniciado (se renegociará la sesión).');
  }

  /** Realiza initialize + notifications/initialized una sola vez. */
  async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    const initResult = await this.rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'poc-space-extension', version: '0.0.1' }
    });
    this.output.appendLine(
      `[mcp] initialize OK — server: ${JSON.stringify(initResult?.serverInfo ?? {})}`
    );
    // Notificación (sin id, sin respuesta esperada).
    await this.notify('notifications/initialized', {});
    this.initialized = true;
  }

  /** tools/list → devuelve las herramientas disponibles (según toolsets habilitados). */
  async listTools(): Promise<McpToolDef[]> {
    await this.ensureInitialized();
    const result = await this.rpc('tools/list', {});
    const tools: McpToolDef[] = (result?.tools ?? []).map((t: any) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} }
    }));
    this.output.appendLine(`[mcp] tools/list → ${tools.map((t) => t.name).join(', ') || '(ninguna)'}`);
    return tools;
  }

  /** tools/call → ejecuta una herramienta y devuelve su contenido como texto. */
  async callTool(name: string, args: any): Promise<string> {
    await this.ensureInitialized();
    this.output.appendLine(`[mcp] tools/call ${name} args=${JSON.stringify(args)}`);
    const result = await this.rpc('tools/call', { name, arguments: args ?? {} });
    if (result?.isError) {
      const text = this.contentToText(result.content);
      throw new Error(`La herramienta ${name} devolvió un error: ${text}`);
    }
    return this.contentToText(result?.content);
  }

  /** Lista los Copilot Spaces visibles para la cuenta autenticada. */
  async listSpaces(): Promise<SpaceInfo[]> {
    const text = await this.callTool('list_copilot_spaces', {});
    return parseSpaces(text);
  }

  /** Obtiene el contenido/detalle de un space concreto. */
  async getSpace(owner: string, name: string): Promise<string> {
    return this.callTool('get_copilot_space', { owner, name });
  }

  private contentToText(content: any[]): string {
    if (!Array.isArray(content)) {
      return typeof content === 'string' ? content : JSON.stringify(content ?? {});
    }
    return content
      .map((c) => {
        if (c?.type === 'text' && typeof c.text === 'string') {
          return c.text;
        }
        // El MCP de GitHub devuelve contenido como recursos embebidos:
        // { type: "resource", resource: { uri, mimeType, text } }
        if (c?.type === 'resource' && c.resource) {
          return typeof c.resource.text === 'string'
            ? c.resource.text
            : JSON.stringify(c.resource);
        }
        return JSON.stringify(c);
      })
      .join('\n');
  }

  // --- Transporte ---------------------------------------------------------

  private async notify(method: string, params: any): Promise<void> {
    await this.post({ jsonrpc: '2.0', method, params }, /* expectResponse */ false);
  }

  private async rpc(method: string, params: any): Promise<any> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: '2.0', id, method, params }, true);
    if (!response) {
      throw new Error(`Sin respuesta del MCP para el método ${method}`);
    }
    if (response.error) {
      throw new Error(`MCP error (${response.error.code}) en ${method}: ${response.error.message}`);
    }
    return response.result;
  }

  private async post(
    body: Record<string, any>,
    expectResponse: boolean
  ): Promise<JsonRpcResponse | undefined> {
    const token = await this.getToken();
    if (!token) {
      throw new Error('No hay token de GitHub. Inicia sesión con "Wiki Spaces: Iniciar sesión en GitHub".');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      'X-MCP-Toolsets': this.toolsets,
      'X-MCP-Readonly': 'true'
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    // Captura/actualiza el id de sesión que devuelve el servidor.
    const sid = res.headers.get('mcp-session-id');
    if (sid) {
      this.sessionId = sid;
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Acceso denegado por GitHub (HTTP ${res.status}). El token no tiene permiso para el MCP/Spaces. ` +
          'Prueba a configurar un PAT con scope read:user (y copilot_spaces si aplica) vía "Wiki Spaces: Configurar PAT".'
      );
    }
    if (res.status === 202 || !expectResponse) {
      // Notificación aceptada, sin cuerpo relevante.
      return undefined;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} del MCP: ${txt.slice(0, 400)}`);
    }

    const contentType = res.headers.get('content-type') ?? '';
    const raw = await res.text();
    if (contentType.includes('text/event-stream')) {
      return this.parseSse(raw, body.id);
    }
    try {
      return JSON.parse(raw) as JsonRpcResponse;
    } catch {
      throw new Error(`Respuesta MCP no parseable: ${raw.slice(0, 400)}`);
    }
  }

  /** Extrae el mensaje JSON-RPC (con id coincidente) de un stream SSE. */
  private parseSse(raw: string, wantId: number | string | undefined): JsonRpcResponse | undefined {
    const dataLines: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    let last: JsonRpcResponse | undefined;
    for (const d of dataLines) {
      if (!d) {
        continue;
      }
      try {
        const msg = JSON.parse(d) as JsonRpcResponse;
        if (wantId === undefined || msg.id === wantId) {
          return msg;
        }
        last = msg;
      } catch {
        // ignora fragmentos no JSON
      }
    }
    return last;
  }
}
