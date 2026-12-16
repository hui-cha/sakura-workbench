"use strict";

const $ = id => document.getElementById(id);
const chatAuthors = { user: '主人', assistant: '樱团', idle: '状态', shell: 'Shell' };
const labels = { waiting: '等你处理', running: '运行中', completed: '子 Agent 已完成', error: '本轮失败', cancelled: '本轮已取消', idle: '等你继续', new: '等你开始', unknown: '状态未知' };
const stages = { model: '等待模型响应', reasoning: '推理中', writing: '生成回复', retry: '等待重试' };
const outcomes = { succeeded: '本轮完成', failed: '本轮失败', interrupted: '本轮中断' };
const toolStates = { streaming: '准备中', running: '运行中', completed: '完成', error: '失败' };
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const historyDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const compact = new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:1 });
const exact = new Intl.NumberFormat('zh-CN');
const threeDays = 3 * 24 * 60 * 60 * 1000;
const drafts = new Map();
const shellDrafts = new Map();
let shellMode = false;
let selectedMemories = [];
const interrupting = new Set();
const recalling = new Set();
const compactions = new Map();
let context = null;
let contextRequest = 0;
let contextRequestedAt = -Infinity;
let snapshot = null;
let activity = {};
const rememberedSession = localStorage.getItem('opencode-board-session');
let selected = null;
const expandedSessions = new Set();
const expandedChildOverflow = new Set();
const childPreviewLimit = 5;
let selectedAgent = null;
let workspace = null;
let detailCache = null;
let detailKey = '';
let chatHistory;
let requestsKey = '';
let requestsBusy = 0;
let detailVersion = 0;
let detailPending = false;
let live = false;

function setFeedback(element, text, failed = false) {
  element.classList.toggle('error-message', failed);
  element.textContent = text;
}

function openCodeError(error) {
  if (!error?.message) return '';
  const source = ['OpenCode', error.status && `HTTP ${error.status}`, error.type].filter(Boolean).join(' · ');
  return `${source}：${error.message}`;
}

function node(tag, text = '', className = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  return item;
}

function button(text, action) {
  const item = node('button', text);
  item.type = 'button';
  item.addEventListener('click', action);
  return item;
}

function closeChoice(picker, restoreFocus = false) {
  const trigger = picker.querySelector('.choice-trigger');
  picker.querySelector('.choice-panel').hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) trigger.focus();
}

function wireChoice(picker, onOpen) {
  const trigger = picker.querySelector('.choice-trigger');
  const panel = picker.querySelector('.choice-panel');
  const options = () => [...panel.querySelectorAll('.choice-option:not(:disabled)')].filter(option => option.closest('.choice-picker') === picker);
  trigger.addEventListener('click', () => {
    if (!panel.hidden) { closeChoice(picker, true); return; }
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    onOpen?.();
    (panel.querySelector('input[type=search]') ?? panel.querySelector('.choice-option[aria-pressed=true]:not(:disabled)') ?? options()[0])?.focus();
  });
  picker.addEventListener('focusout', event => {
    if (event.relatedTarget && !picker.contains(event.relatedTarget)) closeChoice(picker);
  });
  picker.addEventListener('keydown', event => {
    if (panel.hidden || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.target.closest('.choice-picker') !== picker) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeChoice(picker, true);
      return;
    }
    if (event.key === 'Enter' && event.target.matches('.choice-option')) {
      event.preventDefault();
      if (!event.repeat) event.target.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = options();
    const index = items.indexOf(document.activeElement);
    const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : index + (event.key === 'ArrowDown' ? 1 : -1);
    event.preventDefault();
    if (next < 0) (panel.querySelector('input[type=search]') ?? trigger).focus();
    else items[Math.min(next, items.length - 1)]?.focus();
  });
}

let choiceCount = 0;
function makeChoice(label, options, initial, { multiple = false, allowEmpty = !multiple, onChange } = {}) {
  const picker = node('div', '', 'choice-picker');
  const heading = node('span', label);
  const icon = node('span', '✦', 'pixel-icon');
  const summary = node('span');
  const chevron = node('span', '▾', 'choice-chevron');
  const trigger = node('button');
  trigger.type = 'button';
  const panel = node('div', '', 'choice-panel');
  const list = node('div', '', 'choice-options');
  heading.id = `choice-label-${++choiceCount}`;
  summary.id = `choice-value-${choiceCount}`;
  panel.id = `choice-panel-${choiceCount}`;
  icon.setAttribute('aria-hidden', 'true');
  chevron.setAttribute('aria-hidden', 'true');
  trigger.className = 'choice-trigger';
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', panel.id);
  trigger.setAttribute('aria-labelledby', `${heading.id} ${summary.id}`);
  trigger.append(icon, summary, chevron);
  panel.hidden = true;
  const entries = (allowEmpty ? [{ value:'', label:'请选择' }, ...options] : options).map(option => {
    const control = button(option.label, () => {
      const next = multiple ? (values.includes(option.value) ? values.filter(value => value !== option.value) : [...values, option.value]) : [option.value];
      set(next);
      onChange?.(values);
      if (!multiple) closeChoice(picker, true);
    });
    control.className = 'choice-option';
    return { ...option, control };
  });
  let values = [];
  function set(next) {
    const selected = entries.filter(entry => next.includes(entry.value));
    values = selected.map(entry => entry.value);
    for (const entry of entries) entry.control.setAttribute('aria-pressed', selected.includes(entry));
    summary.textContent = selected.map(entry => entry.label).join('、') || '请选择';
  }
  list.append(...entries.map(entry => entry.control));
  panel.append(list);
  picker.append(heading, trigger, panel);
  set(initial);
  wireChoice(picker);
  return { picker, trigger, set, values:() => values };
}

document.addEventListener('click', event => {
  for (const trigger of document.querySelectorAll('.choice-trigger[aria-expanded=true]')) {
    const picker = trigger.closest('.choice-picker');
    if (!picker.contains(event.target)) closeChoice(picker);
  }
});

function toolLabel(name) {
  if (/^(edit|write|patch|apply_patch|multiedit)$/.test(name)) return `编辑文件 · ${name}`;
  if (/^(bash|shell|terminal)$/.test(name)) return `运行命令 · ${name}`;
  if (/^(read|glob|grep|ls|find)$/.test(name)) return `读取或搜索 · ${name}`;
  if (/^(task|subagent)$/.test(name)) return `调度子 Agent · ${name}`;
  return `调用工具 · ${name}`;
}

function phase(agent, children) {
  if (agent.status === 'waiting') return `等你处理 · ${agent.waitingFor.join(' / ')}`;
  if (agent.status === 'idle' && !hasRecentConversation(agent)) return '历史会话';
  if (agent.status !== 'running') return labels[agent.status];
  const current = activity[agent.id];
  const tools = Object.values(current?.tools ?? {});
  const summaries = (agent.activeTools ?? []).filter(tool => !current || tools.includes(tool.name)).map(tool => {
    return toolLabel(tool.name) + (tool.target ? ` · ${tool.target}` : '');
  });
  const toolLabels = [...new Set([...summaries, ...tools.filter(name => !(agent.activeTools ?? []).some(tool => tool.name === name)).map(toolLabel)])];
  if (toolLabels.length) return toolLabels.join(' / ');
  const runningChildren = children.filter(child => ['running', 'waiting'].includes(child.status));
  if (runningChildren.length) return `子 Agent 执行中 · ${runningChildren.map(child => child.agent || child.title).join('、')}`;
  if (stages[current?.kind]) return stages[current.kind];
  return '运行中 · 暂无活动详情';
}

function hasRecentConversation(agent) {
  return Boolean(agent.lastConversationAt && Date.now() - agent.lastConversationAt <= threeDays);
}

function isActive(agent) {
  return ['running', 'waiting'].includes(agent.status);
}

function isRecentSession(agent) {
  return isActive(agent) || hasRecentConversation(agent)
    || (!agent.parentId && !agent.lastConversationAt && agent.createdAt >= Date.now() - threeDays);
}

function matchesSession(agent, search) {
  return !search || [agent.title, agent.agent, agent.directory].some(value => value?.toLowerCase().includes(search));
}

function elapsed(start) {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function modelName(model) {
  return model ? [model.providerID, model.id, modelVariant(model)].filter(Boolean).join(' · ') : '';
}

function tokenSummary(tokens, format) {
  return tokens ? `输入 ${format.format(tokens.input)} · 输出 ${format.format(tokens.output)} Token` : '';
}

function renderResources(resources) {
  if (!resources) {
    $('metrics').textContent = '正在采样本机 CPU 和内存…';
    return;
  }
  const gib = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  const percent = value => `${value.toFixed(1)}%`;
  const local = node('span');
  local.append(node('strong', '本机 '), document.createTextNode(`CPU ${percent(resources.cpu)} · 内存 ${gib(resources.usedMemory)} / ${gib(resources.totalMemory)}`));
  const service = node('span');
  const process = resources.opencode;
  const serviceCpu = process?.cpu == null ? '采样中' : percent(process.cpu);
  service.append(node('strong', 'OpenCode 服务 '), document.createTextNode(process ? `CPU ${serviceCpu} · RSS ${gib(process.residentMemory)} · PID ${process.pid}` : '进程指标不可用'));
  service.title = '只统计共享服务进程自身的 CPU 和内存；CPU 100% 约等于一个核心。';
  $('metrics').replaceChildren(local, service);
}

function renderBoard() {
  if (!snapshot) return;
  const current = snapshot.agents.find(agent => agent.id === selected);
  if (current) selectedAgent = current;
  const byId = new Map(snapshot.agents.map(agent => [agent.id, agent]));
  if (selectedAgent && !byId.has(selectedAgent.id)) byId.set(selectedAgent.id, selectedAgent);
  const agents = [...byId.values()];
  const children = new Map();
  const dirs = new Map();
  const recent = agents.filter(agent => isRecentSession(agent) || agent.id === selected);
  for (const agent of agents) {
    if (agent.parentId) {
      if (!children.has(agent.parentId)) children.set(agent.parentId, []);
      children.get(agent.parentId).push(agent);
    }
  }
  for (const agent of recent) {
    const dir = agent.directory ?? '未知工作目录';
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir).push(agent);
  }
  if (workspace && !dirs.has(workspace)) workspace = null;
  renderWorkspaces(dirs, recent);
  const search = $('search').value.trim().toLowerCase();
  const activeOnly = $('active-only').checked;
  const visible = recent.filter(agent => agent.id === selected || (
    (!workspace || (agent.directory ?? '未知工作目录') === workspace)
    && (!activeOnly || isActive(agent))
    && matchesSession(agent, search)));
  const rows = sessionTree(agents, visible, Boolean(search || activeOnly));
  $('session-count').textContent = `最近会话 · ${rows.filter(row => row.depth === 0).length}`;
  if (!rows.length) {
    $('sessions').replaceChildren(node('small', '没有符合筛选条件的会话。'));
  } else {
    syncNodes($('sessions'), rows, ({agent, depth, open, overflow}) => overflow === undefined
      ? `session:${agent.id}` : JSON.stringify(['overflow', agent.id, depth, overflow, open]),
    () => node('div'), ({agent, depth, open, hasChildren, overflow}, row) => {
      const sub = children.get(agent.id) ?? [];
      const workingChildren = sub.filter(child => child.status === 'running').length;
      const started = agent.status === 'running' && agent.startedAt ? ` · ${elapsed(agent.startedAt)}` : '';
      const statusText = phase(agent, sub) + started;
      const parent = byId.get(agent.parentId);
      const contentKey = JSON.stringify([agent, depth, open, hasChildren, overflow, Boolean(search || activeOnly), agent.id === selected, statusText, sub.length, workingChildren, parent?.title]);
      if (row.dataset.contentKey === contentKey) return;
      row.dataset.contentKey = contentKey;
      row.className = `session-row${agent.parentId ? ' child-session' : ''}`;
      row.style.setProperty('--depth', Math.min(depth, 4));
      if (overflow !== undefined) {
        const toggle = button(open ? `▴ 收起其余 ${overflow} 个` : `▾ 展开其余 ${overflow} 个`, () => {
          if (open) expandedChildOverflow.delete(agent.id);
          else expandedChildOverflow.add(agent.id);
          renderBoard();
          $(`overflow-${agent.id}`)?.focus();
        });
        toggle.id = `overflow-${agent.id}`;
        toggle.className = 'session-action child-overflow';
        toggle.setAttribute('aria-expanded', open);
        toggle.setAttribute('aria-label', `${toggle.textContent}子 Agent（${agent.title}）`);
        row.replaceChildren(toggle);
        return;
      }
      let toggle = row.querySelector('.session-toggle');
      if (hasChildren) {
        if (!toggle) {
          toggle = node('button', '', 'session-toggle');
          toggle.type = 'button';
          toggle.id = `toggle-${agent.id}`;
          row.prepend(toggle);
        }
        toggle.textContent = open ? '▾' : '▸';
        toggle.onclick = () => {
          if (open) expandedSessions.delete(agent.id);
          else expandedSessions.add(agent.id);
          renderBoard();
          toggle.focus();
        };
        toggle.setAttribute('aria-expanded', open);
        toggle.setAttribute('aria-label', `${open ? '折叠' : '展开'} ${agent.title} 的子 Agent`);
        toggle.disabled = Boolean(search || activeOnly);
      } else {
        toggle?.remove();
      }
      let card = row.querySelector('.card');
      if (!card) {
        card = button('', () => selectSession(agent.id));
        card.className = 'card';
        row.append(card);
      }
      card.setAttribute('aria-pressed', agent.id === selected);
      const meta = [agent.agent, agent.parentId && `父会话：${parent?.title ?? agent.parentId}`, sub.length && `${sub.length} 个子 Agent`].filter(Boolean).join(' · ');
      const workingLabel = workingChildren ? `${workingChildren} 个子 Agent 正在运行` : '';
      card.title = [agent.title, meta, statusText, workingLabel].filter(Boolean).join('\n');
      let link = row.querySelector('.child-link');
      if (depth > 0) {
        if (!link) {
          link = node('span', '', 'child-link');
          link.setAttribute('aria-hidden', 'true');
          row.insertBefore(link, card);
        }
        link.classList.toggle('working', agent.status === 'running');
      } else {
        link?.remove();
      }
      let title = card.querySelector('.card-title');
      if (!title) {
        title = node('span', '', 'card-title');
        title.append(node('strong'));
        card.prepend(title);
      }
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const icon = document.createElementNS(svg.namespaceURI, 'use');
      svg.setAttribute('class', 'pixel-icon');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('shape-rendering', 'crispEdges');
      svg.setAttribute('aria-hidden', 'true');
      icon.setAttribute('href', agent.parentId ? '#pixel-sparkle' : '#pixel-sakura');
      svg.append(icon);
      title.querySelector('svg')?.remove();
      title.prepend(svg);
      title.querySelector('strong').textContent = agent.title;
      let badge = title.querySelector('.working-children');
      if (workingChildren) {
        if (!badge) {
          badge = node('span', '', 'working-children');
          title.append(badge);
        }
        badge.textContent = `✦ ${workingChildren}`;
        badge.setAttribute('aria-label', workingLabel);
      } else {
        badge?.remove();
      }
      let status = card.querySelector('.phase');
      if (!status) {
        status = node('span', '', 'phase');
        card.append(status);
      }
      for (const item of card.querySelectorAll(':scope > small, :scope > .card-decoration')) item.remove();
      status.className = `phase ${agent.status}`;
      if (status.textContent !== statusText) status.textContent = statusText;
      card.insertBefore(node('small', meta), status);
      if (agent.model) card.append(node('small', modelName(agent.model)));
      if (agent.tokens) card.append(node('small', tokenSummary(agent.tokens, compact)));
      const decoration = svg.cloneNode(true);
      decoration.setAttribute('class', 'card-decoration');
      decoration.firstChild.setAttribute('href', agent.parentId ? '#pixel-sparkle' : '#pixel-petals');
      const petals = card.querySelector('.card-petals');
      card.insertBefore(decoration, petals);
      if (agent.status === 'running' && !petals) {
        const layer = node('span', '', 'card-petals');
        layer.setAttribute('aria-hidden', 'true');
        // Keep the layer attached so status and timer updates don't restart the fall.
        for (let index = 0; index < 12; index++) layer.append(node('i'));
        card.append(layer);
      }
    });
  }
  const agent = byId.get(selected);
  if (agent) {
    $('detail-heading').firstChild.textContent = agent.title;
    const context = [agent.parentId ? `子 Agent · 父会话：${byId.get(agent.parentId)?.title ?? agent.parentId}` : '主 Agent', current ? phase(agent, children.get(selected) ?? []) : '状态待更新', agent.directory ?? '未知目录'];
    $('detail-heading').lastChild.textContent = context.join(' · ');
    const tokens = agent.tokens;
    const usage = tokens ? [tokenSummary(tokens, exact), `推理 ${exact.format(tokens.reasoning)}`, `缓存读 ${exact.format(tokens.cache.read)} / 写 ${exact.format(tokens.cache.write)}`] : [];
    $('token-usage').textContent = [modelName(agent.model), ...usage].filter(Boolean).join(' · ');
    $('compose').hidden = !agent.canReply;
    $('context-panel').hidden = !agent.canReply;
    $('session-model-picker').hidden = !agent.canReply || !agent.directory;
    $('session-model-label').textContent = modelName(sessionModel(agent)) || '当前模型未知';
    $('session-model-trigger').disabled = switchingModels.has(agent.id);
    $('interrupt').hidden = !agent.canReply || (!interrupting.has(agent.id) && !isActive(agent) && !activity[agent.id]?.kind);
    $('interrupt').disabled = interrupting.has(agent.id);
  } else if (selected) {
    $('detail-heading').lastChild.textContent = '此会话已离开当前快照。';
    $('compose').hidden = true;
    $('context-panel').hidden = true;
    $('interrupt').hidden = true;
    $('token-usage').textContent = '';
  }
  if ($('history-dialog').open) renderHistoryPicker();
}

function renderWorkspaces(dirs, recent) {
  const list = $('workspaces');
  const sidebar = [[null, recent], ...[...dirs].sort(([a], [b]) => a.localeCompare(b))];
  const cards = sidebar.map(([dir, rows]) => ({
    dir, selected: workspace === dir,
    running: rows.filter(row => row.status === 'running').length,
    waiting: rows.filter(row => row.status === 'waiting').length,
  }));
  syncNodes(list, cards, card => JSON.stringify(card), ({ dir, selected, running, waiting }) => {
    const select = button('', () => {
      workspace = dir;
      renderBoard();
      list.querySelector('[aria-pressed="true"]')?.focus();
    });
    select.className = 'workspace-card';
    select.setAttribute('aria-pressed', selected);
    const parts = dir?.split('/').filter(Boolean) ?? [];
    select.title = dir ?? '全部工作区';
    const folder = node('span', '', 'workspace-folder');
    folder.setAttribute('aria-hidden', 'true');
    const content = node('span');
    content.append(node('strong', parts.at(-1) ?? select.title, 'workspace-name'));
    if (dir?.startsWith('/') && parts.length) {
      const parent = parts.slice(0, -1);
      const prefix = parent.length > 2 ? '…/' : '/';
      content.append(node('small', prefix + parent.slice(-2).join('/'), 'workspace-path'));
    }
    if (running || waiting) {
      const badges = node('span', '', 'workspace-badges');
      if (running) badges.append(node('span', `运行 ${running}`, 'workspace-badge'));
      if (waiting) badges.append(node('span', `待处理 ${waiting}`, 'workspace-badge waiting'));
      content.append(badges);
    }
    select.append(folder, content);
    return select;
  });
}

let historyLimit = 40;

function renderHistoryPicker() {
  const search = $('history-search').value.trim().toLowerCase();
  const lastActivity = agent => agent.lastConversationAt ?? (!agent.parentId ? agent.createdAt : null);
  const matches = (snapshot?.agents ?? []).filter(agent =>
    agent.canReply && lastActivity(agent) && !isRecentSession(agent) && matchesSession(agent, search));
  matches.sort((a, b) => lastActivity(b) - lastActivity(a) || a.id.localeCompare(b.id));
  syncNodes($('history-results'), matches.slice(0, historyLimit), agent => JSON.stringify([
    agent.id, agent.title, agent.directory, lastActivity(agent),
  ]), agent => {
    const open = button('', () => {
      workspace = agent.directory ?? null;
      $('search').value = '';
      $('active-only').checked = false;
      $('history-dialog').close();
      selectSession(agent.id);
    });
    open.append(node('strong', agent.title), node('small', `${historyDate.format(lastActivity(agent))} · ${agent.directory ?? '未知工作目录'}`));
    return open;
  });
  $('history-result-count').textContent = matches.length ? `找到 ${matches.length} 个旧会话` : '没有找到符合条件的旧会话。';
  $('history-more').hidden = matches.length <= historyLimit;
}

function sessionTree(agents, matches, revealMatches) {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const selectedPath = new Set();
  for (let id = selected; id && !selectedPath.has(id); id = byId.get(id)?.parentId) selectedPath.add(id);
  const included = new Map(matches.map(agent => [agent.id, agent]));
  for (const agent of included.values()) {
    const parent = byId.get(agent.parentId);
    if (parent && !included.has(parent.id)) included.set(parent.id, parent);
  }
  const branches = new Map();
  const ordered = [...included.values()].sort((a,b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id));
  for (const agent of ordered) {
    if (!included.has(agent.parentId)) continue;
    if (!branches.has(agent.parentId)) branches.set(agent.parentId, []);
    branches.get(agent.parentId).push(agent);
  }
  const rows = [];
  const visited = new Set();
  function visit(agent, depth, visible) {
    if (visited.has(agent.id)) return;
    visited.add(agent.id);
    const children = branches.get(agent.id) ?? [];
    const open = children.length > 0 && (revealMatches || expandedSessions.has(agent.id));
    if (visible) rows.push({agent, depth, open, hasChildren:children.length > 0});
    if (!visible || !open) {
      for (const child of children) visit(child, depth + 1, false);
      return;
    }
    // Stable sort keeps creation order within each group; live status is not a sort key.
    const ranked = [...children].sort((a, b) => Number(Boolean(b.lastConversationAt)) - Number(Boolean(a.lastConversationAt)));
    const preview = ranked.slice(0, childPreviewLimit);
    const overflow = ranked.slice(childPreviewLimit);
    const selectedIndex = overflow.findIndex(child => selectedPath.has(child.id));
    if (selectedIndex >= 0) {
      const [current] = overflow.splice(selectedIndex, 1);
      overflow.unshift(preview.pop());
      preview.push(current);
    }
    for (const child of preview) visit(child, depth + 1, true);
    if (!overflow.length) return;
    const expanded = expandedChildOverflow.has(agent.id);
    rows.push({agent, depth:depth + 1, open:expanded, overflow:overflow.length});
    for (const child of overflow) visit(child, depth + 1, expanded);
  }
  for (const agent of ordered) if (!included.has(agent.parentId)) visit(agent, 0, true);
  for (const agent of ordered) visit(agent, 0, true);
  return rows;
}

// Reuse unchanged cards so a live update doesn't disturb the current interaction.
function syncNodes(container, rows, key, create, update) {
  const old = new Map([...container.children].map(child => [child.dataset.key, child]));
  const desired = rows.map(row => {
    const value = key(row);
    const child = old.get(value) ?? create(row);
    update?.(row, child);
    child.dataset.key = value;
    return child;
  });
  const keep = new Set(desired);
  for (const child of [...container.children]) if (!keep.has(child)) child.remove();
  desired.forEach((child, index) => {
    if (container.children[index] !== child) container.insertBefore(child, container.children[index] ?? null);
  });
}

async function api(path, body) {
  const options = { signal: AbortSignal.timeout(12000) };
  if (body != null) Object.assign(options, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
  const response = await fetch(path, options);
  if (response.status === 204) return;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（HTTP ${response.status}）`);
  return data;
}

let pickerDirectory = null;
let pickerModels = [];
let pickerDefaultModel = null;
let pickerSelectedModel = null;
let pickerVariant = '';
let pickerVersion = 0;
let creating = false;
let createAttempt;
let createMode = 'session';
const scheduleZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const switchingModels = new Set();
const recentModelChanges = new Map();
let sessionModels = [];
let sessionModelDraft = null;
let sessionModelsRequest = 0;

function pickerFeedback(message, failed = Boolean(message) && message !== '正在提交…') {
  setFeedback($('create-feedback'), message, failed);
}

function sameModel(a, b) {
  return a?.id === b?.id && a?.providerID === b?.providerID;
}

function modelVariant(model) {
  return model?.variant === 'default' ? '' : model?.variant ?? '';
}

function modelRef(model, variant) {
  return model ? { id:model.id, providerID:model.providerID, ...(variant ? { variant } : {}) } : null;
}

function renderModelDepth(container, model, variant, change, defaultLabel = '默认') {
  const variants = [...new Set([...(model?.variants ?? []).filter(value => value !== 'default'), ...(variant ? [variant] : [])])];
  container.hidden = !variants.length;
  container.replaceChildren();
  if (!variants.length) return;
  const options = [{ value:'', label:defaultLabel }, ...variants.map(value => ({ value, label:value }))];
  const choice = makeChoice('思考深度', options, [variant], { allowEmpty:false, onChange:values => change(values[0] ?? '') });
  container.append(choice.picker);
}

function renderCreateDepth() {
  const model = pickerSelectedModel ?? pickerModels.find(model => sameModel(model, pickerDefaultModel));
  const inherited = !pickerSelectedModel && modelVariant(pickerDefaultModel);
  renderModelDepth($('create-model-depth'), model, pickerVariant, value => { pickerVariant = value; }, inherited ? `默认 · ${inherited}` : '默认');
}

function renderModels() {
  const list = $('model-options');
  const defaultLabel = pickerDefaultModel ? `使用默认模型 · ${modelName(pickerDefaultModel)}` : '使用工作区默认模型';
  const model = pickerSelectedModel;
  $('model-choice-label').textContent = model ? `${model.name || model.id} · ${model.providerID}` : defaultLabel;
  if ($('model-panel').hidden) return;

  const addOption = (label, model) => {
    const option = button(label, () => {
      if (pickerSelectedModel !== model) pickerVariant = '';
      pickerSelectedModel = model;
      closeModelPicker(true);
      renderModels();
      renderCreateDepth();
    });
    option.className = 'choice-option';
    option.setAttribute('aria-pressed', pickerSelectedModel === model);
    if (model) option.title = `${model.providerID} / ${model.id}`;
    return option;
  };
  renderModelOptions(list, $('model-search'), pickerModels, addOption, [addOption(defaultLabel, null)]);
}

function renderModelOptions(list, search, models, addOption, items = []) {
  const filter = search.value.trim().toLowerCase();
  const matches = models.filter(model => `${model.name ?? ''} ${model.id} ${model.providerID}`.toLowerCase().includes(filter));
  let provider;
  for (const model of matches) {
    if (model.providerID !== provider) {
      provider = model.providerID;
      items.push(node('div', provider, 'model-provider'));
    }
    items.push(addOption(model.name || model.id, model));
  }
  if (filter && !matches.length) items.push(node('small', '没有匹配的模型', 'model-empty'));
  if (list.contains(document.activeElement)) search.focus();
  list.replaceChildren(...items);
  list.scrollTop = 0;
}

async function workspaceModels(directory) {
  const result = await api(`/api/workspace/models?${new URLSearchParams({ directory })}`);
  result.models.sort((a,b) => a.providerID.localeCompare(b.providerID) || (a.name || a.id).localeCompare(b.name || b.id));
  return result;
}

function renderSessionModels() {
  renderModelOptions($('session-model-options'), $('session-model-search'), sessionModels, (label, model) => {
    const active = sameModel(model, sessionModelDraft);
    const option = button(label, () => {
      if (!active) {
        const current = sessionModel(selectedAgent);
        sessionModelDraft = { ...model, variant:sameModel(model, current) ? modelVariant(current) : '' };
      }
      for (const item of $('session-model-options').querySelectorAll('.choice-option')) item.setAttribute('aria-pressed', item === option);
      renderSessionDepth();
    });
    option.className = 'choice-option';
    option.title = `${model.providerID} / ${model.id}`;
    option.setAttribute('aria-pressed', active);
    return option;
  });
}

function renderSessionDepth() {
  const draft = sessionModelDraft;
  $('session-model-apply').disabled = !draft;
  renderModelDepth($('session-model-depth'), draft, draft?.variant ?? '', value => { draft.variant = value; });
}

function sessionModel(agent) {
  return recentModelChanges.get(agent?.id)?.model ?? agent?.model;
}

async function loadSessionModels() {
  const directory = selectedAgent?.directory;
  if (!directory) return;
  const version = ++sessionModelsRequest;
  const search = $('session-model-search');
  const list = $('session-model-options');
  search.value = '';
  search.readOnly = true;
  sessionModels = [];
  sessionModelDraft = null;
  renderSessionDepth();
  list.replaceChildren(node('small', '正在加载工作区模型…', 'model-empty'));
  try {
    const result = await workspaceModels(directory);
    if (version !== sessionModelsRequest) return;
    sessionModels = result.models;
    const current = sessionModel(selectedAgent);
    const entry = sessionModels.find(model => sameModel(model, current));
    if (entry) sessionModelDraft = { ...entry, variant:modelVariant(current) };
    renderSessionDepth();
    if (sessionModels.length) renderSessionModels();
    else list.replaceChildren(node('small', '暂无可选模型。可以关闭后重新打开。', 'model-empty'));
  } catch (error) {
    if (version === sessionModelsRequest) list.replaceChildren(node('small', error.message, 'model-empty error-message'));
  } finally {
    if (version === sessionModelsRequest) search.readOnly = false;
  }
}

async function switchSessionModel() {
  const id = selected;
  const draft = sessionModelDraft;
  if (!id || !draft || switchingModels.has(id)) return;
  const model = modelRef(draft, draft.variant);
  const current = sessionModel(selectedAgent);
  if (sameModel(model, current) && modelVariant(model) === modelVariant(current)) {
    closeChoice($('session-model-picker'), true);
    return;
  }
  const trigger = $('session-model-trigger');
  const feedback = $('session-model-feedback');
  closeChoice($('session-model-picker'), true);
  switchingModels.add(id);
  trigger.disabled = true;
  setFeedback(feedback, '正在切换模型…');
  try {
    await api(`/api/session/${encodeURIComponent(id)}/model`, { model });
    recentModelChanges.set(id, { model, expires:Date.now() + 15000 });
    if (selected === id) {
      $('session-model-label').textContent = modelName(model);
      feedback.textContent = `已应用 ${draft.name || model.id} · ${model.variant || '默认思考深度'}，从下一次模型调用起生效。`;
    }
  } catch (error) {
    if (selected === id) setFeedback(feedback, error.message, true);
  } finally {
    switchingModels.delete(id);
    if (selected === id) trigger.disabled = false;
  }
}

function closeModelPicker(restoreFocus = false) {
  closeChoice($('model-picker'), restoreFocus);
}

async function browseWorkspace(path = '') {
  if (creating) return;
  const version = ++pickerVersion;
  pickerDirectory = null;
  pickerModels = [];
  pickerDefaultModel = null;
  $('reload-models').disabled = true;
  $('model-feedback').textContent = '';
  pickerSelectedModel = null;
  pickerVariant = '';
  closeModelPicker();
  renderModels();
  renderCreateDepth();
  $('make-session').disabled = true;
  $('make-folder').disabled = true;
  $('path-up').disabled = true;
  $('folder-list').replaceChildren(node('small', '正在读取目录…'));
  pickerFeedback('');
  try {
    const data = await api(`/api/workspace/directory?${path ? new URLSearchParams({ directory:path }) : ''}`);
    if (version !== pickerVersion) return;
    pickerDirectory = data;
    $('workspace-path').value = data.directory;
    $('path-up').disabled = !data.parent;
    $('make-folder').disabled = false;
    $('make-session').disabled = false;
    $('folder-list').replaceChildren(...(data.folders.length ? data.folders.map(name => button(`▸ ${name}`, () => browseWorkspace(`${data.directory.replace(/\/$/, '')}/${name}`))) : [node('small', '没有子目录。')]));
    loadModels(data.directory, version);
  } catch (error) {
    if (version !== pickerVersion) return;
    if (!pickerDirectory) $('folder-list').replaceChildren(node('small', '无法打开此目录。'));
    pickerFeedback(pickerDirectory ? `${error.message}。可使用默认模型。` : error.message);
  }
}

async function loadModels(directory, version) {
  $('reload-models').disabled = true;
  const feedback = $('model-feedback');
  setFeedback(feedback, '正在加载此工作区的模型…');
  try {
    let result;
    for (const delay of [0, 500, 1500]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (version !== pickerVersion || !$('create-dialog').open) return;
      result = await workspaceModels(directory);
      if (result.models.length) break;
      if (version === pickerVersion) feedback.textContent = '模型仍在初始化，正在重试…';
    }
    if (version !== pickerVersion) return;
    const previous = pickerSelectedModel;
    pickerModels = result.models;
    pickerDefaultModel = result.defaultModel;
    pickerSelectedModel = pickerModels.find(model => model.id === previous?.id && model.providerID === previous?.providerID) ?? null;
    const model = pickerSelectedModel ?? pickerModels.find(model => sameModel(model, pickerDefaultModel));
    if (!model?.variants?.includes(pickerVariant)) pickerVariant = '';
    renderModels();
    renderCreateDepth();
    feedback.textContent = pickerModels.length ? `${pickerModels.length} 个可选模型` : '暂未返回可选模型，可以重新加载或使用默认模型。';
  } catch (error) {
    if (version === pickerVersion) setFeedback(feedback, error.message, true);
  } finally {
    if (version === pickerVersion) $('reload-models').disabled = false;
  }
}

function openCreateDialog(mode) {
  createMode = mode;
  const title = { session:'新建会话', loop:'新建 Loop', schedule:'新建定时任务', collaboration:'新建协作任务' }[mode];
  $('loop-settings').hidden = mode !== 'loop';
  $('schedule-settings').hidden = mode !== 'schedule';
  $('collaboration-settings').hidden = mode !== 'collaboration';
  $('schedule-zone').textContent = `（${scheduleZone}）`;
  $('create-heading').textContent = `✦ ${title}`;
  $('make-session').textContent = { session:'在此目录创建会话', loop:'启动 Loop', schedule:'保存定时任务', collaboration:'生成协作计划' }[mode];
  $('folder-name').value = '';
  $('model-search').value = '';
  const start = workspace && workspace.startsWith('/') ? workspace : selectedAgent?.directory ?? '';
  $('workspace-path').value = start;
  $('create-dialog').showModal();
  browseWorkspace(start);
}
const cadenceChoice = makeChoice('重复周期', [
  { value:'once', label:'只运行一次' }, { value:'daily', label:'每天' }, { value:'weekly', label:'每周同一天' },
], ['once'], { allowEmpty:false });
$('schedule-cadence').append(cadenceChoice.picker);
$('open-create').addEventListener('click', () => openCreateDialog('session'));
$('new-loop').addEventListener('click', () => {
  $('loop-dialog').close();
  openCreateDialog('loop');
});
$('new-schedule').addEventListener('click', () => {
  $('loop-dialog').close();
  openCreateDialog('schedule');
});
$('close-create').addEventListener('click', () => $('create-dialog').close());
$('create-dialog').addEventListener('cancel', event => {
  const open = $('create-dialog').querySelector('.choice-trigger[aria-expanded=true]');
  if (creating || open) event.preventDefault();
  if (open) closeChoice(open.closest('.choice-picker'), true);
});
$('create-dialog').addEventListener('close', () => {
  if ($('create-dialog').open) return;
  ++pickerVersion;
  for (const trigger of $('create-dialog').querySelectorAll('.choice-trigger[aria-expanded=true]')) {
    closeChoice(trigger.closest('.choice-picker'));
  }
});
$('go-path').addEventListener('click', () => browseWorkspace($('workspace-path').value.trim()));
$('workspace-path').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); $('go-path').click(); }
});
$('path-home').addEventListener('click', () => browseWorkspace());
$('path-up').addEventListener('click', () => { if (pickerDirectory?.parent) browseWorkspace(pickerDirectory.parent); });
$('model-search').addEventListener('input', () => renderModels());
$('session-model-search').addEventListener('input', () => {
  if (sessionModels.length) renderSessionModels();
});
wireChoice($('session-model-picker'), loadSessionModels);
$('session-model-apply').addEventListener('click', switchSessionModel);
wireChoice($('model-picker'), () => {
  $('model-search').value = '';
  renderModels();
});
$('reload-models').addEventListener('click', () => {
  if (pickerDirectory && !creating) loadModels(pickerDirectory.directory, pickerVersion);
});
$('make-folder').addEventListener('click', async () => {
  const name = $('folder-name').value.trim();
  if (!pickerDirectory || !name || creating) return;
  if ($('workspace-path').value !== pickerDirectory.directory) { pickerFeedback('请先点击「跳转」确认目录。'); return; }
  const version = pickerVersion;
  $('make-folder').disabled = true;
  try {
    const result = await api('/api/workspace/directory', { directory:pickerDirectory.directory, name });
    if (version !== pickerVersion) return;
    $('folder-name').value = '';
    browseWorkspace(result.directory);
  } catch (error) {
    if (version !== pickerVersion) return;
    $('make-folder').disabled = false;
    pickerFeedback(error.message);
  }
});
$('make-session').addEventListener('click', async () => {
  if (!pickerDirectory || creating) return;
  if ($('workspace-path').value !== pickerDirectory.directory) { pickerFeedback('请先点击「跳转」确认目录。'); return; }
  const directory = pickerDirectory.directory;
  const model = modelRef(pickerSelectedModel ?? (pickerVariant ? pickerDefaultModel : null), pickerVariant);
  const mode = createMode;
  const config = {};
  if (mode === 'collaboration') {
    const second = $('collaboration-directory').value.trim();
    config.goal = $('collaboration-goal').value.trim();
    config.acceptance = $('collaboration-acceptance').value.trim();
    if (!second || !config.goal || !config.acceptance) { pickerFeedback('请填写第二个仓库、总目标和验收条件。'); return; }
    config.directories = [directory, second];
  }
  if (mode === 'loop') {
    config.goal = $('loop-goal').value.trim();
    config.completion = $('loop-completion').value.trim();
    if (!config.goal || !config.completion) { pickerFeedback('请填写总目标和完成条件。'); return; }
    for (const [field, key] of [['loop-interval', 'intervalSeconds'], ['loop-rounds', 'maxRounds'], ['loop-minutes', 'maxMinutes']]) {
      if (!$(field).reportValidity()) return;
      config[key] = $(field).valueAsNumber;
    }
  }
  if (mode === 'schedule') {
    for (const field of ['schedule-name', 'schedule-prompt', 'schedule-start']) {
      if (!$(field).reportValidity()) return;
    }
    config.name = $('schedule-name').value.trim();
    config.prompt = $('schedule-prompt').value.trim();
    config.cadence = cadenceChoice.values()[0];
    config.start = `${$('schedule-start').value}:00`;
    config.tz = scheduleZone;
  }
  const key = JSON.stringify([directory, model, mode, config]);
  const prefix = { session:'ses_', loop:'ses_loop_', schedule:'sched_', collaboration:'collab_' }[mode];
  if (createAttempt?.key !== key) createAttempt = { key, id:`${prefix}${crypto.randomUUID().replaceAll('-', '')}` };
  creating = true;
  $('close-create').disabled = true;
  $('make-session').disabled = true;
  pickerFeedback('正在提交…');
  try {
    const endpoint = { session:'/api/session', loop:'/api/loops', schedule:'/api/schedules', collaboration:'/api/collaboration' }[mode];
    const session = await api(endpoint, { id:createAttempt.id, directory, model, ...config });
    createAttempt = undefined;
    if (mode !== 'session') {
      $('create-dialog').close();
      if (mode === 'collaboration') {
        for (const field of ['collaboration-directory', 'collaboration-goal', 'collaboration-acceptance']) $(field).value = '';
        openCollaboration();
        return;
      }
      if (mode === 'schedule') {
        for (const field of ['schedule-name', 'schedule-prompt', 'schedule-start']) $(field).value = '';
        cadenceChoice.set(['once']);
      }
      openLoopDialog(mode === 'schedule');
      return;
    }
    snapshot ??= { agents:[], warnings:[], updatedAt:Date.now() };
    if (!snapshot.agents.some(agent => agent.id === session.id)) snapshot.agents.unshift(session);
    $('create-dialog').close();
    selectSession(session.id);
    $('draft').focus();
  } catch (error) {
    pickerFeedback(error.message);
  } finally {
    creating = false;
    $('close-create').disabled = false;
    $('make-session').disabled = !pickerDirectory;
  }
});

const loopLabels = { starting:'启动中', running:'运行中', waiting:'等你处理', interval:'等待下一轮', needs_input:'等你补充', done:'已完成', stopping:'正在停止', stopped:'已停止', limit:'达到上限', failed:'已停止 · 本轮异常' };

const collaborationOrders = { parallel:'两个仓库并行', first_then_second:'仓库 1 → 仓库 2', second_then_first:'仓库 2 → 仓库 1' };
const collaborationVerdicts = { pass:'通过', rework:'需返工', needs_input:'等主人决定' };

function openCollaboration() {
  $('collaboration-feedback').textContent = '';
  $('collaboration-dialog').showModal();
  refreshCollaboration();
}
$('open-collaboration').addEventListener('click', openCollaboration);
$('new-collaboration').addEventListener('click', () => {
  $('collaboration-dialog').close();
  openCreateDialog('collaboration');
});

let collaborationLoading = false;
async function refreshCollaboration() {
  if (!$('collaboration-dialog').open || collaborationLoading) return;
  collaborationLoading = true;
  try {
    const tasks = await api('/api/collaboration');
    const rows = tasks.reverse().map(task => ({ task, sessions:task.steps.map((_, index) => {
      const id = `ses_${task.input.id}_${index}`;
      return snapshot?.agents.find(agent => agent.id === id && agent.canReply)?.status ?? null;
    }) }));
    syncNodes($('collaboration-list'), rows.length ? rows : [null], row => JSON.stringify(row), row => {
      if (!row) return node('small', '还没有协作任务。用两个仓库试一次分工、交接和验收。');
      const { task, sessions } = row;
      const { input, plan, steps, reports, review } = task;
      const card = node('article', '', 'collaboration-card');
      card.append(node('h3', input.goal), node('small', `验收条件：${input.acceptance}`));
      if (plan) card.append(node('strong', `派工顺序：${collaborationOrders[plan.order]}`));
      const names = ['主 Agent · 拆分', '仓库 1 · 实施', '仓库 2 · 实施', '独立验收'];
      for (const [index, name] of names.entries()) {
        const stage = node('div', '', 'collaboration-stage');
        const step = steps[index];
        const result = index === 0 ? plan : index === 3 ? review : reports[index - 1];
        const status = result?.decision === 'needs_input' ? '等主人决定' : result ? '已交付' : step.error ? '停止推进' : sessions[index] === 'waiting' ? '等主人处理' : step.sent ? '已派发' : step.submitting ? '正在投递' : '尚未派发';
        stage.append(node('strong', `${name} · ${status}`));
        if (index === 1 || index === 2) {
          stage.append(node('small', input.directories[index - 1]));
          if (plan) stage.append(node('p', plan.assignments[index - 1]));
          if (result?.decision === 'delivered') stage.append(node('small', `交接：${result.summary}\n文件：${result.files}\n测试：${result.tests}`));
          if (result?.decision === 'needs_input') stage.append(node('p', `等主人决定：${result.question}\n${result.summary}`));
        }
        if (index === 3 && review) stage.append(node('p', `${collaborationVerdicts[review.verdict]}：${review.summary}`));
        if (step.error) stage.append(node('small', step.error, 'error-message'));
        if (step.dispatch_note) stage.append(node('small', `投递待确认：${step.dispatch_note}`));
        if (sessions[index]) stage.append(button('打开会话', () => {
          $('collaboration-dialog').close();
          selectSession(`ses_${input.id}_${index}`);
        }));
        card.append(stage);
      }
      if (!review) {
        const actions = node('div', '', 'actions');
        if (plan && !task.approved && !task.paused) actions.append(button('确认计划并派工', event => collaborationAction(input.id, 'approve', {}, event.currentTarget)));
        actions.append(button(task.paused ? '继续派工' : '暂停后续派工', event => collaborationAction(input.id, 'pause', !task.paused, event.currentTarget)));
        if (task.paused) actions.append(node('small', '已暂停后续派工，已发出的会话仍可继续。'));
        card.append(actions);
      }
      return card;
    });
  } catch (error) {
    setFeedback($('collaboration-feedback'), error.message, true);
  } finally {
    collaborationLoading = false;
  }
}

async function collaborationAction(id, action, body, control) {
  control.disabled = true;
  $('collaboration-feedback').textContent = '';
  try {
    await api(`/api/collaboration/${encodeURIComponent(id)}/${action}`, body);
    await refreshCollaboration();
  } catch (error) {
    setFeedback($('collaboration-feedback'), error.message, true);
  } finally {
    control.disabled = false;
  }
}

function openLoopDialog(schedules = false) {
  $('loop-feedback').textContent = '';
  $('loop-dialog').showModal();
  showTaskPanel(schedules);
}
$('open-loops').addEventListener('click', () => openLoopDialog());

function showTaskPanel(schedules) {
  $('loop-panel').hidden = schedules;
  $('schedule-panel').hidden = !schedules;
  $('show-loops').setAttribute('aria-pressed', !schedules);
  $('show-schedules').setAttribute('aria-pressed', schedules);
  if (schedules) refreshSchedules();
  else refreshLoops();
}
$('show-loops').addEventListener('click', () => showTaskPanel(false));
$('show-schedules').addEventListener('click', () => showTaskPanel(true));

let loopsPending = false;
async function refreshLoops() {
  if (loopsPending || !$('loop-dialog').open || $('loop-panel').hidden) return;
  loopsPending = true;
  try {
    const loops = await api('/api/loops');
    if ($('loop-dialog').open) {
      $('loop-feedback').textContent = loops.length ? '' : '暂无 Loop 任务。';
      syncNodes($('loop-runs'), loops, entry => JSON.stringify([entry, Boolean(snapshot?.agents.some(agent => agent.id === entry.sessionId))]), renderLoop);
    }
  } catch (error) {
    if ($('loop-dialog').open) setFeedback($('loop-feedback'), error.message, true);
  } finally {
    loopsPending = false;
  }
}

let schedulesPending = false;
async function refreshSchedules() {
  if (schedulesPending || !$('loop-dialog').open || $('schedule-panel').hidden) return;
  schedulesPending = true;
  const feedback = $('schedule-feedback');
  const list = $('schedule-runs');
  if (!list.children.length && !feedback.textContent) feedback.textContent = '正在加载定时任务…';
  try {
    const schedules = await api('/api/schedules');
    if (!$('loop-dialog').open || $('schedule-panel').hidden) return;
    setFeedback(feedback, schedules.length ? '' : '暂无定时任务。');
    syncNodes(list, schedules, entry => JSON.stringify([entry, snapshot?.agents.some(agent => agent.id === entry.sessionId)]), renderSchedule);
  } catch (error) {
    setFeedback(feedback, `无法读取定时任务：${error.message}`, true);
  } finally {
    schedulesPending = false;
  }
}

function renderSchedule(entry) {
  const card = node('section', '', 'loop-run');
  const labels = { active:'已启用', paused:'已暂停', done:'已结束' };
  const trigger = entry.trigger;
  const cadence = entry.local
    ? `${{ once:'单次', daily:'每天', weekly:'每周' }[trigger.cadence]} · ${trigger.start.replace('T', ' ').slice(0, 16)}`
    : { at:`一次 · ${trigger.at}`, every:`每隔 · ${trigger.every}`, cron:`Cron · ${trigger.cron}` }[trigger.type];
  card.append(node('strong', entry.name || entry.id), node('small', [entry.running ? '运行中' : labels[entry.status] ?? entry.status, cadence, entry.tz].filter(Boolean).join(' · ')));
  if (entry.directory) card.append(node('small', entry.directory));
  if (Number.isFinite(entry.nextDueAt)) card.append(node('small', `下次运行：${historyDate.format(entry.nextDueAt)}`));
  if (Number.isFinite(entry.lastRunAt)) {
    const outcomes = { fired:'已触发', succeeded:'已完成', late:'延迟', skipped:'已跳过', failed:'失败', expired:'已过期' };
    card.append(node('small', `上次运行：${historyDate.format(entry.lastRunAt)}${entry.lastOutcome ? ` · ${outcomes[entry.lastOutcome] ?? entry.lastOutcome}` : ''}`));
  }
  if (entry.note) card.append(node('small', entry.note));
  if (entry.local) {
    const actions = node('div', '', 'actions');
    if (entry.sessionId && snapshot?.agents.some(agent => agent.id === entry.sessionId)) {
      actions.append(button('打开最近会话', () => { $('loop-dialog').close(); selectSession(entry.sessionId); }));
    }
    if ((entry.status === 'active' && Number.isFinite(entry.nextDueAt)) || (entry.status === 'paused' && entry.canResume)) {
      const paused = entry.status === 'active';
      const toggle = button(paused ? '暂停' : '恢复', async () => {
        toggle.disabled = true;
        try {
          await api(`/api/schedules/${encodeURIComponent(entry.id)}/pause`, { paused });
          refreshSchedules();
        } catch (error) {
          setFeedback($('schedule-feedback'), error.message, true);
        } finally {
          toggle.disabled = false;
        }
      });
      actions.append(toggle);
    }
    if (actions.childElementCount) card.append(actions);
  }
  return card;
}

function renderLoop(entry) {
  const card = node('section', '', 'loop-run');
  card.append(node('strong', entry.goal), node('small', `${loopLabels[entry.status]} · 第 ${entry.round} / ${entry.maxRounds} 轮`));
  if (entry.note) card.append(node('p', entry.note));
  if (entry.history.length) {
    const history = node('ol');
    for (const round of entry.history) {
      const decision = { continue:'继续', done:'完成', needs_input:'需要补充' }[round.decision];
      const item = node('li', `${decision}：${round.summary}`);
      if (round.next) item.append(node('p', `下一步：${round.next}`, 'muted'));
      if (round.question) item.append(node('p', `需要确认：${round.question}`, 'muted'));
      history.append(item);
    }
    card.append(history);
  }
  const actions = node('div', '', 'actions');
  const open = button('打开会话', () => { $('loop-dialog').close(); selectSession(entry.sessionId); });
  open.disabled = !snapshot?.agents.some(agent => agent.id === entry.sessionId);
  actions.append(open);
  if (['starting', 'running', 'waiting', 'interval', 'needs_input'].includes(entry.status)) {
    const stop = button('停止 Loop', () => loopAction(entry.id, 'stop', {}, stop));
    actions.append(stop);
  }
  card.append(actions);
  if (entry.status === 'needs_input') {
    const answer = node('textarea');
    answer.rows = 2;
    answer.maxLength = 4000;
    answer.setAttribute('aria-label', '给 Loop 补充信息');
    const resume = button('补充并继续', () => {
      if (answer.value.trim()) loopAction(entry.id, 'resume', { text:answer.value }, resume);
      else answer.focus();
    });
    card.append(answer, resume);
  }
  return card;
}

async function loopAction(id, action, body, control) {
  control.disabled = true;
  $('loop-feedback').textContent = '';
  try {
    await api(`/api/loops/${encodeURIComponent(id)}/${action}`, body);
    refreshLoops();
  } catch (error) {
    setFeedback($('loop-feedback'), error.message, true);
  } finally {
    control.disabled = false;
  }
}

function selectSession(id) {
  if (selected === id) return;
  selected = id;
  ++sessionModelsRequest;
  closeChoice($('session-model-picker'));
  $('session-model-feedback').textContent = '';
  selectedMemories = [];
  const byId = new Map(snapshot?.agents.map(agent => [agent.id, agent]));
  selectedAgent = byId.get(id) ?? null;
  const ancestors = new Set([id]);
  for (let parent = selectedAgent?.parentId; parent && !ancestors.has(parent); parent = byId.get(parent)?.parentId) {
    ancestors.add(parent);
    expandedSessions.add(parent);
  }
  localStorage.setItem('opencode-board-session', id);
  detailCache = null;
  chatHistory = { ids:[], messages:[], cursor:null, loading:false, error:false, paged:false };
  context = null;
  contextRequestedAt = -Infinity;
  ++contextRequest;
  $('compact-feedback').textContent = '';
  renderContext();
  detailKey = '';
  requestsKey = '';
  ++detailVersion;
  detailPending = false;
  const canReply = selectedAgent?.canReply;
  $('history').replaceChildren(node('small', canReply ? '正在加载…' : 'OpenCode 尚未提供此会话的详情。'));
  updateJumpToLatest();
  $('requests').replaceChildren();
  $('queued-messages').replaceChildren();
  setShellMode(false);
  $('send-status').textContent = '';
  renderBoard();
  refreshDetail();
  if (matchMedia('(max-width: 760px)').matches) $('detail-heading').scrollIntoView();
}

async function refreshDetail() {
  const id = selected;
  if (!id || !selectedAgent?.canReply) return;
  refreshContext(id);
  if (detailPending) return;
  const version = ++detailVersion;
  detailPending = true;
  try {
    const data = await api(`/api/session/${encodeURIComponent(id)}`);
    if (version !== detailVersion) return;
    mergeLatestMessages(data);
    detailCache = data;
    renderDetail(data);
  } catch (error) {
    if (version !== detailVersion) return;
    const history = $('history');
    if (!detailCache) history.replaceChildren();
    if (!history.querySelector('.detail-error')) history.prepend(node('small', error.message, 'detail-error'));
  } finally {
    if (version === detailVersion) detailPending = false;
  }
}

function mergeLatestMessages(page) {
  const state = chatHistory;
  const overlap = page.messageIds.find(id => state.ids.includes(id));
  if (!page.olderCursor || overlap === undefined) {
    state.ids = page.messageIds;
    state.messages = page.messages;
    state.cursor = page.olderCursor;
    state.error = false;
    state.paged = false;
    return;
  }
  const prefix = new Set(state.ids.slice(0, state.ids.indexOf(overlap)));
  state.ids = [...prefix, ...page.messageIds];
  state.messages = [...state.messages.filter(message => prefix.has(message.id)), ...page.messages];
}

function loadHistoryAtTop() {
  if ($('history').scrollTop <= 24 && !chatHistory?.error) loadOlderHistory();
}

async function loadOlderHistory() {
  const state = chatHistory;
  if (!state?.cursor || state.loading) return;
  const cursor = state.cursor;
  const id = selected;
  state.loading = true;
  state.error = false;
  updateHistoryButton();
  let addedMessages = false;
  try {
    const page = await api(`/api/session/${encodeURIComponent(id)}/history?cursor=${encodeURIComponent(cursor)}`);
    if (state !== chatHistory || cursor !== state.cursor) return;
    const seen = new Set(state.ids);
    const older = page.messages.filter(message => !seen.has(message.id));
    addedMessages = older.length > 0;
    state.ids = [...page.messageIds.filter(id => !seen.has(id)), ...state.ids];
    state.messages = [...older, ...state.messages];
    state.cursor = page.olderCursor === cursor ? null : page.olderCursor;
    state.paged = true;
    renderHistory(detailCache.warnings, true);
  } catch {
    if (state === chatHistory && cursor === state.cursor) state.error = true;
  } finally {
    state.loading = false;
    if (state === chatHistory) {
      updateHistoryButton();
      const history = $('history');
      if (!addedMessages || history.scrollHeight <= history.clientHeight) loadHistoryAtTop();
    }
  }
}

function distanceFromLatest(history) {
  return history.scrollHeight - history.scrollTop - history.clientHeight;
}

function updateJumpToLatest() {
  const history = $('history');
  $('jump-to-latest').hidden = distanceFromLatest(history) <= Math.min(240, history.clientHeight / 2);
}

$('history').addEventListener('scroll', () => {
  loadHistoryAtTop();
  updateJumpToLatest();
}, { passive:true });
new ResizeObserver(updateJumpToLatest).observe($('history'));
$('jump-to-latest').addEventListener('click', () => {
  const history = $('history');
  history.focus({ preventScroll:true });
  history.scrollTop = history.scrollHeight;
  updateJumpToLatest();
});

function updateHistoryButton() {
  const control = $('history-page');
  if (!control) return;
  const { cursor, loading, error, paged } = chatHistory;
  control.hidden = !cursor && !paged;
  control.disabled = loading || !cursor;
  control.textContent = loading ? '正在加载更早的消息…' : error ? '加载失败，点击重试' : cursor ? '加载更早的消息' : '已到最早的记录';
}

function renderDetail(data) {
  renderContext();
  renderQueue(data.queued ?? []);
  renderHistory(data.warnings);
  const history = $('history');
  if (history.scrollHeight <= history.clientHeight) loadHistoryAtTop();
  const pendingKey = JSON.stringify([data.permissions, data.forms]);
  if (pendingKey !== requestsKey && !requestsBusy) {
    requestsKey = pendingKey;
    $('requests').replaceChildren(...(data.permissions ?? []).map(permissionCard), ...(data.forms ?? []).map(formCard));
  }
}

function memoryBookmark(label, text) {
  const remember = button('', () => openMemory('edit', text()));
  remember.className = 'remember-message';
  remember.title = label;
  remember.setAttribute('aria-label', label);
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('shape-rendering', 'crispEdges');
  icon.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(icon.namespaceURI, 'use');
  shape.setAttribute('href', '#pixel-bookmark');
  icon.append(shape);
  remember.append(icon);
  return remember;
}

function renderHistory(warnings, prepending = false) {
  const { messages } = chatHistory;
  const key = JSON.stringify([messages, warnings]);
  const history = $('history');
  const top = history.getBoundingClientRect().top;
  const follow = !prepending && (!detailKey || distanceFromLatest(history) < 40);
  const anchor = follow ? null : [...history.querySelectorAll('.message')].find(item => item.getBoundingClientRect().bottom > top);
  const anchorTop = anchor?.getBoundingClientRect().top;
  history.querySelector('.detail-error')?.remove();
  if (key !== detailKey) {
    detailKey = key;
    const rows = [{ key:'pager' }, ...warnings.map((text, index) => ({ key:`warning-${index}-${text}`, text }))];
    if (messages.length) rows.push(...messages.map(message => ({ key:JSON.stringify(message), message })));
    else rows.push({ key:'empty', text:'暂无对话记录' });
    syncNodes(history, rows, row => row.key, ({ key, text, message }) => {
      if (key === 'pager') {
        const control = button('加载更早的消息', loadOlderHistory);
        control.id = 'history-page';
        return control;
      }
      if (!message) return node('small', text);
      const item = node('article', '', `message ${message.type}`);
      item.dataset.messageId = message.id;
      const author = chatAuthors[message.type];
      const heading = node('div', '', 'message-heading');
      heading.append(node('small', `${author}${message.created ? ` · ${time.format(message.created)}` : ''}`));
      item.append(heading);
      const memoryParts = [];
      for (const part of message.parts) {
        if (part.type === 'text') {
          item.append(node('p', part.text));
          if (part.text) memoryParts.push(part.text);
        }
        if (part.type === 'markdown') {
          const content = node('div', '', 'markdown');
          // The Rust renderer escapes raw HTML and sanitizes the resulting markup.
          content.innerHTML = part.html;
          memoryParts.push(part.text ?? content.textContent);
          for (const link of content.querySelectorAll('a[href]')) link.target = '_blank';
          addCodeCopyButtons(content);
          item.append(content);
        }
        if (part.type === 'tool') {
          const summary = [toolLabel(part.name), part.target, toolStates[part.status] ?? part.status].filter(Boolean).join(' · ');
          item.append(node('p', summary, 'muted'));
        }
        if (part.type === 'outcome') {
          const failed = part.outcome === 'failed';
          const label = outcomes[part.outcome] ?? part.outcome;
          const reason = openCodeError(part.error);
          const status = node('p', reason ? `${label}\n${reason}` : label, failed ? 'error-message' : 'muted');
          if (message.created != null) status.dataset.inboxOutcome = `${message.created}:${part.outcome}`;
          item.append(status);
        }
        if (part.type === 'skills') {
          const chips = node('div', '', 'skill-chips');
          chips.append(...part.ids.map(id => node('span', `@${id}`)));
          item.append(chips);
        }
        if (part.type === 'shell') {
          item.append(node('p', `$ ${part.command}`));
          const status = { running:'运行中', exited:'已退出', timeout:'超时', killed:'已终止' }[part.status];
          const summary = [status, part.exit == null ? '' : `退出码 ${part.exit}`, part.truncated ? '输出已截断' : ''].filter(Boolean).join(' · ');
          if (summary) item.append(node('small', summary));
          if (part.output) item.append(node('pre', part.output, 'shell-output'));
        }
      }
      const memoryText = memoryParts.join('\n\n');
      if (memoryText.trim()) heading.append(memoryBookmark('记住这条消息', () => memoryText));
      return item;
    });
  }
  updateHistoryButton();
  if (follow) history.scrollTop = history.scrollHeight;
  else if (anchor) {
    const current = anchor.isConnected ? anchor : history.querySelector(`[data-message-id="${CSS.escape(anchor.dataset.messageId)}"]`);
    if (current) history.scrollTop += current.getBoundingClientRect().top - anchorTop;
  }
  updateJumpToLatest();
  markVisibleInboxUpdatesRead();
}

function addCodeCopyButtons(content) {
  for (const code of content.querySelectorAll('pre > code')) {
    const pre = code.parentElement;
    const block = node('div', '', 'code-block');
    const toolbar = node('div', '', 'code-block-toolbar');
    let reset;
    const copy = button('复制', async () => {
      clearTimeout(reset);
      try {
        await navigator.clipboard.writeText(code.textContent);
        copy.textContent = '已复制 ✓';
      } catch {
        copy.textContent = '复制失败';
      }
      reset = setTimeout(() => { copy.textContent = '复制'; }, 1800);
    });
    copy.className = 'session-action copy-code';
    copy.title = '复制这段代码';
    toolbar.append(copy);
    pre.replaceWith(block);
    block.append(toolbar, pre);
  }
}

async function refreshContext(id, force = false) {
  if (!force && performance.now() - contextRequestedAt < 8000) return;
  contextRequestedAt = performance.now();
  const request = ++contextRequest;
  try {
    const usage = await api(`/api/session/${encodeURIComponent(id)}/context`);
    if (request !== contextRequest) return;
    context = usage;
    const pending = compactions.get(id);
    if (pending?.submitted && !detailCache?.compactionPending && Number.isFinite(pending.count) && usage.compactionCount > pending.count) {
      compactions.delete(id);
      $('compact-feedback').textContent = '上下文已压缩。';
    }
  } catch {
    if (request !== contextRequest) return;
    context = { unavailable:true };
  }
  renderContext();
}

function renderContext() {
  const meter = $('context-meter');
  const estimate = context?.estimatedTotal;
  const used = Number.isFinite(estimate) ? estimate : context?.measured;
  const limit = context?.limit;
  const percent = Number.isFinite(used) && limit > 0 ? used / limit * 100 : null;
  let label = context ? '上下文用量暂不可用' : '正在读取上下文…';
  if (Number.isFinite(used)) {
    label = `上下文${Number.isFinite(estimate) ? '估算' : '用量'}：${exact.format(used)}${limit > 0 ? ` / ${exact.format(limit)}` : ''} Token`;
    if (percent !== null) label += ` · ${percent.toFixed(1)}%`;
  }
  $('context-label').textContent = label;
  meter.hidden = percent === null;
  if (percent !== null) meter.value = Math.min(percent, 100);
  const pending = compactions.get(selected);
  const waiting = detailCache?.compactionPending || (pending && performance.now() < pending.until);
  if (pending && !waiting) compactions.delete(selected);
  $('compact').disabled = Boolean(waiting);
  $('compact-label').textContent = waiting ? (pending && !pending.submitted ? '正在提交…' : '等待压缩…') : 'Compact';
}

new ResizeObserver(([entry]) => {
  entry.target.style.setProperty('--meter-width', `${entry.contentRect.width}px`);
}).observe($('context-meter'));

$('compact').addEventListener('click', async () => {
  const id = selected;
  if (!id || !selectedAgent?.canReply || $('compact').disabled) return;
  const pending = { count:context?.compactionCount, until:Infinity };
  compactions.set(id, pending);
  $('compact-feedback').textContent = '正在提交压缩请求…';
  renderContext();
  try {
    await api(`/api/session/${encodeURIComponent(id)}/compact`, { id:`msg_${crypto.randomUUID().replaceAll('-', '')}` });
    pending.submitted = true;
    pending.until = performance.now() + 20000;
    if (selected === id) {
      $('compact-feedback').textContent = '已请求压缩，OpenCode 会在下一次模型调用前处理。';
      refreshDetail();
      refreshContext(id, true);
    }
  } catch (error) {
    compactions.delete(id);
    if (selected === id) setFeedback($('compact-feedback'), error.message, true);
  } finally {
    if (selected === id) renderContext();
  }
});

function renderQueue(queued) {
  const id = selected;
  syncNodes($('queued-messages'), queued, message => JSON.stringify([message, recalling.has(message.id)]), message => {
    const row = node('div', '', 'queued-message');
    const preview = node('small', `排队中 · ${message.text}`);
    preview.title = message.text;
    const recall = button('', () => recallMessage(id, message));
    recall.className = 'session-action recall-button';
    recall.disabled = recalling.has(message.id);
    const icon = node('span', '↶', 'recall-icon');
    icon.setAttribute('aria-hidden', 'true');
    recall.append(icon, document.createTextNode('撤回'));
    row.append(preview, recall);
    return row;
  });
}

async function recallMessage(id, message) {
  if (recalling.has(message.id)) return;
  recalling.add(message.id);
  if (selected === id) $('send-status').textContent = '';
  renderQueue(detailCache?.queued ?? []);
  try {
    await api(`/api/session/${encodeURIComponent(id)}/inbox/${encodeURIComponent(message.id)}/recall`, {});
    // Keep any draft the user has typed while waiting for the cancellation.
    const previous = drafts.get(id);
    const text = previous?.text ? `${previous.text}\n\n${message.text}` : message.text;
    drafts.set(id, { text, sending:previous?.sending });
    if (message.skills?.length) {
      const restored = new Map((draftSkills.get(id) ?? []).map(skill => [skill.id, skill]));
      for (const id of message.skills) if (!restored.has(id)) restored.set(id, { id, name:id });
      draftSkills.set(id, [...restored.values()]);
    }
    if (selected === id) {
      setShellMode(false);
      $('draft').focus();
    }
  } catch (error) {
    if (selected === id) setFeedback($('send-status'), error.message, true);
  } finally {
    recalling.delete(message.id);
    if (selected === id) {
      if (detailCache) {
        detailCache.queued = (detailCache.queued ?? []).filter(item => item.id !== message.id);
        renderQueue(detailCache.queued);
      }
      ++detailVersion;
      detailPending = false;
      refreshDetail();
    }
  }
}

$('interrupt').addEventListener('click', async () => {
  const id = selected;
  if (!id || interrupting.has(id)) return;
  interrupting.add(id);
  renderBoard();
  setFeedback($('send-status'), '正在中断…');
  try {
    const result = await api(`/api/session/${encodeURIComponent(id)}/interrupt`, {});
    if (selected === id) $('send-status').textContent = result.interrupted ? '已中断当前轮次。' : '当前没有可中断的运行。';
  } catch (error) {
    if (selected === id) setFeedback($('send-status'), error.message, true);
  } finally {
    interrupting.delete(id);
    renderBoard();
    if (selected === id) refreshDetail();
  }
});

function permissionCard(permission) {
  const id = selected;
  const card = node('section', '', 'request');
  card.append(node('h3', `待授权：${permission.action}`));
  if (permission.message) card.append(node('p', permission.message));
  if (permission.resources?.length) card.append(node('p', permission.resources.join('\n')));
  const actions = node('div', '', 'actions');
  const feedback = node('p', '', 'feedback');
  for (const [decision, label] of [['once','批准一次'], ['reject','拒绝']]) {
    actions.append(button(label, () => settle(id, card, feedback, `permission/${encodeURIComponent(permission.id)}`, { decision })));
  }
  card.append(actions, feedback);
  return card;
}

function formCard(form) {
  const id = selected;
  const card = node('form', '', 'request');
  card.append(node('h3', form.title || '待填写表单'));
  const fields = form.fields ?? [];
  const supported = ['string','number','integer','boolean','multiselect'];
  if (!fields.length || fields.some(field => !supported.includes(field.type) || field.when?.length || field.custom && field.type === 'multiselect')) {
    card.append(node('p', '此表单含有条件字段、自定义多选或外部步骤，请在 OpenCode 客户端处理。'));
    return card;
  }
  const controls = fields.filter(field => !field.hidden).map(field => {
    const enumerated = field.type === 'multiselect' || field.type === 'boolean' || field.type === 'string' && field.options?.length && !field.custom;
    if (enumerated) {
      const multiple = field.type === 'multiselect';
      const options = field.type === 'boolean' ? [{ value:'true', label:'是' }, { value:'false', label:'否' }] : field.options;
      const initial = multiple && Array.isArray(field.default) ? field.default : field.default == null ? [] : [String(field.default)];
      const choice = makeChoice(field.title || field.key, options ?? [], initial, { multiple });
      choice.picker.classList.add('request-choice');
      if (field.description) choice.trigger.before(node('p', field.description, 'muted'));
      card.append(choice.picker);
      return { field, choice };
    }
    const label = node('label', field.title || field.key);
    if (field.description) label.append(node('p', field.description, 'muted'));
    const input = node('input');
    input.required = Boolean(field.required);
    if (field.type === 'number' || field.type === 'integer') {
      input.type = 'number';
      input.step = field.type === 'integer' ? '1' : 'any';
      if (typeof field.minimum === 'number') input.min = field.minimum;
      if (typeof field.maximum === 'number') input.max = field.maximum;
    }
    if (field.type === 'string') {
      if (['email','date','uri'].includes(field.format)) input.type = field.format === 'uri' ? 'url' : field.format;
      if (field.minLength != null) input.minLength = field.minLength;
      if (field.maxLength != null) input.maxLength = field.maxLength;
      input.placeholder = field.placeholder ?? '';
    }
    input.value = field.default ?? '';
    label.append(input);
    card.append(label);
    return { field, input };
  });
  const feedback = node('p', '', 'feedback');
  feedback.setAttribute('role', 'status');
  card.append(node('button', '提交回复', 'primary'), feedback);
  card.addEventListener('submit', event => {
    event.preventDefault();
    const answer = new Map(fields.filter(field => field.hidden && field.default != null).map(field => [field.key, field.default]));
    for (const { field, input, choice } of controls) {
      const value = input?.value ?? choice.values()[0] ?? '';
      if (choice && field.required && (field.type === 'multiselect' ? !choice.values().length : value === '')) {
        feedback.textContent = `请选择「${field.title || field.key}」。`;
        choice.trigger.focus();
        return;
      }
      if (field.type === 'multiselect') {
        if (choice.values().length) answer.set(field.key, choice.values());
      } else if (value !== '') {
        answer.set(field.key, field.type === 'boolean' ? value === 'true' : input?.type === 'number' ? Number(value) : value);
      }
    }
    settle(id, card, feedback, `form/${encodeURIComponent(form.id)}`, { answer:Object.fromEntries(answer) });
  });
  return card;
}

async function settle(id, card, feedback, path, body) {
  const controls = card.querySelectorAll('button, input');
  for (const control of controls) control.disabled = true;
  setFeedback(feedback, '正在提交…');
  requestsBusy++;
  try {
    await api(`/api/session/${encodeURIComponent(id)}/${path}`, body);
    card.replaceChildren(node('p', '已提交'));
  } catch (error) {
    setFeedback(feedback, error.message, true);
    for (const control of controls) control.disabled = false;
  } finally {
    requestsBusy--;
    refreshDetail();
  }
}

let memoryEntries = [];
let memoryChecks = new Set();
let memoryMode;
let memoryWorkspace;
let memoryEditing;
let memoryBusy = false;
let memoryVersion = 0;

function updateMemoryPreview() {
  $('use-memory').hidden = shellMode;
  $('memory-preview').hidden = shellMode || !selectedMemories.length;
  $('memory-preview-label').textContent = `本轮引用 ${selectedMemories.length} 条记忆（随消息发送）`;
  $('memory-preview-list').replaceChildren(...selectedMemories.map(entry => node('li', entry.text)));
}

function renderMemory() {
  const picking = memoryMode === 'pick';
  $('apply-memory').hidden = !picking;
  const entries = picking ? memoryEntries.filter(entry => !entry.workspace || entry.workspace === memoryWorkspace) : memoryEntries;
  const cards = entries.map(entry => {
    const card = node('section', '', entry.workspace ? 'memory-card workspace-memory' : 'memory-card');
    const heading = node('div', '', 'memory-card-heading');
    heading.append(node('small', entry.workspace ? '工作区' : '个人', 'memory-scope'));
    if (entry.workspace) heading.append(node('small', entry.workspace, 'memory-path'));
    card.append(heading, node('p', entry.text));
    const actions = node('div', '', 'actions');
    if (picking) {
      const label = node('label');
      const check = node('input');
      check.type = 'checkbox';
      check.checked = memoryChecks.has(entry.id);
      check.addEventListener('change', () => {
        if (check.checked && memoryChecks.size >= 5) {
          check.checked = false;
          $('memory-feedback').textContent = '每轮最多引用 5 条记忆。';
          return;
        }
        if (check.checked) memoryChecks.add(entry.id);
        else memoryChecks.delete(entry.id);
        $('memory-feedback').textContent = '';
      });
      label.append(check, document.createTextNode(' 本轮引用'));
      actions.append(label);
    } else {
      actions.append(button('编辑', () => editMemory(entry)), button('删除', async () => {
        if (memoryBusy || !confirm('删除这条本地记忆？')) return;
        memoryBusy = true;
        try {
          await api(`/api/memory/${encodeURIComponent(entry.id)}/delete`, { updatedAt:entry.updatedAt });
          memoryEntries = memoryEntries.filter(item => item.id !== entry.id);
          selectedMemories = selectedMemories.filter(item => item.id !== entry.id);
          updateMemoryPreview();
          if (memoryEditing?.id === entry.id) $('memory-editor').hidden = true;
          renderMemory();
        } catch (error) { setFeedback($('memory-feedback'), error.message, true); }
        finally { memoryBusy = false; }
      }));
    }
    card.append(actions);
    return card;
  });
  const empty = picking ? '当前会话暂无可引用的记忆。' : '记忆本还是空的，可以先记下一条偏好或项目约定。';
  $('memory-list').replaceChildren(...(cards.length ? cards : [node('small', empty, 'memory-empty')]));
}

function editMemory(entry, text = '') {
  memoryEditing = entry;
  const directory = entry?.workspace ?? memoryWorkspace;
  $('memory-workspace').disabled = !directory;
  $('memory-workspace').checked = Boolean(entry?.workspace || (!entry && directory));
  if (!$('memory-workspace').checked) $('memory-editor').elements['memory-scope'].value = 'personal';
  $('memory-workspace-label').textContent = directory ? `工作区 · ${directory}` : '工作区（请先选择会话或工作区）';
  const encoded = new TextEncoder().encode(text);
  const trimmed = encoded.length > 2048;
  $('memory-text').value = entry?.text ?? new TextDecoder().decode(encoded.subarray(0, 2048), { stream:true });
  $('memory-edit-hint').textContent = trimmed ? '原记录超过 2 KB，已预填开头，可编辑后保存。' : '';
  $('memory-editor').hidden = false;
  $('memory-text').focus();
}

async function openMemory(mode, text = '') {
  if (memoryBusy) return;
  const version = ++memoryVersion;
  memoryMode = mode;
  memoryWorkspace = selectedAgent?.directory ?? (workspace?.startsWith('/') ? workspace : null);
  memoryChecks = new Set(selectedMemories.map(entry => entry.id));
  $('memory-editor').hidden = true;
  $('apply-memory').hidden = true;
  $('memory-list').replaceChildren(node('small', '正在读取…', 'memory-empty'));
  $('memory-hint').textContent = mode === 'pick' ? '最多选 5 条；选中的内容会随下一条消息发给模型，并留在该会话上下文中。' : '每条记忆保存在本机 Markdown 文件中。';
  $('memory-feedback').textContent = '';
  $('memory-dialog').showModal();
  if (mode === 'edit') editMemory(null, text);
  const save = $('memory-editor').querySelector('[type=submit]');
  save.disabled = true;
  try {
    const entries = await api('/api/memory');
    if (version !== memoryVersion) return;
    memoryEntries = entries;
    memoryChecks = new Set(entries.filter(entry => memoryChecks.has(entry.id) && (!entry.workspace || entry.workspace === memoryWorkspace)).map(entry => entry.id));
    renderMemory();
  } catch (error) {
    if (version !== memoryVersion) return;
    $('memory-list').replaceChildren();
    setFeedback($('memory-feedback'), error.message, true);
  } finally {
    if (version === memoryVersion) save.disabled = false;
  }
}

$('open-memory').addEventListener('click', () => openMemory('manage'));
$('use-memory').addEventListener('click', () => openMemory('pick'));
$('clear-memory').addEventListener('click', () => {
  selectedMemories = [];
  updateMemoryPreview();
  $('draft').focus();
});
$('close-memory').addEventListener('click', () => { if (!memoryBusy) $('memory-dialog').close(); });
$('memory-dialog').addEventListener('cancel', event => { if (memoryBusy) event.preventDefault(); });
$('memory-dialog').addEventListener('close', () => { ++memoryVersion; });
$('new-memory').addEventListener('click', () => editMemory(null));
$('cancel-memory-edit').addEventListener('click', () => { if (!memoryBusy) $('memory-editor').hidden = true; });
$('apply-memory').addEventListener('click', () => {
  if (memoryBusy) return;
  selectedMemories = memoryEntries.filter(entry => memoryChecks.has(entry.id));
  updateMemoryPreview();
  $('memory-preview').open = selectedMemories.length > 0;
  $('memory-dialog').close();
  $('draft').focus();
});
$('memory-editor').addEventListener('submit', async event => {
  event.preventDefault();
  if (memoryBusy) return;
  const entry = memoryEditing;
  const text = $('memory-text').value.trim();
  const directory = $('memory-workspace').checked ? entry?.workspace ?? memoryWorkspace : null;
  memoryBusy = true;
  try {
    const saved = await api('/api/memory', { id:entry?.id ?? `mem_${crypto.randomUUID().replaceAll('-', '')}`, text, workspace:directory, updatedAt:entry?.updatedAt });
    memoryEntries = [saved, ...memoryEntries.filter(item => item.id !== saved.id)];
    selectedMemories = selectedMemories.filter(item => item.id !== saved.id);
    updateMemoryPreview();
    $('memory-feedback').textContent = '记忆已保存。';
    $('memory-editor').hidden = true;
    renderMemory();
  } catch (error) { setFeedback($('memory-feedback'), error.message, true); }
  finally { memoryBusy = false; }
});

const draftSkills = new Map();
let skillPicker = null;

function renderSkillChips() {
  const chips = $('skill-chips');
  const skills = shellMode ? [] : draftSkills.get(selected) ?? [];
  chips.hidden = !skills.length;
  chips.replaceChildren(...skills.map(skill => {
    const remove = button(`@${skill.name} ×`, () => {
      draftSkills.set(selected, skills.filter(item => item.id !== skill.id));
      renderSkillChips();
      $('draft').focus();
    });
    remove.setAttribute('aria-label', `移除 Skill ${skill.name}`);
    return remove;
  }));
}

function closeSkillPicker() {
  skillPicker = null;
  $('skill-panel').hidden = true;
  $('skill-toggle').setAttribute('aria-expanded', 'false');
}

function skillMention() {
  const draft = $('draft');
  const end = draft.selectionEnd;
  if (draft.selectionStart !== end) return null;
  const token = draft.value.slice(0, end).match(/(?:^|\s)@([^\s@]*)$/u);
  return token ? { query:token[1], start:end - token[1].length - 1, end } : null;
}

function selectSkill(skill) {
  const picker = skillPicker;
  const draft = $('draft');
  if (!picker || picker.id !== selected || shellMode) return;
  const skills = draftSkills.get(selected) ?? [];
  if (!skills.some(item => item.id === skill.id)) {
    if (skills.length >= 20) {
      setFeedback($('skill-feedback'), '每条消息最多选择 20 个 Skill。', true);
      return;
    }
    draftSkills.set(selected, [...skills, skill]);
  }
  closeSkillPicker();
  if (picker.mention) {
    const current = skillMention();
    if (!current || current.start !== picker.mention.start || current.end !== picker.mention.end) {
      renderSkillChips();
      draft.focus();
      return;
    }
    const { start, end } = current;
    draft.setRangeText('', start, end, 'end');
    draft.dispatchEvent(new InputEvent('input', { bubbles:true }));
  }
  renderSkillChips();
  draft.focus();
}

function renderSkillPicker() {
  const picker = skillPicker;
  if (!picker) return;
  const list = $('skill-list');
  const search = $('skill-search');
  const query = (picker.mention?.query ?? search.value).trim().toLowerCase();
  const matches = (picker.skills ?? []).filter(skill =>
    [skill.id, skill.name, skill.description].some(text => text.toLowerCase().includes(query)));
  matches.sort((a, b) => Number(b.id.toLowerCase().startsWith(query)) - Number(a.id.toLowerCase().startsWith(query)));
  picker.matches = matches.slice(0, 50);
  list.replaceChildren(...picker.matches.map(skill => {
    const choice = button('', () => selectSkill(skill));
    choice.append(node('strong', skill.name), node('small', `@${skill.id}`));
    if (skill.description) choice.title = skill.description;
    return choice;
  }));
  setFeedback($('skill-feedback'), picker.error ?? (!picker.skills ? '正在读取 Skill…' : !matches.length ? '没有匹配的 Skill。' : ''), Boolean(picker.error));
}

async function openSkillPicker(mention = null) {
  if (!selected || shellMode || $('compose').hidden) return;
  if (mention && skillPicker?.mention) {
    skillPicker.mention = mention;
    renderSkillPicker();
    return;
  }
  const picker = { id:selected, mention };
  skillPicker = picker;
  $('skill-search').hidden = Boolean(mention);
  $('skill-search').value = '';
  $('skill-panel').hidden = false;
  $('skill-toggle').setAttribute('aria-expanded', 'true');
  renderSkillPicker();
  if (!mention) $('skill-search').focus();
  try {
    picker.skills = await api(`/api/session/${encodeURIComponent(picker.id)}/skills`);
  } catch (error) {
    picker.error = error.message;
  }
  if (skillPicker === picker) renderSkillPicker();
}

$('skill-toggle').addEventListener('click', () => {
  if (skillPicker && !skillPicker.mention) {
    closeSkillPicker();
    $('draft').focus();
  } else openSkillPicker();
});
$('skill-search').addEventListener('input', renderSkillPicker);
$('skill-search').addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' || event.key === 'ArrowDown') {
    event.preventDefault();
    const first = $('skill-list').firstElementChild;
    if (event.key === 'Enter' && !event.repeat) first?.click();
    if (event.key === 'ArrowDown') first?.focus();
  }
});
$('skill-list').addEventListener('keydown', event => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  if (event.key === 'ArrowDown') event.target.nextElementSibling?.focus();
  else (event.target.previousElementSibling ?? ($('skill-search').hidden ? $('draft') : $('skill-search'))).focus();
});

function setShellMode(enabled) {
  if (shellMode !== enabled) $('send-status').textContent = '';
  shellMode = enabled;
  closeSkillPicker();
  $('skill-toggle').hidden = shellMode;
  renderSkillChips();
  const draft = $('draft');
  const state = (shellMode ? shellDrafts : drafts).get(selected);
  $('compose').classList.toggle('shell-mode', shellMode);
  $('shell-toggle').setAttribute('aria-pressed', shellMode);
  $('shell-toggle').textContent = shellMode ? '退出 Shell · Esc' : '>_ Shell';
  $('shell-toggle').title = shellMode ? '按 Esc 退出 Shell' : '在空输入框按 ! 进入 Shell';
  draft.value = state?.text ?? '';
  draft.placeholder = shellMode ? '输入要在此会话工作目录运行的命令…' : '发送到此 OpenCode 会话…';
  draft.setAttribute('aria-label', shellMode ? 'Shell 命令' : '回复内容');
  $('send-message').textContent = shellMode ? '运行命令' : '发送消息';
  $('send-message').disabled = Boolean(state?.sending);
  $('compose-hint').textContent = shellMode ? 'Enter 运行 · Option+Enter 换行 · Esc 退出 Shell' : 'Enter 发送 · Option+Enter 换行 · @ 补全 Skill · 空框按 ! 进入 Shell';
  updateMemoryPreview();
}

$('shell-toggle').addEventListener('click', () => {
  setShellMode(!shellMode);
  $('draft').focus();
});

$('draft').addEventListener('input', event => {
  const buffer = shellMode ? shellDrafts : drafts;
  const previous = buffer.get(selected);
  const text = $('draft').value;
  if (text !== previous?.text) buffer.set(selected, { text, sending:previous?.sending });
  if (!shellMode && !event.isComposing) updateSkillMention();
});

function updateSkillMention() {
  if (shellMode) return;
  const mention = skillMention();
  if (mention) openSkillPicker(mention);
  else if (skillPicker?.mention) closeSkillPicker();
}
$('draft').addEventListener('compositionend', updateSkillMention);
$('draft').addEventListener('click', updateSkillMention);
$('draft').addEventListener('keyup', event => {
  if (!event.isComposing && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) updateSkillMention();
});

$('draft').addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (skillPicker?.mention && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    if (event.key === 'ArrowDown' && $('skill-list').firstElementChild) {
      event.preventDefault();
      $('skill-list').firstElementChild.focus();
      return;
    }
    if (event.key === 'Enter' && skillPicker.matches?.length) {
      event.preventDefault();
      if (!event.repeat) selectSkill(skillPicker.matches[0]);
      return;
    }
  }
  if (event.key === '!' && !shellMode && !event.currentTarget.value && !event.ctrlKey && !event.altKey && !event.metaKey) {
    event.preventDefault();
    if (!event.repeat) setShellMode(true);
    return;
  }
  const newlineShortcut = event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
  // Modified Return may be reported as a line feed or an unidentified key.
  const enter = event.key === 'Enter' || (newlineShortcut && (
    event.code === 'Enter' || event.code === 'NumpadEnter' || event.key === '\n' || event.keyCode === 10
  ));
  if (!enter) return;
  if (newlineShortcut) {
    event.preventDefault();
    const draft = event.currentTarget;
    if (draft.value.length - (draft.selectionEnd - draft.selectionStart) < draft.maxLength) {
      draft.setRangeText('\n', draft.selectionStart, draft.selectionEnd, 'end');
      draft.dispatchEvent(new InputEvent('input', { bubbles:true, inputType:'insertLineBreak' }));
    }
  } else if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    event.preventDefault();
    if (!event.repeat && event.currentTarget.value.trim()) $('compose').requestSubmit();
  }
});

document.addEventListener('keydown', event => {
  if (event.key.toLowerCase() === 'k' && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
      && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229
      && !$('compose').hidden && !shellMode && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    if (!event.repeat) $('skill-toggle').click();
    return;
  }
  if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || document.querySelector('dialog[open]')) return;
  if (skillPicker) {
    event.preventDefault();
    closeSkillPicker();
    $('draft').focus();
    return;
  }
  if (shellMode && !$('compose').hidden) {
    event.preventDefault();
    setShellMode(false);
    $('draft').focus();
    return;
  }
  if (event.target instanceof Element && event.target.matches('input[type=search]')) return;
  const interrupt = $('interrupt');
  if ($('compose').hidden || interrupt.hidden || interrupt.disabled) return;
  event.preventDefault();
  interrupt.click();
});

$('compose').addEventListener('submit', async event => {
  event.preventDefault();
  const id = selected;
  const text = $('draft').value;
  const shell = shellMode;
  const buffer = shell ? shellDrafts : drafts;
  const previous = buffer.get(id);
  if (!id || !text.trim() || previous?.sending) return;
  const memories = shell ? [] : selectedMemories;
  const attachments = shell ? [] : draftSkills.get(id) ?? [];
  const skills = attachments.map(skill => skill.id);
  const attachmentKey = JSON.stringify([memories, skills]);
  const messageId = previous?.text === text && previous.attachmentKey === attachmentKey && previous.id ? previous.id : `msg_${crypto.randomUUID().replaceAll('-', '')}`;
  const state = { id:messageId, text, sending:true, attachmentKey };
  buffer.set(id, state);
  const send = $('send-message');
  send.disabled = true;
  closeSkillPicker();
  setFeedback($('send-status'), shell ? '正在提交命令…' : '正在发送…');
  try {
    await api(`/api/session/${encodeURIComponent(id)}/${shell ? 'shell' : 'message'}`, shell ? { id:messageId, command:text } : { id:messageId, text, memories, skills });
    if (buffer.get(id) === state) buffer.delete(id);
    if (!shell && draftSkills.get(id) === attachments) draftSkills.delete(id);
    if (selected === id) {
      renderSkillChips();
      if (!shell && selectedMemories === memories) {
        selectedMemories = [];
        updateMemoryPreview();
      }
      if (shellMode === shell) {
        if (!buffer.has(id)) $('draft').value = '';
        $('send-status').textContent = '';
      }
      refreshDetail();
    }
  } catch (error) {
    if (selected === id && shellMode === shell) setFeedback($('send-status'), shell ? `${error.message}\n请先查看会话记录，确认命令是否已执行。` : error.message, true);
  } finally {
    if (buffer.has(id)) buffer.get(id).sending = false;
    if (selected === id && shellMode === shell) send.disabled = false;
  }
});

async function refresh() {
  try {
    const state = await api('/api/status');
    renderResources(state.resources);
    snapshot = state.snapshot;
    inboxUpdates = state.inboxUpdates ?? [];
    inboxWarning = state.inboxWarning ?? '';
    inboxStale = Boolean(state.error || Date.now() - snapshot?.updatedAt > 25000);
    markVisibleInboxUpdatesRead();
    renderInbox();
    for (const [id, change] of recentModelChanges) {
      const confirmed = snapshot?.agents.find(agent => agent.id === id)?.model;
      if ((sameModel(confirmed, change.model) && modelVariant(confirmed) === modelVariant(change.model)) || Date.now() >= change.expires) recentModelChanges.delete(id);
    }
    const warnings = [...(state.error ? [state.error] : []), ...(snapshot?.warnings ?? [])];
    $('notice').textContent = warnings.join(' · ');
    if (snapshot) {
      const stale = state.error || Date.now() - snapshot.updatedAt > 25000;
      $('connection').textContent = `${stale ? '快照可能过期' : live ? '活动实时更新' : '快照模式'} · ${time.format(snapshot.updatedAt)}`;
      if (!selected && rememberedSession && snapshot.agents.some(agent => agent.id === rememberedSession && isRecentSession(agent))) selectSession(rememberedSession);
      else renderBoard();
      refreshDetail();
    }
  } catch {
    $('notice').textContent = '看板服务暂时不可用，正在重试…';
    inboxStale = true;
    renderInbox();
  } finally {
    refreshLoops();
    refreshSchedules();
    refreshCollaboration();
    setTimeout(refresh, 3000);
  }
}

const inboxReadKey = 'opencode-board-inbox-read';
let inboxUpdates = [];
let inboxWarning = '';
let inboxStale = false;
let inboxRead = loadInboxRead();

function loadInboxRead() {
  try {
    return new Set(JSON.parse(localStorage.getItem(inboxReadKey) ?? '[]'));
  } catch {
    return new Set();
  }
}

function readInboxUpdates(ids) {
  const stored = loadInboxRead();
  for (const id of ids) inboxRead.add(id);
  inboxRead = new Set(inboxUpdates.map(item => item.id).filter(id => inboxRead.has(id) || stored.has(id)));
  try {
    localStorage.setItem(inboxReadKey, JSON.stringify([...inboxRead]));
  } catch {
    // Keep read state for this tab when local storage is unavailable.
  }
  renderInbox();
}

function markVisibleInboxUpdatesRead() {
  if (!selected || !detailCache || document.hidden || !document.hasFocus() || document.querySelector('dialog[open]')) return;
  const unread = inboxUpdates.filter(item => item.sessionId === selected && !inboxRead.has(item.id));
  if (!unread.length) return;

  const history = $('history');
  const bounds = history.getBoundingClientRect();
  const pane = history.closest('aside').getBoundingClientRect();
  const top = Math.max(0, bounds.top, pane.top);
  const bottom = Math.min(window.innerHeight, bounds.bottom, pane.bottom);
  if (bottom <= top) return;
  const outcomesOnScreen = new Set();
  for (const status of history.querySelectorAll('[data-inbox-outcome]')) {
    const rect = status.getBoundingClientRect();
    const middle = rect.top + rect.height / 2;
    if (rect.height && middle >= top && middle <= bottom) outcomesOnScreen.add(status.dataset.inboxOutcome);
  }
  // Reaching a turn's outcome also clears older updates in the same conversation.
  let seenThrough = -Infinity;
  for (const item of inboxUpdates) {
    if (item.sessionId === selected && outcomesOnScreen.has(`${item.created}:${item.outcome}`)) {
      seenThrough = Math.max(seenThrough, item.created);
    }
  }
  const read = unread.filter(item => item.created <= seenThrough).map(item => item.id);
  if (read.length) readInboxUpdates(read);
}

function renderInbox() {
  const agents = new Map(snapshot?.agents.map(agent => [agent.id, agent]));
  const pending = [];
  for (const agent of agents.values()) {
    for (const request of agent.waitingFor ?? []) {
      pending.push({ id:`${agent.id}:${request}`, sessionId:agent.id, title:agent.title,
        label:request === '权限' ? '待授权' : '待回答', kind:request, canOpen:agent.canReply });
    }
  }
  pending.sort((a, b) => Number(b.kind === '权限') - Number(a.kind === '权限') || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const unread = inboxUpdates.filter(item => !inboxRead.has(item.id)).length;
  $('open-inbox').classList.toggle('has-unread', unread > 0);
  const counts = [pending.length && `${pending.length} 待处理`, unread && `${unread} 未读`].filter(Boolean).join(' · ');
  if ($('inbox-count').textContent !== counts) $('inbox-count').textContent = counts;
  if (!$('inbox-dialog').open) return;
  const partial = snapshot?.warnings.some(warning => warning.startsWith('部分待处理状态不可用'));
  $('inbox-warning').textContent = [
    inboxStale ? '会话状态暂未更新，正在重连。' : partial ? '部分工作区的待处理状态暂不可用。' : '',
    inboxWarning,
  ].filter(Boolean).join(' · ');
  $('inbox-read-all').disabled = !unread;
  const updates = [...inboxUpdates].reverse().sort((a, b) => b.created - a.created).map(item => {
    const agent = agents.get(item.sessionId);
    return { ...item, title:agent?.title ?? item.sessionId, canOpen:agent?.canReply,
      label:outcomes[item.outcome], kind:item.outcome, unread:!inboxRead.has(item.id) };
  });
  renderInboxList('inbox-pending', pending, snapshot ? '暂时没有待处理的授权或提问。' : '正在读取待处理事项…');
  renderInboxList('inbox-updates', updates, '暂时没有收到完成或失败的更新。');
}

function renderInboxList(id, rows, emptyText) {
  syncNodes($(id), rows.length ? rows : [{ emptyText }], row => JSON.stringify(row), row => {
    if (row.emptyText) return node('small', row.emptyText);
    const item = button('', () => {
      $('inbox-dialog').close();
      selectSession(row.sessionId);
      if (row.created != null) readInboxUpdates([row.id]);
      else {
        refreshDetail();
        $('requests').focus();
      }
    });
    item.className = `inbox-item${row.unread ? ' unread' : ''}`;
    item.dataset.kind = row.kind;
    item.disabled = !row.canOpen;
    item.append(node('strong', `${row.unread ? '✦ ' : ''}${row.label}`), node('span', row.title));
    const reason = openCodeError(row.error);
    if (reason) item.append(node('small', reason, 'error-message'));
    const meta = [row.created != null && historyDate.format(row.created), !row.canOpen && '会话暂不可打开'].filter(Boolean);
    if (meta.length) item.append(node('small', meta.join(' · ')));
    return item;
  });
}

$('open-inbox').addEventListener('click', () => {
  $('inbox-dialog').showModal();
  renderInbox();
});
$('inbox-read-all').addEventListener('click', () => readInboxUpdates(inboxUpdates.map(item => item.id)));
window.addEventListener('storage', event => {
  if (event.key !== inboxReadKey) return;
  inboxRead = loadInboxRead();
  renderInbox();
});
document.addEventListener('scroll', markVisibleInboxUpdatesRead, { capture:true, passive:true });
document.addEventListener('visibilitychange', markVisibleInboxUpdatesRead);
document.addEventListener('close', markVisibleInboxUpdatesRead, true);
window.addEventListener('focus', markVisibleInboxUpdatesRead);
window.addEventListener('resize', markVisibleInboxUpdatesRead);

const openedAt = Date.now();
const seenReplies = new Set();

function showReplyNotice(reply) {
  const notice = node('div', '', 'reply-notice');
  const agent = snapshot?.agents.find(agent => agent.id === reply.sessionId);
  const jump = button('', () => {
    selectSession(reply.sessionId);
    notice.remove();
  });
  jump.append(node('strong', `✦ ${chatAuthors.assistant}有新回复`), node('small', agent?.title ?? reply.sessionId));
  const close = button('×', () => notice.remove());
  close.setAttribute('aria-label', '关闭通知');
  notice.append(jump, close);
  const notices = $('reply-notices');
  notices.prepend(notice);
  while (notices.children.length > 3) notices.lastElementChild.remove();
  setTimeout(() => notice.remove(), 8000);
  if (selected === reply.sessionId) refreshDetail();
}

const stream = new EventSource('/api/activity');
let inboxRevision;
stream.onmessage = event => {
  const state = JSON.parse(event.data);
  live = state.connected;
  activity = state.sessions;
  renderBoard();
  if (inboxRevision !== state.inbox_revision) {
    inboxRevision = state.inbox_revision;
    refreshDetail();
  }
  for (const reply of state.replies ?? []) {
    if (reply.created < openedAt || Date.now() - reply.created > 30000 || seenReplies.has(reply.id)) continue;
    seenReplies.add(reply.id);
    if (seenReplies.size > 64) seenReplies.delete(seenReplies.values().next().value);
    showReplyNotice(reply);
  }
};
stream.onerror = () => { live = false; activity = {}; renderBoard(); };
$('search').addEventListener('input', renderBoard);
$('active-only').addEventListener('change', renderBoard);
$('open-history').addEventListener('click', () => {
  historyLimit = 40;
  $('history-search').value = '';
  renderHistoryPicker();
  $('history-dialog').showModal();
});
$('history-search').addEventListener('input', () => {
  historyLimit = 40;
  renderHistoryPicker();
});
$('history-more').addEventListener('click', () => {
  historyLimit += 40;
  renderHistoryPicker();
});
refresh();
