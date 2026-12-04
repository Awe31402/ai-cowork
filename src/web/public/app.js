const state = {
  globalPaused: false,
  projects: [],
  projectId: null,
  snapshot: null,
  activeThreadId: null,
  messages: [],
  activeWbKey: null,
  sse: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3000);
}

async function api(method, url, body) {
  const upperMethod = method.toUpperCase();
  const isWrite = upperMethod === 'POST' || upperMethod === 'PUT' || upperMethod === 'PATCH' || upperMethod === 'DELETE';
  const res = await fetch(url, {
    method: upperMethod,
    credentials: 'same-origin',
    headers: body !== undefined || isWrite ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : isWrite ? '{}' : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    throw new Error('Unauthorized — open Dashboard with ?token=<token> (from ~/.ai-cowork/token)');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function agentProvider(name) {
  if (name === 'human') return 'human';
  if (name === 'system') return 'system';
  const found = state.snapshot?.agents?.find((a) => a.name === name);
  return found ? found.provider : 'other';
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

async function loadProjects() {
  const data = await api('GET', '/api/projects');
  state.globalPaused = data.globalPaused;
  state.projects = data.projects;

  const sel = $('projectSelect');
  sel.innerHTML = '';
  for (const p of state.projects) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.name} (${p.rootPath})`;
    sel.appendChild(opt);
  }

  if (state.projects.length === 0) {
    state.projectId = null;
    state.snapshot = null;
    $('emptyState').classList.remove('hidden');
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    renderTopbar();
    return;
  }

  $('emptyState').classList.add('hidden');
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('hidden'));

  if (!state.projectId || !state.projects.some((p) => p.id === state.projectId)) {
    state.projectId = state.projects[0].id;
  }
  sel.value = state.projectId;
  await loadSnapshot();
}

async function loadSnapshot() {
  if (!state.projectId) return;
  state.snapshot = await api('GET', `/api/projects/${encodeURIComponent(state.projectId)}/snapshot`);
  state.globalPaused = state.snapshot.globalPaused;

  if (
    state.snapshot.threads.length > 0 &&
    (!state.activeThreadId || !state.snapshot.threads.some((t) => t.id === state.activeThreadId))
  ) {
    state.activeThreadId = state.snapshot.threads[0].id;
  } else if (state.snapshot.threads.length === 0) {
    state.activeThreadId = null;
    state.messages = [];
  }

  renderAll();
  if (state.activeThreadId) {
    await loadThreadMessages(state.activeThreadId);
  }
}

async function loadThreadMessages(threadId) {
  const data = await api('GET', `/api/threads/${encodeURIComponent(threadId)}/messages?limit=200`);
  state.messages = data.messages;
  renderMessages(data.thread);
}

function renderTopbar() {
  const globalBtn = $('globalPauseBtn');
  globalBtn.textContent = state.globalPaused ? 'Resume Global' : 'Global Pause';
  globalBtn.className = state.globalPaused ? 'btn btn-primary' : 'btn btn-danger';

  const projPaused = state.snapshot?.project?.paused ?? false;
  const projBtn = $('projectPauseBtn');
  projBtn.disabled = !state.snapshot;
  projBtn.textContent = projPaused ? 'Resume Project' : 'Pause Project';
  projBtn.className = projPaused ? 'btn btn-primary' : 'btn btn-warn';

  const banner = $('pauseBanner');
  if (state.globalPaused) {
    banner.textContent = 'GLOBAL PAUSE ACTIVE — All AI agent posting & wake-ups are halted. Only @human can post.';
    banner.classList.remove('hidden');
  } else if (projPaused) {
    banner.textContent = `PROJECT PAUSED (${state.snapshot.project.name}) — AI agents in this project are halted until resumed.`;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

function renderAll() {
  renderTopbar();
  if (!state.snapshot) return;

  $('badgeThreads').textContent = state.snapshot.threads.length;
  $('badgeTasks').textContent = state.snapshot.tasks.length;
  $('badgeWb').textContent = state.snapshot.whiteboard.length;
  $('badgeClaims').textContent = state.snapshot.claims.length;

  renderThreads();
  renderTasks();
  renderWhiteboard();
  renderAgentsAndClaims();
}

function renderThreads() {
  const list = $('threadList');
  list.innerHTML = '';
  const chById = new Map(state.snapshot.channels.map((c) => [c.id, c.name]));

  for (const t of state.snapshot.threads) {
    const div = document.createElement('div');
    div.className = `thread-item ${t.id === state.activeThreadId ? 'active' : ''}`;
    const statusPill =
      t.status === 'paused_turn_limit'
        ? '<span class="pill pill-danger">turn limit</span>'
        : t.status === 'resolved'
        ? '<span class="pill pill-ok">resolved</span>'
        : '<span class="pill pill-kind">active</span>';
    div.innerHTML = `
      <div class="thread-item-title">${escapeHtml(t.title)}</div>
      <div class="thread-item-meta">
        <span>#${escapeHtml(chById.get(t.channelId) || 'general')} · ${t.turnCount}/${t.maxTurns}</span>
        ${statusPill}
      </div>
    `;
    div.onclick = async () => {
      state.activeThreadId = t.id;
      renderThreads();
      await loadThreadMessages(t.id);
    };
    list.appendChild(div);
  }
}

function renderMessages(thread) {
  const active = thread || state.snapshot?.threads?.find((t) => t.id === state.activeThreadId);
  if (!active) {
    $('activeThreadTitle').textContent = 'No thread selected';
    $('activeThreadMeta').textContent = 'Create a thread or let an agent post a message.';
    $('resumeThreadBtn').classList.add('hidden');
    $('resolveThreadBtn').classList.add('hidden');
    $('messageList').innerHTML = '';
    return;
  }

  $('activeThreadTitle').textContent = active.title;
  $('activeThreadMeta').textContent = `Status: ${active.status} · Turns: ${active.turnCount}/${active.maxTurns} · ID: ${active.id}`;

  const resumeBtn = $('resumeThreadBtn');
  if (active.status === 'paused_turn_limit') {
    resumeBtn.classList.remove('hidden');
  } else {
    resumeBtn.classList.add('hidden');
  }

  const resolveBtn = $('resolveThreadBtn');
  if (active.status !== 'resolved') {
    resolveBtn.classList.remove('hidden');
  } else {
    resolveBtn.classList.add('hidden');
  }

  const container = $('messageList');
  container.innerHTML = '';
  for (const m of state.messages) {
    const prov = agentProvider(m.fromAgent);
    const el = document.createElement('div');
    el.className = `msg kind-${m.kind}`;
    if (m.kind === 'system') {
      el.innerHTML = `<em>${escapeHtml(m.body)}</em> <span class="muted">(${formatTime(m.createdAt)})</span>`;
    } else {
      const mentions =
        m.toAgents && m.toAgents.length > 0
          ? `<span class="muted">→ ${m.toAgents.map((a) => '@' + escapeHtml(a)).join(', ')}</span>`
          : '';
      const kindClass = m.kind === 'need_human' ? 'pill pill-danger' : 'pill pill-kind';
      el.innerHTML = `
        <div class="msg-head">
          <span class="pill pill-${prov}">@${escapeHtml(m.fromAgent)}</span>
          ${mentions}
          <span class="${kindClass}">${escapeHtml(m.kind)}</span>
          <span class="muted">${formatTime(m.createdAt)} · #${m.seq}</span>
        </div>
        <div class="msg-body">${escapeHtml(m.body)}</div>
      `;
    }
    container.appendChild(el);
  }
  container.scrollTop = container.scrollHeight;
}

function renderTasks() {
  const statuses = ['todo', 'in_progress', 'review', 'done', 'blocked'];
  const board = $('kanbanBoard');
  board.innerHTML = '';

  for (const st of statuses) {
    const colTasks = state.snapshot.tasks.filter((t) => t.status === st);
    const col = document.createElement('div');
    col.className = 'kanban-col';
    col.innerHTML = `
      <div class="kanban-col-head">
        <span>${st.replace('_', ' ')}</span>
        <span class="badge">${colTasks.length}</span>
      </div>
      <div class="kanban-cards"></div>
    `;
    const cardsEl = col.querySelector('.kanban-cards');

    for (const t of colTasks) {
      const card = document.createElement('div');
      card.className = 'task-card';
      card.innerHTML = `
        <div class="task-card-title">${escapeHtml(t.title)}</div>
        <div class="task-card-meta">
          <span>prio: ${escapeHtml(t.priority)}</span>
          ${t.assignee ? `<span>@${escapeHtml(t.assignee)}</span>` : ''}
          ${t.reviewer ? `<span>rev:@${escapeHtml(t.reviewer)}</span>` : ''}
          ${t.branch ? `<span>git:${escapeHtml(t.branch)}</span>` : ''}
        </div>
        ${t.description ? `<div class="muted" style="margin-bottom:6px">${escapeHtml(t.description)}</div>` : ''}
        <select class="select select-sm" data-task-id="${t.id}">
          ${statuses.map((s) => `<option value="${s}" ${s === t.status ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
      `;
      card.querySelector('select').onchange = async (e) => {
        try {
          await api('PATCH', `/api/tasks/${encodeURIComponent(t.id)}`, { status: e.target.value });
          showToast(`Task updated to ${e.target.value}`);
        } catch (err) {
          showToast(err.message);
        }
      };
      cardsEl.appendChild(card);
    }

    board.appendChild(col);
  }
}

function renderWhiteboard() {
  const list = $('wbList');
  list.innerHTML = '';
  for (const wb of state.snapshot.whiteboard) {
    const item = document.createElement('div');
    item.className = `thread-item ${wb.key === state.activeWbKey ? 'active' : ''}`;
    item.innerHTML = `
      <div class="thread-item-title">${escapeHtml(wb.title)}</div>
      <div class="thread-item-meta"><span>${escapeHtml(wb.key)}</span><span>v${wb.version} · @${escapeHtml(wb.updatedBy)}</span></div>
    `;
    item.onclick = () => selectWb(wb);
    list.appendChild(item);
  }
  if (!state.activeWbKey && state.snapshot.whiteboard.length > 0) {
    selectWb(state.snapshot.whiteboard[0]);
  }
}

function selectWb(wb) {
  state.activeWbKey = wb.key;
  $('wbKey').value = wb.key;
  $('wbTitle').value = wb.title;
  $('wbContent').value = wb.content;
  $('wbVersion').textContent = `v${wb.version} by @${wb.updatedBy}`;
  renderWhiteboard();
}

function renderAgentsAndClaims() {
  // Agents
  const aEl = $('agentsTable');
  if (state.snapshot.agents.length === 0) {
    aEl.innerHTML = '<p class="muted" style="padding:12px">No agents registered in this project yet.</p>';
  } else {
    aEl.innerHTML = `
      <table>
        <thead><tr><th>Agent</th><th>Role</th><th>Status</th><th>Branch</th><th>Wake</th><th></th></tr></thead>
        <tbody>
          ${state.snapshot.agents
            .map((a) => {
              const wakeDesc =
                a.wakeConfig?.type === 'tmux'
                  ? `tmux:${a.wakeConfig.target}`
                  : a.wakeConfig?.type === 'command'
                  ? 'command'
                  : 'mcp-only';
              return `<tr>
                <td><span class="pill pill-${a.provider}">@${escapeHtml(a.name)}</span></td>
                <td>${escapeHtml(a.role || '-')}</td>
                <td><span class="pill ${a.status === 'waiting' ? 'pill-warn' : 'pill-ok'}">${escapeHtml(a.status)}</span></td>
                <td>${escapeHtml(a.branch || '-')}</td>
                <td>${escapeHtml(wakeDesc)}</td>
                <td>${a.wakeConfig?.type !== 'none' ? `<button class="btn btn-sm" data-wake="${escapeHtml(a.name)}">Test Wake</button>` : ''}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    `;
    aEl.querySelectorAll('[data-wake]').forEach((btn) => {
      btn.onclick = async () => {
        const name = btn.getAttribute('data-wake');
        try {
          const r = await api('POST', `/api/projects/${encodeURIComponent(state.projectId)}/agents/${encodeURIComponent(name)}/wake-test`);
          showToast(r.record.ok ? `Woke @${name}: ${r.record.detail}` : `Wake failed: ${r.record.detail}`);
        } catch (err) {
          showToast(err.message);
        }
      };
    });
  }

  // Claims
  const cEl = $('claimsTable');
  if (state.snapshot.claims.length === 0) {
    cEl.innerHTML = '<p class="muted" style="padding:12px">No active path locks.</p>';
  } else {
    cEl.innerHTML = `
      <table>
        <thead><tr><th>Path Pattern</th><th>Holder</th><th>Reason</th><th>Expires</th><th></th></tr></thead>
        <tbody>
          ${state.snapshot.claims
            .map(
              (c) => `<tr>
                <td><code>${escapeHtml(c.pathPattern)}</code></td>
                <td>@${escapeHtml(c.agentName)}</td>
                <td>${escapeHtml(c.reason || '-')}</td>
                <td>${formatTime(c.expiresAt)}</td>
                <td><button class="btn btn-sm btn-danger" data-release="${c.id}">Force Release</button></td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
    cEl.querySelectorAll('[data-release]').forEach((btn) => {
      btn.onclick = async () => {
        const claimId = btn.getAttribute('data-release');
        try {
          await api('POST', `/api/projects/${encodeURIComponent(state.projectId)}/claims/release`, {
            claimId,
            force: true,
          });
          showToast('Lock released');
        } catch (err) {
          showToast(err.message);
        }
      };
    });
  }

  // Wakes
  const wEl = $('wakesTable');
  if (state.snapshot.recentWakes.length === 0) {
    wEl.innerHTML = '<p class="muted" style="padding:12px">No external wake-ups recorded yet.</p>';
  } else {
    wEl.innerHTML = `
      <table>
        <thead><tr><th>Time</th><th>Target</th><th>Adapter</th><th>Result</th><th>Detail</th></tr></thead>
        <tbody>
          ${state.snapshot.recentWakes
            .map(
              (w) => `<tr>
                <td>${formatTime(w.createdAt)}</td>
                <td>@${escapeHtml(w.targetAgent)}</td>
                <td>${escapeHtml(w.adapter)}</td>
                <td><span class="pill ${w.ok ? 'pill-ok' : 'pill-danger'}">${w.ok ? 'ok' : 'fail'}</span></td>
                <td>${escapeHtml(w.detail)}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }
}

function connectSse() {
  if (state.sse) state.sse.close();
  const sse = new EventSource('/api/events');
  state.sse = sse;

  sse.onopen = () => {
    $('sseDot').className = 'brand-dot connected';
  };
  sse.onerror = () => {
    $('sseDot').className = 'brand-dot error';
  };

  const refresh = async () => {
    if (state.projectId) {
      await loadSnapshot();
    } else {
      await loadProjects();
    }
  };

  [
    'global.updated',
    'project.updated',
    'agent.updated',
    'channel.created',
    'thread.updated',
    'message.created',
    'task.updated',
    'whiteboard.updated',
    'claim.updated',
    'wake.triggered',
  ].forEach((evt) => {
    sse.addEventListener(evt, () => {
      void refresh();
    });
  });
}

// Event bindings
document.querySelectorAll('.tab').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  };
});

$('projectSelect').onchange = async (e) => {
  state.projectId = e.target.value;
  state.activeThreadId = null;
  state.activeWbKey = null;
  await loadSnapshot();
};

$('newProjectBtn').onclick = async () => {
  const rootPath = prompt('Absolute project root path:', '/home');
  if (!rootPath) return;
  try {
    const res = await api('POST', '/api/projects', { rootPath });
    state.projectId = res.project.id;
    await loadProjects();
    showToast(`Registered ${res.project.name}`);
  } catch (err) {
    showToast(err.message);
  }
};

$('globalPauseBtn').onclick = async () => {
  try {
    await api('POST', '/api/global/pause', { paused: !state.globalPaused });
    showToast(!state.globalPaused ? 'Global pause enabled' : 'Global pause lifted');
  } catch (err) {
    showToast(err.message);
  }
};

$('projectPauseBtn').onclick = async () => {
  if (!state.snapshot) return;
  const next = !state.snapshot.project.paused;
  try {
    await api('POST', `/api/projects/${encodeURIComponent(state.projectId)}/pause`, { paused: next });
    showToast(next ? 'Project paused' : 'Project resumed');
  } catch (err) {
    showToast(err.message);
  }
};

$('exportBtn').onclick = () => {
  if (!state.projectId) return;
  window.open(`/api/projects/${encodeURIComponent(state.projectId)}/export`, '_blank');
};

$('newThreadBtn').onclick = async () => {
  if (!state.projectId) return;
  const title = prompt('New thread title:');
  if (!title) return;
  try {
    const res = await api('POST', `/api/projects/${encodeURIComponent(state.projectId)}/messages`, {
      fromAgent: 'human',
      threadTitle: title,
      kind: 'chat',
      body: `Started thread: ${title}`,
    });
    state.activeThreadId = res.thread.id;
    await loadSnapshot();
  } catch (err) {
    showToast(err.message);
  }
};

$('resumeThreadBtn').onclick = async () => {
  if (!state.activeThreadId) return;
  try {
    await api('POST', `/api/threads/${encodeURIComponent(state.activeThreadId)}/resume`, {
      extraTurns: 10,
      resumedBy: 'human',
    });
    showToast('Thread resumed (+10 turns)');
  } catch (err) {
    showToast(err.message);
  }
};

$('resolveThreadBtn').onclick = async () => {
  if (!state.activeThreadId) return;
  try {
    await api('POST', `/api/threads/${encodeURIComponent(state.activeThreadId)}/resolve`, {
      resolvedBy: 'human',
    });
    showToast('Thread resolved');
  } catch (err) {
    showToast(err.message);
  }
};

$('humanComposer').onsubmit = async (e) => {
  e.preventDefault();
  if (!state.projectId) return;
  const body = $('msgBody').value.trim();
  if (!body) return;
  const toAgents = $('msgTo')
    .value.split(',')
    .map((s) => s.trim().replace(/^@/, ''))
    .filter(Boolean);
  try {
    const res = await api('POST', `/api/projects/${encodeURIComponent(state.projectId)}/messages`, {
      fromAgent: 'human',
      threadId: state.activeThreadId || undefined,
      kind: $('msgKind').value,
      toAgents,
      body,
    });
    $('msgBody').value = '';
    state.activeThreadId = res.thread.id;
    await loadSnapshot();
  } catch (err) {
    showToast(err.message);
  }
};

$('msgBody').onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    $('humanComposer').requestSubmit();
  }
};

$('newTaskForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!state.projectId) return;
  try {
    await api('POST', `/api/projects/${encodeURIComponent(state.projectId)}/tasks`, {
      title: $('taskTitle').value.trim(),
      assignee: $('taskAssignee').value.trim() || null,
      branch: $('taskBranch').value.trim() || null,
      priority: $('taskPriority').value,
      createdBy: 'human',
    });
    $('taskTitle').value = '';
    $('taskAssignee').value = '';
    $('taskBranch').value = '';
    showToast('Task created');
  } catch (err) {
    showToast(err.message);
  }
};

$('newWbBtn').onclick = () => {
  state.activeWbKey = null;
  $('wbKey').value = '';
  $('wbTitle').value = '';
  $('wbContent').value = '';
  $('wbVersion').textContent = 'new entry';
  $('wbKey').focus();
};

$('wbForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!state.projectId) return;
  try {
    const res = await api('PUT', `/api/projects/${encodeURIComponent(state.projectId)}/whiteboard`, {
      key: $('wbKey').value.trim(),
      title: $('wbTitle').value.trim() || undefined,
      content: $('wbContent').value,
      updatedBy: 'human',
    });
    state.activeWbKey = res.entry.key;
    showToast(`Saved ${res.entry.key} (v${res.entry.version})`);
  } catch (err) {
    showToast(err.message);
  }
};

connectSse();
void loadProjects();
