const CALENDAR_SUMMARY = 'タスク管理';
const CALENDAR_ID_KEY = 'taskManager.calendarId';
const LOCAL_TASKS_KEY = 'taskManager.localTasks.v1';
const TOKEN_KEY = 'taskManager.googleToken';

const priorityRank = { high: 0, mid: 1, low: 2 };
const priorityLabel = { high: '高', mid: '中', low: '低' };
const priorityColorId = { high: '11', mid: '5', low: '10' };

let accessToken = null;
let tokenExpiresAt = 0;
let calendarId = localStorage.getItem(CALENDAR_ID_KEY) || null;
let remoteTasks = [];
let localTasks = loadLocalTasks();
let tokenClient = null;
let signedIn = false;

const contentInput = document.getElementById('content');
const dueInput = document.getElementById('due');
const priorityInput = document.getElementById('priority');
const addBtn = document.getElementById('addBtn');
const taskList = document.getElementById('taskList');
const emptyMsg = document.getElementById('emptyMsg');
const filterStatus = document.getElementById('filterStatus');
const filterPriority = document.getElementById('filterPriority');
const authBtn = document.getElementById('authBtn');
const authStatus = document.getElementById('authStatus');

function loadLocalTasks() {
  try {
    const raw = localStorage.getItem(LOCAL_TASKS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveLocalTasks() {
  localStorage.setItem(LOCAL_TASKS_KEY, JSON.stringify(localTasks));
}

function restoreSession() {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (!raw) return;
    const { token, expiresAt } = JSON.parse(raw);
    if (token && expiresAt > Date.now()) {
      accessToken = token;
      tokenExpiresAt = expiresAt;
      signedIn = true;
    }
  } catch (e) {}
}

function persistSession() {
  sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ token: accessToken, expiresAt: tokenExpiresAt }));
}

function waitForGoogle(cb, retries) {
  retries = retries === undefined ? 50 : retries;
  if (window.google && window.google.accounts && window.google.accounts.oauth2) {
    cb();
  } else if (retries > 0) {
    setTimeout(() => waitForGoogle(cb, retries - 1), 100);
  } else {
    authStatus.textContent = 'Googleログインライブラリの読み込みに失敗しました';
  }
}

function initGoogle() {
  if (!window.GOOGLE_CLIENT_ID) {
    authStatus.textContent = 'config.js に Google クライアントIDを設定してください';
    authBtn.disabled = true;
    return;
  }

  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: window.GOOGLE_CLIENT_ID,
    scope: 'https://www.googleapis.com/auth/calendar',
    callback: async (resp) => {
      if (resp.error) {
        authStatus.textContent = 'ログインに失敗しました: ' + resp.error;
        return;
      }
      accessToken = resp.access_token;
      tokenExpiresAt = Date.now() + resp.expires_in * 1000;
      signedIn = true;
      persistSession();
      await onSignedIn();
    },
  });

  restoreSession();
  updateAuthUI();
  if (signedIn) {
    onSignedIn();
  }
}

function updateAuthUI() {
  if (signedIn) {
    authBtn.textContent = 'ログアウト';
    authStatus.textContent = 'Googleカレンダーと同期中';
  } else {
    authBtn.textContent = 'Googleでログイン';
    authStatus.textContent = '未ログイン（期限ありタスクを同期するにはログインしてください）';
  }
}

function signOut() {
  if (accessToken) {
    google.accounts.oauth2.revoke(accessToken, () => {});
  }
  accessToken = null;
  tokenExpiresAt = 0;
  signedIn = false;
  remoteTasks = [];
  sessionStorage.removeItem(TOKEN_KEY);
  updateAuthUI();
  render();
}

async function onSignedIn() {
  updateAuthUI();
  try {
    await ensureCalendar();
    await refreshRemoteTasks();
  } catch (e) {
    console.error(e);
    authStatus.textContent = 'カレンダーとの通信に失敗しました';
  }
  render();
}

async function apiFetch(path, options) {
  options = options || {};
  const res = await fetch('https://www.googleapis.com/calendar/v3' + path, Object.assign({}, options, {
    headers: Object.assign({
      'Authorization': 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
    }, options.headers || {}),
  }));
  if (!res.ok) {
    const text = await res.text();
    throw new Error('Calendar API error ' + res.status + ': ' + text);
  }
  if (res.status === 204) return null;
  return res.json();
}

async function ensureCalendar() {
  if (calendarId) return calendarId;
  const list = await apiFetch('/users/me/calendarList?minAccessRole=owner');
  const existing = (list.items || []).find(c => c.summary === CALENDAR_SUMMARY);
  if (existing) {
    calendarId = existing.id;
  } else {
    const created = await apiFetch('/calendars', {
      method: 'POST',
      body: JSON.stringify({ summary: CALENDAR_SUMMARY }),
    });
    calendarId = created.id;
  }
  localStorage.setItem(CALENDAR_ID_KEY, calendarId);
  return calendarId;
}

function eventToTask(ev) {
  const ep = (ev.extendedProperties && ev.extendedProperties.private) || {};
  const due = ev.start && ev.start.date ? ev.start.date : null;
  return {
    id: ev.id,
    remote: true,
    content: ep.rawContent || ev.summary || '',
    due,
    priority: ep.priority || 'mid',
    done: ep.done === 'true',
  };
}

function taskToEventBody(task) {
  const body = {
    summary: (task.done ? '✅ ' : '') + task.content,
    colorId: priorityColorId[task.priority] || '5',
    extendedProperties: {
      private: {
        priority: task.priority,
        done: String(!!task.done),
        rawContent: task.content,
      },
    },
  };
  if (task.due) {
    body.start = { date: task.due };
    body.end = { date: addOneDay(task.due) };
  }
  return body;
}

function addOneDay(dateStr) {
  const parts = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

async function refreshRemoteTasks() {
  if (!signedIn || !calendarId) return;
  const params = new URLSearchParams({ singleEvents: 'true', maxResults: '2500', showDeleted: 'false' });
  const data = await apiFetch('/calendars/' + encodeURIComponent(calendarId) + '/events?' + params);
  remoteTasks = (data.items || [])
    .filter(ev => ev.status !== 'cancelled')
    .map(eventToTask);
}

async function addTask() {
  const content = contentInput.value.trim();
  if (!content) {
    contentInput.focus();
    return;
  }
  const due = dueInput.value || null;
  const priority = priorityInput.value;

  if (due) {
    if (!signedIn) {
      alert('期限ありタスクをカレンダーに同期するには、Googleでログインしてください。');
      return;
    }
    try {
      const created = await apiFetch('/calendars/' + encodeURIComponent(calendarId) + '/events', {
        method: 'POST',
        body: JSON.stringify(taskToEventBody({ content, due, priority, done: false })),
      });
      remoteTasks.push(eventToTask(created));
    } catch (e) {
      console.error(e);
      alert('カレンダーへの追加に失敗しました');
      return;
    }
  } else {
    localTasks.push({
      id: 'local-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      remote: false,
      content,
      due: null,
      priority,
      done: false,
    });
    saveLocalTasks();
  }

  contentInput.value = '';
  dueInput.value = '';
  priorityInput.value = 'mid';
  contentInput.focus();
  render();
}

async function toggleDone(task) {
  task.done = !task.done;
  if (task.remote) {
    try {
      await apiFetch('/calendars/' + encodeURIComponent(calendarId) + '/events/' + task.id, {
        method: 'PATCH',
        body: JSON.stringify(taskToEventBody(task)),
      });
    } catch (e) {
      console.error(e);
      task.done = !task.done;
      alert('更新に失敗しました');
    }
  } else {
    saveLocalTasks();
  }
  render();
}

async function deleteTask(task) {
  if (task.remote) {
    try {
      await apiFetch('/calendars/' + encodeURIComponent(calendarId) + '/events/' + task.id, { method: 'DELETE' });
      remoteTasks = remoteTasks.filter(t => t.id !== task.id);
    } catch (e) {
      console.error(e);
      alert('削除に失敗しました');
      return;
    }
  } else {
    localTasks = localTasks.filter(t => t.id !== task.id);
    saveLocalTasks();
  }
  render();
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function formatDue(due) {
  if (!due) return '期限なし';
  const parts = due.split('-');
  return parts[0] + '/' + parts[1] + '/' + parts[2];
}

function allTasks() {
  return remoteTasks.concat(localTasks);
}

function render() {
  const statusFilter = filterStatus.value;
  const priorityFilter = filterPriority.value;
  const today = todayStr();

  let visible = allTasks().filter(t => {
    if (statusFilter === 'active' && t.done) return false;
    if (statusFilter === 'done' && !t.done) return false;
    if (priorityFilter !== 'all' && t.priority !== priorityFilter) return false;
    return true;
  });

  visible.sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const pr = priorityRank[a.priority] - priorityRank[b.priority];
    if (pr !== 0) return pr;
    if (!a.due && !b.due) return 0;
    if (!a.due) return 1;
    if (!b.due) return -1;
    return a.due.localeCompare(b.due);
  });

  taskList.innerHTML = '';
  emptyMsg.style.display = visible.length === 0 ? 'block' : 'none';

  for (const t of visible) {
    const li = document.createElement('li');
    li.className = 'task' + (t.done ? ' done' : '');

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'checkbox';
    checkbox.checked = t.done;
    checkbox.addEventListener('change', () => toggleDone(t));

    const body = document.createElement('div');
    body.className = 'task-body';

    const contentEl = document.createElement('div');
    contentEl.className = 'task-content' + (t.done ? ' done' : '');
    contentEl.textContent = t.content;

    const meta = document.createElement('div');
    meta.className = 'task-meta';

    const badge = document.createElement('span');
    badge.className = 'badge ' + t.priority;
    badge.textContent = priorityLabel[t.priority];

    const dueEl = document.createElement('span');
    const isOverdue = t.due && !t.done && t.due < today;
    dueEl.className = 'due' + (isOverdue ? ' overdue' : '');
    dueEl.textContent = formatDue(t.due) + (isOverdue ? '（期限超過）' : '');

    meta.appendChild(badge);
    meta.appendChild(dueEl);

    if (!t.remote) {
      const localBadge = document.createElement('span');
      localBadge.className = 'due';
      localBadge.textContent = '📱この端末のみ';
      meta.appendChild(localBadge);
    }

    body.appendChild(contentEl);
    body.appendChild(meta);

    const delBtn = document.createElement('button');
    delBtn.className = 'delete-btn';
    delBtn.textContent = '削除';
    delBtn.addEventListener('click', () => deleteTask(t));

    li.appendChild(checkbox);
    li.appendChild(body);
    li.appendChild(delBtn);
    taskList.appendChild(li);
  }
}

addBtn.addEventListener('click', addTask);
contentInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addTask();
});
filterStatus.addEventListener('change', render);
filterPriority.addEventListener('change', render);
authBtn.addEventListener('click', () => {
  if (signedIn) {
    signOut();
  } else {
    tokenClient.requestAccessToken({ prompt: 'consent' });
  }
});

window.addEventListener('load', () => {
  waitForGoogle(initGoogle);
  render();
});
