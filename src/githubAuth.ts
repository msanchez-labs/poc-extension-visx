import * as vscode from 'vscode';

const PAT_KEY = 'pocSpaceExtension.pat';
// 'read:user' → listar spaces; 'repo' → que get_copilot_space pueda leer las fuentes
// que son archivos de repositorio (sin este scope, el MCP omite esos documentos).
const SCOPES = ['read:user', 'repo'];

export interface TokenOptions {
  /** Crea/solicita sesión si no hay ninguna (lanza el diálogo de login). */
  createIfNone?: boolean;
  /** Olvida la cuenta recordada y vuelve a mostrar el selector de cuentas. */
  clearSessionPreference?: boolean;
}

/**
 * Obtiene un token de GitHub para autenticar contra el servidor MCP remoto.
 *
 * Orden de preferencia:
 *   1. PAT guardado por el usuario (fallback explícito).
 *   2. Inicio de sesión NATIVO de VS Code (proveedor 'github', scope read:user).
 */
export async function getGitHubToken(
  context: vscode.ExtensionContext,
  opts: TokenOptions = {}
): Promise<string | undefined> {
  const pat = await context.secrets.get(PAT_KEY);
  if (pat) {
    return pat;
  }

  try {
    const session = await vscode.authentication.getSession('github', SCOPES, {
      createIfNone: opts.createIfNone ?? false,
      clearSessionPreference: opts.clearSessionPreference
    });
    return session?.accessToken;
  } catch (err) {
    console.error('[wiki-spaces] Error obteniendo sesión de GitHub:', err);
    return undefined;
  }
}

/**
 * Devuelve la etiqueta de la cuenta de GitHub actualmente en sesión (sin solicitar
 * login: usa `silent`). Devuelve 'PAT' si se está usando un token manual.
 */
export async function getAccountLabel(
  context: vscode.ExtensionContext
): Promise<string | undefined> {
  const pat = await context.secrets.get(PAT_KEY);
  if (pat) {
    return 'PAT manual';
  }
  try {
    const session = await vscode.authentication.getSession('github', SCOPES, { silent: true });
    return session?.account.label;
  } catch {
    return undefined;
  }
}

/** Lanza el diálogo de inicio de sesión de GitHub de forma explícita. */
export async function signIn(context: vscode.ExtensionContext): Promise<boolean> {
  const token = await getGitHubToken(context, { createIfNone: true });
  return !!token;
}

/**
 * Reconecta cambiando de cuenta: olvida la cuenta recordada y muestra el
 * selector de cuentas de GitHub (clearSessionPreference). Útil cuando el usuario
 * estaba con una cuenta sin acceso a los Spaces.
 */
export async function switchAccount(context: vscode.ExtensionContext): Promise<string | undefined> {
  const pat = await context.secrets.get(PAT_KEY);
  if (pat) {
    const pick = await vscode.window.showWarningMessage(
      'Hay un PAT guardado que tiene prioridad sobre el inicio de sesión. ¿Borrarlo para cambiar de cuenta?',
      'Borrar PAT',
      'Cancelar'
    );
    if (pick === 'Borrar PAT') {
      await context.secrets.delete(PAT_KEY);
    } else {
      return undefined;
    }
  }
  const token = await getGitHubToken(context, {
    createIfNone: true,
    clearSessionPreference: true
  });
  return token;
}

/** Guarda un PAT en SecretStorage como mecanismo de respaldo. */
export async function setToken(context: vscode.ExtensionContext): Promise<void> {
  const value = await vscode.window.showInputBox({
    title: 'PAT de GitHub (fallback)',
    prompt:
      'Pega un Personal Access Token con scope read:user (y, si aplica, copilot_spaces). Se guarda cifrado en SecretStorage.',
    password: true,
    ignoreFocusOut: true
  });
  if (value && value.trim()) {
    await context.secrets.store(PAT_KEY, value.trim());
    vscode.window.showInformationMessage('Wiki Spaces: PAT guardado.');
  }
}

/** Borra el PAT guardado para volver al inicio de sesión nativo. */
export async function clearToken(context: vscode.ExtensionContext): Promise<void> {
  await context.secrets.delete(PAT_KEY);
  vscode.window.showInformationMessage('Wiki Spaces: PAT borrado (se usará el sign-in nativo).');
}
