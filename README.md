# POC Space Extension — Wiki Spaces Agent

Extensión de VS Code con una **interfaz de chat (webview)** que, por defecto, usa un
**custom agent** (`wiki-spaces`) incluido en la misma extensión. El agente se conecta
**vía MCP al servidor remoto de GitHub** y lista los **Copilot Spaces** de la organización
**`msanchez-labs`**, destacando el space **`poc-space-extension`**.

## Cómo funciona (arquitectura)

```
Webview (chat UI)  ──postMessage──▶  Extension host (TypeScript)
   media/main.js                      src/chatViewProvider.ts
        ▲                                   │
        │ tokens/estado                     ▼
        │                          src/agent.ts  (Language Model API: vscode.lm)
        │                                   │  persona = agents/wiki-spaces.agent.md
        │                                   │  tool-calling ⇅
        │                                   ▼
        └────────────────────────  src/mcpClient.ts  ──HTTP──▶  api.githubcopilot.com/mcp/
                                    (Streamable HTTP, JSON-RPC)     toolset: copilot_spaces
                                                                    auth: sign-in nativo GitHub
```

- El **webview** no llama a la IA directamente (es un iframe aislado): envía la pregunta al
  host por `postMessage`.
- El **host** arma el prompt con la **persona del `.agent.md`** + historial, llama al modelo
  de **Copilot** (`vscode.lm`) y hace **tool-calling** contra las tools del MCP de GitHub
  (`list_copilot_spaces`, `get_copilot_space`).
- La respuesta vuelve **en streaming** al webview, que la renderiza como un chat.

> El modelo consume los **créditos/cuota de Copilot del usuario logueado** (no es API
> aparte). Ver `../inception/07-webview-ui-con-agente.md`.

## Requisitos

- **VS Code** ≥ 1.95 y **GitHub Copilot** activo (para la Language Model API).
- **Node.js** 18+ y npm.
- Cuenta de GitHub con acceso a los **Copilot Spaces** de `msanchez-labs`.

## Ejecutar (modo desarrollo)

```bash
cd poc-space-extension
npm install
npm run compile        # o pulsa F5 directamente
```

1. Abre **esta carpeta** (`poc-space-extension`) en VS Code.
2. Pulsa **F5** → abre una ventana *Extension Development Host*.
3. En la barra de actividad, abre el ícono **Wiki Spaces** → se muestra el chat.
4. La primera vez, VS Code pedirá **iniciar sesión en GitHub** (sign-in nativo) y dar
   **consentimiento** para usar el modelo de Copilot.
5. Pulsa **Mis Spaces** o escribe una pregunta.

## Empaquetar como `.vsix`

```bash
npm install -g @vscode/vsce
vsce package        # genera poc-space-extension-0.0.1.vsix
code --install-extension poc-space-extension-0.0.1.vsix
```

## Comandos

| Comando | Acción |
|---------|--------|
| `Wiki Spaces: Abrir chat` | Enfoca la vista de chat |
| `Wiki Spaces: Iniciar sesión en GitHub` | Lanza el sign-in nativo |
| `Wiki Spaces: Configurar PAT de GitHub (fallback)` | Guarda un PAT en SecretStorage |
| `Wiki Spaces: Borrar PAT guardado` | Vuelve al sign-in nativo |

## Configuración (`settings.json`)

| Setting | Default | Descripción |
|---------|---------|-------------|
| `pocSpaceExtension.targetOwner` | `msanchez-labs` | Owner cuyos Spaces se consultan |
| `pocSpaceExtension.defaultSpace` | `poc-space-extension` | Space destacado |
| `pocSpaceExtension.mcpEndpoint` | `https://api.githubcopilot.com/mcp/` | Endpoint MCP de GitHub |
| `pocSpaceExtension.mcpToolsets` | `copilot_spaces` | Header `X-MCP-Toolsets` |
| `pocSpaceExtension.modelFamily` | `gpt-4o` | Familia del modelo Copilot |

## Estructura

```
poc-space-extension/
├── package.json                 # manifiesto: vista webview, comandos, settings
├── agents/wiki-spaces.agent.md  # el custom agent (persona del chat)
├── src/
│   ├── extension.ts             # activación + registro de la vista y comandos
│   ├── chatViewProvider.ts      # WebviewViewProvider + puente de mensajes
│   ├── agent.ts                 # LM API + bucle de tool-calling
│   ├── mcpClient.ts             # cliente MCP (Streamable HTTP) → GitHub
│   └── githubAuth.ts            # sign-in nativo + PAT fallback
└── media/                       # UI del chat (HTML/CSS/JS del webview)
```

## Notas y posibles ajustes (POC)

- **Auth contra el MCP:** se usa el token del **sign-in nativo de GitHub** (`read:user`)
  como `Bearer`. Si el endpoint MCP responde **401/403**, configura un **PAT** con
  `read:user` (y `copilot_spaces` si tu organización lo exige; puede requerir el feature
  flag `copilot_spaces_api`) mediante el comando *Configurar PAT*.
- **Toolset Spaces:** los Spaces no están en el toolset por defecto del MCP; por eso se
  envía `X-MCP-Toolsets: copilot_spaces`. Ajusta el setting si necesitas más toolsets
  (p. ej. `default,copilot_spaces`).
- **Custom agent:** la persona vive en `agents/wiki-spaces.agent.md`. El host la inyecta en
  el prompt (la LM API aún no soporta *system message*). Ese mismo `.agent.md` puede
  distribuirse además como agente nativo del chat vía un *agent plugin*.
- Revisa el **Output channel "Wiki Spaces Agent"** para trazas del MCP y del modelo.
