// @ts-check
(function () {
  const vscode = acquireVsCodeApi();

  const messagesEl = document.getElementById('messages');
  const statusEl = document.getElementById('status');
  const inputEl = /** @type {HTMLTextAreaElement} */ (document.getElementById('input'));
  const btnSend = document.getElementById('btnSend');
  const btnReset = document.getElementById('btnReset');
  const btnDebug = document.getElementById('btnDebug');
  const btnRefresh = document.getElementById('btnRefresh');
  const chipAccount = document.getElementById('chipAccount');
  const chipMcp = document.getElementById('chipMcp');
  const spaceSelect = /** @type {HTMLSelectElement} */ (document.getElementById('spaceSelect'));

  let currentBubble = null;
  let currentRaw = '';

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function renderMarkdown(text) {
    let html = escapeHtml(text);
    html = html.replace(/```([\s\S]*?)```/g, (_, c) => `<pre><code>${c}</code></pre>`);
    html = html.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`);
    html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    html = html.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2">$1</a>');
    html = html.replace(/\n/g, '<br>');
    return html;
  }
  function addMessage(role, text) {
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + role;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.innerHTML = renderMarkdown(text);
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    scrollToBottom();
    return bubble;
  }
  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
  function setBusy(busy) {
    btnSend.disabled = busy;
    inputEl.disabled = busy;
  }
  function send(text) {
    const value = (text != null ? text : inputEl.value).trim();
    if (!value) return;
    inputEl.value = '';
    autoGrow();
    setBusy(true);
    vscode.postMessage({ type: 'ask', text: value });
  }

  // --- Barra de estado -----------------------------------------------------
  function setMcp(state, title) {
    const dot = chipMcp.querySelector('.dot');
    dot.className = 'dot ' + (
      state === 'ok' ? 'green' :
      state === 'connecting' ? 'amber' :
      state === 'error' ? 'red' :
      state === 'signedout' ? 'red' : 'gray'
    );
    const label =
      state === 'ok' ? 'MCP OK' :
      state === 'connecting' ? 'MCP…' :
      state === 'error' ? 'MCP error' :
      state === 'signedout' ? 'Sin sesión' : 'MCP';
    chipMcp.lastChild.textContent = ' ' + label;
    if (title) chipMcp.title = title;
  }
  function populateSpaces(spaces, active, target) {
    spaceSelect.innerHTML = '';
    (spaces || []).forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.owner + '/' + s.name;
      const isTarget = target && s.owner === target.owner && s.name === target.name;
      opt.textContent = (s.owner ? s.owner + '/' : '') + s.name + (isTarget ? '  ★' : '');
      spaceSelect.appendChild(opt);
    });
    if (active) {
      spaceSelect.value = active.owner + '/' + active.name;
      if (spaceSelect.selectedIndex < 0 && spaceSelect.options.length) {
        spaceSelect.selectedIndex = 0;
      }
    }
  }

  // --- Eventos UI ----------------------------------------------------------
  btnSend.addEventListener('click', () => send());
  btnReset.addEventListener('click', () => {
    messagesEl.innerHTML = '';
    statusEl.textContent = '';
    vscode.postMessage({ type: 'reset' });
  });
  btnRefresh.addEventListener('click', () => {
    statusEl.textContent = 'Actualizando estado…';
    vscode.postMessage({ type: 'refresh' });
  });
  btnDebug.addEventListener('click', () => {
    statusEl.textContent = '🐞 Volcando contenido crudo del space…';
    vscode.postMessage({ type: 'dump' });
  });
  chipAccount.addEventListener('click', () => {
    statusEl.textContent = '🔐 Cambiando de cuenta de GitHub…';
    vscode.postMessage({ type: 'reconnect' });
  });
  spaceSelect.addEventListener('change', () => {
    const [owner, ...rest] = spaceSelect.value.split('/');
    vscode.postMessage({ type: 'selectSpace', owner, name: rest.join('/') });
  });
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  function autoGrow() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
  }
  inputEl.addEventListener('input', autoGrow);

  // --- Mensajes desde el host ---------------------------------------------
  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'statusInfo':
        if (msg.phase === 'account') {
          chipAccount.textContent = msg.account ? '👤 ' + msg.account : '👤 Iniciar sesión';
        } else if (msg.phase === 'mcp') {
          setMcp('connecting');
        } else if (msg.phase === 'done') {
          chipAccount.textContent = msg.account ? '👤 ' + msg.account : '👤 Iniciar sesión';
          setMcp(msg.mcp, msg.errorText);
          populateSpaces(msg.spaces, msg.active, msg.target);
          if (msg.mcp === 'signedout') {
            statusEl.textContent = 'Inicia sesión en GitHub (clic en el chip de cuenta).';
          } else if (msg.mcp === 'error') {
            statusEl.textContent = '⚠️ No se pudieron leer los Spaces: ' + (msg.errorText || 'error MCP');
          } else {
            const n = (msg.spaces || []).length;
            statusEl.textContent =
              'Conectado · ' + n + ' space(s) · activo: ' +
              (msg.active ? msg.active.owner + '/' + msg.active.name : '—') +
              (msg.targetPresent ? '' : ' (objetivo no visible para esta cuenta)');
          }
        }
        break;
      case 'userMessage':
        addMessage('user', msg.text);
        break;
      case 'assistantStart':
        currentRaw = '';
        currentBubble = addMessage('agent', '');
        currentBubble.classList.add('cursor');
        break;
      case 'assistantToken':
        if (!currentBubble) {
          currentRaw = '';
          currentBubble = addMessage('agent', '');
          currentBubble.classList.add('cursor');
        }
        currentRaw += msg.text;
        currentBubble.innerHTML = renderMarkdown(currentRaw);
        scrollToBottom();
        break;
      case 'assistantDone':
        if (currentBubble) currentBubble.classList.remove('cursor');
        currentBubble = null;
        setBusy(false);
        inputEl.focus();
        break;
      case 'status':
        statusEl.textContent = msg.text;
        break;
      case 'cleared':
        statusEl.textContent = '';
        break;
    }
  });

  // Al cargar, pide el estado inicial (cuenta + MCP + spaces).
  vscode.postMessage({ type: 'ready' });
  inputEl.focus();
})();
