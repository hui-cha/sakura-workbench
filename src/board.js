"use strict";

// 生成 UUID v4；crypto.randomUUID 只在安全上下文（localhost/HTTPS）可用，
// 通过自定义本地域名访问时回退到 getRandomValues。
function uuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const $ = id => document.getElementById(id);
const soundKey = 'opencode-board-sound-options';
const volumeKey = 'opencode-board-sound-volume';
const maxSoundGain = 0.4;
const soundPatterns = {
  sent: [440, 587],
  reply: [659, 880, 1047],
  failed: [392, 294],
  working: [523, 784, 659],
};
const enabledSounds = new Set((localStorage.getItem(soundKey)
  ?? (localStorage.getItem('opencode-board-sound') === 'on' ? 'sent,reply,failed' : '')).split(',').filter(name => Object.hasOwn(soundPatterns, name)));
let audioContext;
let soundGain;
const soundVolume = $('sound-volume');
soundVolume.value = localStorage.getItem(volumeKey) ?? soundVolume.defaultValue;
let nextSoundAt = 0;
let nextShakeSoundAt = 0;

function unlockSound() {
  if (!enabledSounds.size) return;
  const Audio = window.AudioContext ?? window.webkitAudioContext;
  if (!Audio) return;
  try {
    if (!audioContext) {
      audioContext = new Audio();
      soundGain = audioContext.createGain();
      soundGain.connect(audioContext.destination);
    }
    soundGain.gain.value = maxSoundGain * (soundVolume.valueAsNumber / 100);
    return audioContext.resume().catch(() => {});
  } catch {
    // Audio is optional; a browser that cannot play it can still use the workbench.
  }
}

function playSound(name, preview = false) {
  if (!enabledSounds.has(name) || audioContext?.state !== 'running' || document.hidden) return;
  const start = audioContext.currentTime;
  const shake = name === 'working';
  if (!preview && start < (shake ? nextShakeSoundAt : nextSoundAt)) return;
  if (shake) nextShakeSoundAt = start + 1;
  else nextSoundAt = start + 0.25;
  const duration = shake ? 0.085 : 0.06;
  soundPatterns[name].forEach((frequency, index) => {
    const time = start + index * (duration + 0.003);
    const tone = audioContext.createOscillator();
    const envelope = audioContext.createGain();
    tone.type = 'square';
    tone.frequency.value = frequency;
    envelope.gain.setValueAtTime(0, time);
    envelope.gain.linearRampToValueAtTime(shake ? 0.8 : 1, time + 0.004);
    envelope.gain.exponentialRampToValueAtTime(0.001, time + duration - 0.003);
    tone.connect(envelope).connect(soundGain);
    tone.start(time);
    tone.stop(time + duration);
  });
}

function unlockSoundOnInteraction(event) {
  if (event.isTrusted && audioContext?.state !== 'running') unlockSound();
}
document.addEventListener('click', unlockSoundOnInteraction, true);
document.addEventListener('keydown', unlockSoundOnInteraction, true);
function playCardShake(event) {
  if (event.animationName === 'petal-shake' && event.target.matches('.card')) playSound('working');
}
document.addEventListener('animationstart', playCardShake);
document.addEventListener('animationiteration', playCardShake);

const windowsPath = path => /^[a-z]:[\\/]|^\\\\/i.test(path);
const absoluteDirectory = path => Boolean(path && (path.startsWith('/') || windowsPath(path)));
const chatAuthors = { user: '主人', assistant: '樱团', idle: '状态', shell: 'Shell' };
const labels = { waiting: '等你处理', running: '运行中', completed: '子 Agent 已完成', error: '本轮失败', cancelled: '本轮已取消', idle: '等你继续', new: '等你开始', unknown: '状态未知' };
const stages = { model: '等待模型响应', reasoning: '推理中', writing: '生成回复', retry: '等待重试' };
const outcomes = { succeeded: '本轮完成', failed: '本轮失败', interrupted: '本轮中断' };
const toolStates = { streaming: '准备中', running: '运行中', completed: '完成', error: '失败' };
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const historyDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const scheduleDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const compact = new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:1 });
const exact = new Intl.NumberFormat('zh-CN');
const threeDays = 3 * 24 * 60 * 60 * 1000;
const drafts = new Map();
const shellDrafts = new Map();
const draftImages = new Map();
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
let shellMode = false;
let selectedMemories = [];
const interrupting = new Set();
const interruptedQueues = new Set();
const resumingQueues = new Set();
const prioritizingMessages = new Map();
const recalling = new Set();
const compactions = new Map();
let context = null;
let contextRequest = 0;
let contextRequestedAt = -Infinity;
let snapshot = null;
let collaborationSummaries = new Map();
let activity = {};
const rememberedSession = localStorage.getItem('opencode-board-session');
const pinnedSessionsKey = 'opencode-board-pinned-sessions';
let pinnedSessions = loadPinnedSessions();
let selected = null;
const expandedSessions = new Set();
const expandedCollaboration = new Set();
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

wireChoice($('sound-picker'));
function updateSoundVolume() {
  $('sound-volume-value').value = `${soundVolume.value}%`;
  soundVolume.setAttribute('aria-valuetext', `${soundVolume.value}%`);
  if (soundGain) soundGain.gain.value = maxSoundGain * (soundVolume.valueAsNumber / 100);
}
updateSoundVolume();
soundVolume.addEventListener('input', () => {
  updateSoundVolume();
  localStorage.setItem(volumeKey, soundVolume.value);
});
soundVolume.addEventListener('change', async () => {
  const sample = enabledSounds.values().next().value;
  if (!sample || soundVolume.valueAsNumber === 0) return;
  await unlockSound();
  playSound(sample, true);
});
for (const option of $('sound-options').querySelectorAll('[data-sound]')) {
  const name = option.dataset.sound;
  option.setAttribute('aria-pressed', enabledSounds.has(name));
  option.addEventListener('click', async () => {
    if (enabledSounds.has(name)) enabledSounds.delete(name);
    else enabledSounds.add(name);
    option.setAttribute('aria-pressed', enabledSounds.has(name));
    localStorage.setItem(soundKey, [...enabledSounds].join(','));
    if (enabledSounds.has(name)) {
      await unlockSound();
      playSound(name, true);
    }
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

function renderChatPresence(agent, children) {
  const presence = $('chat-presence');
  const status = agent && isActive(agent) ? agent.status : '';
  presence.hidden = !status;
  if (!status) return;
  const detail = phase(agent, children);
  const text = status === 'waiting' ? detail.replace(/^等你处理/, '等主人处理')
    : ({ '推理中':'正在推理…', '生成回复':'正在生成回复…', '运行中 · 暂无活动详情':'正在处理…' })[detail] ?? detail;
  presence.dataset.status = status;
  const label = $('chat-presence-text');
  if (label.textContent !== text) label.textContent = text;
  presence.title = text;
}

function isRecentSession(agent) {
  return isActive(agent) || hasRecentConversation(agent)
    || (!agent.parentId && !agent.lastConversationAt && agent.createdAt >= Date.now() - threeDays);
}

function matchesSession(agent, search) {
  return !search || [agent.title, agent.agent, agent.directory].some(value => value?.toLowerCase().includes(search));
}

function loadPinnedSessions() {
  try {
    const entries = JSON.parse(localStorage.getItem(pinnedSessionsKey) ?? '[]');
    return new Map(entries.filter(entry => Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string'));
  } catch {
    return new Map();
  }
}

function toggleSessionPin(id, title) {
  if (!pinnedSessions.delete(id)) pinnedSessions.set(id, title);
  try {
    localStorage.setItem(pinnedSessionsKey, JSON.stringify([...pinnedSessions]));
  } catch {
    // Keep this tab usable when browser storage is unavailable.
  }
  renderBoard();
  updateCollaborationPins();
}

function sessionPinButton(action) {
  const pin = $('pin-session').cloneNode(true);
  pin.removeAttribute('id');
  pin.hidden = false;
  pin.addEventListener('click', action);
  return pin;
}

function renderPinnedSessions(byId, children, search, activeOnly, rows, revealMatches) {
  const entries = [...pinnedSessions].reverse().filter(([id]) => !id.startsWith('collab_'))
    .map(([id, title]) => ({ id, title, agent:byId.get(id) }));
  const visible = entries.filter(({ agent, title }) => agent
    ? (!workspace || (agent.directory ?? '未知工作目录') === workspace) && (!activeOnly || isActive(agent)) && matchesSession(agent, search)
    : !workspace && !activeOnly && title.toLowerCase().includes(search));
  const roots = new Map(visible.filter(({ agent }) => agent && !agent.parentId && !collaborationId(agent.id))
    .map(({ id }) => [id, []]));
  for (const row of rows) {
    if (row.group && pinnedSessions.has(row.group.id)) roots.set(row.group.id, []);
  }
  let branch;
  const remaining = rows.filter(row => {
    if (row.depth === 0) branch = roots.get(row.group?.id ?? row.agent?.id);
    if (!branch) return true;
    branch.push(row);
    return false;
  });
  const groupMembers = new Set([...roots.values()].flatMap(branch => branch[0]?.group?.agents.map(agent => agent.id) ?? []));
  const shortcuts = new Map(visible.filter(({ id }) => !groupMembers.has(id)).map(({ id, title, agent }) => [id, [{
    agent:agent ?? { id, title, status:'unknown' }, depth:0, unavailable:!agent, shortcut:true,
  }]]));
  const pinnedRows = [...pinnedSessions.keys()].reverse().flatMap(id => roots.get(id)?.length ? roots.get(id) : shortcuts.get(id) ?? []);
  $('pinned-section').hidden = !pinnedRows.length;
  syncNodes($('pinned-sessions'), pinnedRows, sessionRowKey, () => node('div'), (entry, row) => {
    if (entry.group) renderCollaborationGroup(row, entry.group, entry.open, revealMatches);
    else if (entry.discussion) renderDiscussionRow(row, entry.discussion);
    else renderSessionRow(entry, row, byId, children, revealMatches);
  });
  return remaining;
}

$('pin-session').addEventListener('click', () => {
  if (selectedAgent?.id === selected) toggleSessionPin(selected, selectedAgent.title);
});
window.addEventListener('storage', event => {
  if (event.key !== pinnedSessionsKey && event.key !== null) return;
  pinnedSessions = loadPinnedSessions();
  renderBoard();
  updateCollaborationPins();
});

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
  $('metrics-loading').hidden = Boolean(resources);
  $('metrics-local').hidden = !resources;
  $('metrics-service').hidden = !resources;
  if (!resources) return;
  const gib = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  const percent = value => `${value.toFixed(1)}%`;
  const memoryIsHigh = (bytes, fraction) => resources.totalMemory > 0 && bytes >= resources.totalMemory * fraction;
  const updateMetric = (id, value, high) => {
    const chip = $(id);
    chip.hidden = value == null;
    chip.lastElementChild.textContent = value ?? '';
    chip.classList.toggle('is-high', high);
  };
  updateMetric('metric-local-cpu', percent(resources.cpu), resources.cpu >= 85);
  updateMetric('metric-local-memory', `${gib(resources.usedMemory)} / ${gib(resources.totalMemory)}`, memoryIsHigh(resources.usedMemory, .85));
  const process = resources.opencode;
  const serviceCpu = process?.cpu == null ? '采样中' : percent(process.cpu);
  updateMetric('metric-service-cpu', process ? serviceCpu : null, process?.cpu >= 100);
  updateMetric('metric-service-memory', process ? gib(process.residentMemory) : null, memoryIsHigh(process?.residentMemory, .25));
  $('metrics-service-unavailable').hidden = Boolean(process);
  const pid = $('metric-service-pid');
  pid.hidden = !process;
  pid.textContent = process ? `PID ${process.pid}` : '';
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
  const recent = agents.filter(agent => isRecentSession(agent) || agent.id === selected || belongsToPinnedCollaboration(agent, byId));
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
    && (matchesSession(agent, search) || collaborationSummaries.get(collaborationId(agent.id))?.title.toLowerCase().includes(search))));
  const revealMatches = Boolean(search || activeOnly);
  const rows = renderPinnedSessions(byId, children, search, activeOnly, sessionTree(agents, visible, revealMatches), revealMatches);
  $('session-count').textContent = `最近会话 · ${rows.filter(row => row.depth === 0).length}`;
  if (!rows.length) {
    $('sessions').replaceChildren(node('small', '没有符合筛选条件的会话。'));
  } else {
    syncNodes($('sessions'), rows, sessionRowKey,
    () => node('div'), ({group, discussion, agent, depth, open, hasChildren, overflow}, row) => {
      if (group) {
        renderCollaborationGroup(row, group, open, revealMatches);
        return;
      }
      if (discussion) {
        renderDiscussionRow(row, discussion);
        return;
      }
      renderSessionRow({ agent, depth, open, hasChildren, overflow }, row, byId, children, revealMatches);
    });
  }
  const agent = byId.get(selected);
  const pin = $('pin-session');
  const pinned = pinnedSessions.has(selected);
  pin.hidden = !current && !pinned;
  pin.setAttribute('aria-pressed', pinned);
  pin.title = pinned ? '取消置顶' : '置顶会话';
  $('rename-session').hidden = !agent?.canReply;
  renderChatPresence(current, children.get(selected) ?? []);
  if (agent) {
    $('detail-title').textContent = agent.title;
    const context = [agent.parentId ? `子 Agent · 父会话：${byId.get(agent.parentId)?.title ?? agent.parentId}` : '主 Agent', !current && '状态待更新', agent.directory ?? '未知目录'];
    $('detail-context').textContent = context.filter(Boolean).join(' · ');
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
    $('detail-context').textContent = '此会话已离开当前快照。';
    $('compose').hidden = true;
    $('context-panel').hidden = true;
    $('interrupt').hidden = true;
    $('token-usage').textContent = '';
  }
  if ($('history-dialog').open) renderHistoryPicker();
}

function sessionRowKey({ group, discussion, agent, depth, open, overflow, shortcut }) {
  if (group) return `collaboration:${group.id}`;
  if (discussion) return `discussion:${discussion}`;
  if (shortcut) return `shortcut:${agent.id}`;
  return overflow === undefined ? `session:${agent.id}` : JSON.stringify(['overflow', agent.id, depth, overflow, open]);
}

function hasSessionDraft(id) {
  return Boolean(drafts.get(id)?.text.trim() || shellDrafts.get(id)?.text.trim() || draftImages.get(id)?.length);
}

function renderSessionRow({ agent, depth, open, hasChildren, overflow, unavailable = false }, row, byId, children, revealMatches) {
  const sub = children.get(agent.id) ?? [];
  const workingChildren = sub.filter(child => child.status === 'running').length;
  const started = agent.status === 'running' && agent.startedAt ? ` · ${elapsed(agent.startedAt)}` : '';
  const statusText = unavailable ? '会话暂不可用' : phase(agent, sub) + started;
  const parent = byId.get(agent.parentId);
  const pinned = pinnedSessions.has(agent.id);
  const hasDraft = hasSessionDraft(agent.id);
  const contentKey = JSON.stringify([agent, depth, open, hasChildren, overflow, revealMatches, agent.id === selected, pinned, statusText, sub.length, workingChildren, parent?.title, unavailable, hasDraft]);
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
    toggle.disabled = revealMatches;
  } else {
    toggle?.remove();
  }
  let card = row.querySelector('.card');
  if (!card) {
    card = button('', () => selectSession(agent.id));
    card.className = 'card';
    row.append(card);
  }
  let pin = row.querySelector('.pin-icon-button');
  if (!pin) {
    pin = sessionPinButton(() => {
      const hadFocus = document.activeElement === pin;
      const current = snapshot?.agents.find(item => item.id === agent.id);
      toggleSessionPin(agent.id, current?.title ?? agent.title);
      if (hadFocus && !pin.isConnected) {
        const isPinned = pinnedSessions.has(agent.id);
        const destination = isPinned ? $('pinned-sessions') : $('sessions');
        const moved = [...destination.children].find(item =>
          item.dataset.key === `session:${agent.id}` || item.dataset.key === `shortcut:${agent.id}`);
        (moved?.querySelector('.pin-icon-button') ?? $('search')).focus();
      }
    });
    row.append(pin);
  }
  pin.setAttribute('aria-label', `置顶会话：${agent.title}`);
  pin.setAttribute('aria-pressed', pinned);
  pin.title = pinned ? '取消置顶' : '置顶会话';
  card.disabled = unavailable;
  card.setAttribute('aria-pressed', agent.id === selected);
  const meta = [agent.agent, agent.parentId && `父会话：${parent?.title ?? agent.parentId}`, sub.length && `${sub.length} 个子 Agent`].filter(Boolean).join(' · ');
  const workingLabel = workingChildren ? `${workingChildren} 个子 Agent 正在运行` : '';
  card.title = [agent.title, meta, statusText, hasDraft && '有草稿', workingLabel].filter(Boolean).join('\n');
  let link = row.querySelector('.child-link');
  if (depth > 0 && agent.parentId) {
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
  const draftBadge = title.querySelector('.draft-badge');
  if (hasDraft && !draftBadge) title.querySelector('strong').after(node('span', '有草稿', 'draft-badge'));
  else if (!hasDraft) draftBadge?.remove();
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
    const displayPath = dir && windowsPath(dir) ? dir.replaceAll('\\', '/') : dir;
    const parts = displayPath?.split('/').filter(Boolean) ?? [];
    select.title = dir ?? '全部工作区';
    const folder = node('span', '', 'workspace-folder');
    folder.setAttribute('aria-hidden', 'true');
    const content = node('span');
    content.append(node('strong', parts.at(-1) ?? select.title, 'workspace-name'));
    if (absoluteDirectory(dir) && parts.length) {
      const parent = parts.slice(0, -1);
      const prefix = parent.length > 2 ? '…/' : (displayPath.match(/^\/{1,2}/)?.[0] ?? '');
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

function collaborationId(sessionId) {
  // The collaboration dispatcher assigns these IDs even on isolated board ports.
  return /^ses_(collab_[A-Za-z0-9_-]+)_[0-7]$/.exec(sessionId)?.[1];
}

function belongsToPinnedCollaboration(agent, byId) {
  const visited = new Set();
  while (agent && !visited.has(agent.id)) {
    if (pinnedSessions.has(collaborationId(agent.id))) return true;
    visited.add(agent.id);
    agent = byId.get(agent.parentId);
  }
  return false;
}

function renderCollaborationPin(pin, id, title) {
  const pinned = pinnedSessions.has(id);
  const label = pinned ? '取消置顶任务' : '置顶任务';
  pin.setAttribute('aria-pressed', pinned);
  pin.setAttribute('aria-label', `${label}：${title}`);
  pin.title = label;
}

function renderCollaborationGroup(row, group, open, revealMatches) {
  let toggle = row.firstElementChild;
  if (!toggle) {
    row.className = 'collaboration-row';
    toggle = button('', () => {
      if (expandedCollaboration.has(group.id)) expandedCollaboration.delete(group.id);
      else expandedCollaboration.add(group.id);
      renderBoard();
      toggle.focus();
    });
    toggle.className = 'collaboration-toggle';
    toggle.append(node('strong'), node('small'));
    row.append(toggle);
    const pin = sessionPinButton(() => {
      toggleSessionPin(group.id, toggle.firstElementChild.title);
      const destination = pinnedSessions.has(group.id) ? $('pinned-sessions') : $('sessions');
      const moved = [...destination.children].find(item => item.dataset.key === `collaboration:${group.id}`);
      (moved?.lastElementChild ?? $('search')).focus();
    });
    row.append(pin);
  }
  const summary = collaborationSummaries.get(group.id);
  const demo = group.id === 'collab_sakura_demo';
  const title = summary?.title ?? pinnedSessions.get(group.id) ?? (demo ? '跨仓演练' : '跨仓协作');
  const running = group.agents.filter(agent => agent.status === 'running').length;
  const waiting = group.agents.filter(agent => agent.status === 'waiting').length;
  const status = [waiting && `${waiting} 个待处理`, running && `${running} 个运行中`].filter(Boolean);
  if (!status.length) status.push(summary?.status ?? (demo ? '已完成' : '历史协作'));
  toggle.firstElementChild.textContent = `${open ? '▾' : '▸'} ✦ ${title}`;
  toggle.firstElementChild.title = title;
  toggle.lastElementChild.textContent = group.count ? `${group.count} 个会话 · ${status.join(' · ')}` : status.join(' · ');
  toggle.title = `${title}\n${toggle.lastElementChild.textContent}`;
  toggle.setAttribute('aria-expanded', open);
  toggle.setAttribute('aria-disabled', revealMatches);
  toggle.disabled = revealMatches || !group.count;
  toggle.classList.toggle('has-waiting', Boolean(waiting));
  toggle.classList.toggle('has-running', Boolean(running));
  toggle.classList.toggle('has-selection', group.agents.some(agent => agent.id === selected));
  renderCollaborationPin(row.lastElementChild, group.id, title);
}

function renderDiscussionRow(row, taskId) {
  if (!row.firstElementChild) {
    row.className = 'session-row collaboration-discussion-row';
    const control = button('✦ 讨论板', () => openTaskDiscussion(taskId));
    control.setAttribute('aria-controls', 'discussion-view');
    row.append(control);
  }
  row.firstElementChild.setAttribute('aria-pressed', String(discussionMode && discussionTaskId === taskId));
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
  const groups = new Map();
  for (const agent of agents) {
    const id = collaborationId(agent.id);
    if (!id || agent.parentId) continue;
    if (!groups.has(id)) groups.set(id, { id, count:0, agents:[], roots:[] });
    const group = groups.get(id);
    group.count++;
    group.agents.push(agent);
  }
  for (const agent of agents) {
    let root = agent;
    const ancestors = new Set();
    while (root.parentId && byId.has(root.parentId) && !ancestors.has(root.id)) {
      ancestors.add(root.id);
      root = byId.get(root.parentId);
    }
    if (root !== agent) groups.get(collaborationId(root.id))?.agents.push(agent);
  }
  const ordered = [...included.values()].sort((a,b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id));
  for (const agent of ordered) {
    if (!agent.parentId) groups.get(collaborationId(agent.id))?.roots.push(agent);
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
  const shownGroups = new Set();
  for (const agent of ordered) {
    if (included.has(agent.parentId)) continue;
    const group = !agent.parentId && groups.get(collaborationId(agent.id));
    if (!group) {
      visit(agent, 0, true);
    } else if (!shownGroups.has(group.id)) {
      shownGroups.add(group.id);
      const open = revealMatches || expandedCollaboration.has(group.id);
      rows.push({group, depth:0, open});
      if (open && collaborationSummaries.has(group.id)) rows.push({discussion:group.id, depth:1});
      for (const member of group.roots.sort((a, b) => a.id.localeCompare(b.id))) visit(member, 1, open);
    }
  }
  for (const agent of ordered) visit(agent, 0, true);
  if (!workspace && !$('active-only').checked) {
    const search = $('search').value.trim().toLowerCase();
    for (const [id, title] of pinnedSessions) {
      if (!id.startsWith('collab_') || groups.has(id) || !(collaborationSummaries.get(id)?.title ?? title).toLowerCase().includes(search)) continue;
      rows.push({ group:{ id, count:0, agents:[] }, depth:0, open:false });
    }
  }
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

async function api(path, body, timeout = 12000) {
  const options = { signal: AbortSignal.timeout(timeout) };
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
const recentTitles = new Map();
const renameDialog = $('rename-dialog');
const renameTitle = $('rename-title');
const renameSave = $('rename-save');
let renamingSession;

$('rename-session').addEventListener('click', () => {
  if (!selectedAgent?.canReply) return;
  renamingSession = selectedAgent.id;
  renameTitle.value = selectedAgent.title;
  setFeedback($('rename-feedback'), '');
  renameDialog.showModal();
  renameTitle.select();
});
$('rename-cancel').addEventListener('click', () => renameDialog.close());
renameDialog.addEventListener('cancel', event => {
  if (renameSave.disabled) event.preventDefault();
});
$('rename-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (renameSave.disabled) return;
  const title = renameTitle.value.trim();
  if (!title || [...title].length > 200) {
    setFeedback($('rename-feedback'), '请输入 1–200 个字符的标题。', true);
    return;
  }
  const id = renamingSession;
  renameSave.disabled = renameTitle.disabled = $('rename-cancel').disabled = true;
  setFeedback($('rename-feedback'), '正在保存…');
  try {
    await api(`/api/session/${encodeURIComponent(id)}/title`, { title });
    recentTitles.set(id, { title, expires:Date.now() + 15000 });
    const agent = snapshot?.agents.find(agent => agent.id === id);
    if (agent) agent.title = title;
    if (selectedAgent?.id === id) selectedAgent.title = title;
    if (pinnedSessions.has(id)) {
      pinnedSessions.set(id, title);
      localStorage.setItem(pinnedSessionsKey, JSON.stringify([...pinnedSessions]));
    }
    renameDialog.close();
    renderBoard();
  } catch (error) {
    setFeedback($('rename-feedback'), error.message, true);
  } finally {
    renameSave.disabled = renameTitle.disabled = $('rename-cancel').disabled = false;
  }
});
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
  updateWorkspaceDrive();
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
    updateWorkspaceDrive();
    $('workspace-path').value = data.directory;
    $('path-up').disabled = !data.parent;
    $('make-folder').disabled = false;
    $('make-session').disabled = false;
    const prefix = windowsPath(data.directory)
      ? `${data.directory.replace(/[\\/]$/, '')}\\`
      : `${data.directory.replace(/\/$/, '')}/`;
    $('folder-list').replaceChildren(...(data.folders.length ? data.folders.map(name => button(`▸ ${name}`, () => browseWorkspace(prefix + name))) : [node('small', '没有子目录。')]));
    loadModels(data.directory, version);
  } catch (error) {
    if (version !== pickerVersion) return;
    if (!pickerDirectory) $('folder-list').replaceChildren(node('small', '无法打开此目录。'));
    pickerFeedback(pickerDirectory ? `${error.message}。可使用默认模型。` : error.message);
  }
}

function updateWorkspaceDrive() {
  const drive = pickerDirectory?.directory.slice(0, 2).toUpperCase();
  for (const option of $('workspace-drives').children) {
    option.setAttribute('aria-pressed', option.textContent === drive);
  }
}

async function loadWorkspaceDrives() {
  const list = $('workspace-drives');
  try {
    const drives = await api('/api/workspace/drives');
    list.replaceChildren(...drives.map(root => button(root.slice(0, 2), () => browseWorkspace(root))));
    list.hidden = !drives.length;
    updateWorkspaceDrive();
  } catch {
    // The path field still accepts a drive root when the drive list is unavailable.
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
  const title = { session:'新建会话', loop:'新建 Loop', schedule:'新建定时任务' }[mode];
  $('loop-settings').hidden = mode !== 'loop';
  $('schedule-settings').hidden = mode !== 'schedule';
  $('schedule-zone').textContent = `（${scheduleZone}）`;
  $('create-heading').textContent = `✦ ${title}`;
  $('make-session').textContent = { session:'在此目录创建会话', loop:'启动 Loop', schedule:'保存定时任务' }[mode];
  $('folder-name').value = '';
  $('model-search').value = '';
  const currentDirectory = absoluteDirectory(workspace) ? workspace : selectedAgent?.directory ?? '';
  const start = mode === 'session' ? '~' : currentDirectory;
  $('workspace-path').value = start;
  $('create-dialog').showModal();
  loadWorkspaceDrives();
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
  if (mode === 'loop') {
    config.goal = $('loop-goal').value.trim();
    config.completion = $('loop-completion').value.trim();
    if (!config.goal || !config.completion) { pickerFeedback('请填写总目标和完成条件。'); return; }
    for (const [field, key] of [['loop-interval', 'intervalSeconds'], ['loop-rounds', 'maxRounds'], ['loop-minutes', 'maxMinutes']]) {
      if (!$(field).reportValidity()) return;
      if ($(field).value !== '') config[key] = $(field).valueAsNumber;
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
  const prefix = { session:'ses_', loop:'ses_loop_', schedule:'sched_' }[mode];
  if (createAttempt?.key !== key) createAttempt = { key, id:`${prefix}${uuid().replaceAll('-', '')}` };
  creating = true;
  $('close-create').disabled = true;
  $('make-session').disabled = true;
  pickerFeedback('正在提交…');
  try {
    const endpoint = { session:'/api/session', loop:'/api/loops', schedule:'/api/schedules' }[mode];
    const session = await api(endpoint, { id:createAttempt.id, directory, model, ...config });
    createAttempt = undefined;
    if (mode !== 'session') {
      $('create-dialog').close();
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

async function openCollaboration(taskId) {
  if (typeof taskId === 'string') {
    await openTaskDiscussion(taskId, true);
    return;
  }
  collaborationHistoryLimit = 0;
  $('collaboration-feedback').textContent = '';
  $('collaboration-dialog').showModal();
  renderCollaborationViews();
  await refreshCollaboration();
}

function updateCollaborationPins() {
  for (const card of $('discussion-workflow-content').querySelectorAll('.collaboration-card')) {
    const pin = card.querySelector('.pin-icon-button');
    renderCollaborationPin(pin, pin.dataset.taskId, pin.dataset.taskTitle);
  }
}
$('open-collaboration').addEventListener('click', openCollaboration);
$('new-collaboration').addEventListener('click', () => {
  $('collaboration-dialog').close();
  $('create-collaboration-dialog').showModal();
});
$('close-create-collaboration').addEventListener('click', () => $('create-collaboration-dialog').close());
$('create-collaboration-dialog').addEventListener('close', openCollaboration);
$('create-collaboration-dialog').addEventListener('cancel', event => {
  if ($('make-collaboration').disabled) event.preventDefault();
});
let collaborationAttempt;
$('create-collaboration-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = $('make-collaboration');
  if (submit.disabled) return;
  const input = {
    goal:$('collaboration-goal').value.trim(), acceptance:$('collaboration-acceptance').value.trim(),
    background:$('collaboration-background').value.trim(),
    directories:$('collaboration-directories').value.split('\n').map(line => line.trim()).filter(Boolean),
  };
  const key = JSON.stringify(input);
  if (collaborationAttempt?.key !== key) collaborationAttempt = { key, id:`collab_${uuid().replaceAll('-', '')}` };
  submit.disabled = $('close-create-collaboration').disabled = true;
  const feedback = $('create-collaboration-feedback');
  setFeedback(feedback, '正在创建…');
  try {
    await api('/api/collaboration', { id:collaborationAttempt.id, ...input });
    collaborationAttempt = null;
    event.target.reset();
    setFeedback(feedback, '');
    $('create-collaboration-dialog').close();
  } catch (error) {
    setFeedback(feedback, error.message, true);
  } finally {
    submit.disabled = $('close-create-collaboration').disabled = false;
  }
});

function collaborationNotes(input, names) {
  const section = node('section', '', 'collaboration-stage collaboration-notes');
  const heading = node('strong', '共享记录');
  const entries = node('div', '', 'collaboration-notes');
  const form = node('form', '', 'collaboration-notes');
  const text = node('textarea');
  text.rows = 2;
  text.maxLength = 2000;
  text.required = true;
  text.placeholder = '记下新的约定或补充说明…';
  text.setAttribute('aria-label', '新增共享记录');
  const targets = node('div', '', 'collaboration-targets');
  const actions = node('div', '', 'actions');
  let attempt;
  const save = async (notify, control) => {
    if (!text.reportValidity() || !text.value.trim() || form.dataset.saving) return;
    const selected = notify ? [...targets.querySelectorAll('input:checked')].map(check => Number(check.value)) : [];
    if (notify && !selected.length) {
      setFeedback($('discussion-view-feedback'), '请先勾选要通知的角色。', true);
      return;
    }
    const key = JSON.stringify([text.value, selected]);
    if (attempt?.key !== key) attempt = { key, id:`note_${uuid().replaceAll('-', '')}` };
    form.dataset.saving = 'true';
    const sentText = text.value;
    const saved = await collaborationAction(input.id, 'notes', { id:attempt.id, text:sentText, targets:selected }, control);
    delete form.dataset.saving;
    if (saved) {
      attempt = null;
      if (text.value === sentText) text.value = '';
    }
  };
  form.addEventListener('submit', event => event.preventDefault());
  actions.append(button('只记录', event => save(false, event.currentTarget)), button('记录并通知', event => save(true, event.currentTarget)));
  form.append(text, targets, actions);
  section.append(heading, entries, form);
  updateCollaborationTargets(section, names);
  return section;
}

function updateCollaborationTargets(section, names) {
  const targets = section.querySelector('.collaboration-targets');
  syncNodes(targets, names, ([name, index]) => `${index}:${name}`, ([name, index]) => {
    const label = node('label');
    const check = node('input');
    check.type = 'checkbox';
    check.value = index;
    label.append(check, document.createTextNode(` ${name}`));
    return label;
  });
}

function shellAccessPicker(value, label, onChange) {
  const options = [{ value:'ask', label:'逐次确认' }, { value:'allow', label:'信任此角色' }, { value:'deny', label:'禁止运行' }];
  const choice = makeChoice(label, options, [value], { allowEmpty:false, onChange:([mode]) => {
    choice.picker.dataset.mode = mode;
    onChange?.(mode);
  } });
  choice.picker.classList.add('shell-access-picker');
  choice.picker.dataset.mode = value;
  return choice;
}

function roleShellSettings({ id, index, shell }) {
  const section = node('div', '', 'actions role-shell-settings');
  const control = shellAccessPicker(shell, '此角色的 Shell 权限', mode => {
    save.hidden = mode === shell;
    hint.hidden = mode !== 'allow';
  });
  const hint = node('small', '信任后，此角色可用你的本机账号运行 Shell 命令。', 'shell-access-hint');
  hint.hidden = shell !== 'allow';
  const feedback = node('small', '', 'feedback');
  feedback.setAttribute('role', 'status');
  const save = button('应用', async () => {
    closeChoice(control.picker);
    control.trigger.disabled = save.disabled = true;
    setFeedback(feedback, '正在应用…');
    try {
      const [mode] = control.values();
      await api(`/api/collaboration/${encodeURIComponent(id)}/role/${index}/permissions`, mode);
      shell = mode;
      setFeedback(feedback, '已应用。已弹出的授权仍需单独处理。');
      refreshDetail();
      refreshCollaboration();
    } catch (error) {
      setFeedback(feedback, error.message, true);
    } finally {
      control.trigger.disabled = save.disabled = false;
      save.hidden = control.values()[0] === shell;
    }
  });
  save.hidden = true;
  save.className = 'session-action shell-access-apply';
  section.append(node('strong', 'Shell 权限', 'role-shell-heading'), control.picker, save, hint, feedback);
  return section;
}

function renderRoleShell(access) {
  const container = $('chat-role-permissions');
  const key = JSON.stringify(access ?? null);
  if (container.dataset.contentKey === key) return;
  container.dataset.contentKey = key;
  container.hidden = !access;
  container.replaceChildren();
  if (!access) return;
  if (access.shell) {
    container.append(roleShellSettings(access));
    return;
  }
  const actions = node('div', '', 'actions role-shell-settings');
  const shortcut = button('查看任务权限 →', () => openCollaboration(access.id));
  shortcut.className = 'session-action shell-access-apply';
  shortcut.setAttribute('aria-haspopup', 'dialog');
  actions.append(node('strong', access.index === 0 ? '计划拆分' : '只读角色', 'role-shell-heading'),
    node('small', '此角色不开放 Shell。'), shortcut);
  if (access.canSubmitFeedback) {
    const form = node('form', '', 'delivery-feedback-form');
    form.id = 'delivery-feedback-form';
    const text = node('input');
    text.required = true;
    text.placeholder = '例如：交付链接打不开';
    text.setAttribute('aria-label', '交付反馈内容');
    const feedback = node('small', '', 'feedback');
    feedback.setAttribute('role', 'status');
    const submit = node('button', '交给主 Agent', 'session-action delivery-feedback-send');
    submit.type = 'submit';
    form.hidden = true;
    let attempt;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const value = text.value.trim();
      if (!value || submit.disabled) return;
      if (attempt?.text !== value) attempt = { text:value, id:`msg_${uuid().replaceAll('-', '')}` };
      submit.disabled = true;
      try {
        await api(`/api/collaboration/${encodeURIComponent(access.id)}/feedback`, attempt);
        setFeedback(feedback, '已交给主 Agent。');
        refreshDetail();
      } catch (error) {
        setFeedback(feedback, error.message, true);
        submit.disabled = false;
      }
    });
    const toggle = button('提交交付反馈', () => {
      form.hidden = !form.hidden;
      toggle.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) text.focus();
    });
    toggle.className = 'session-action delivery-feedback-toggle';
    toggle.setAttribute('aria-controls', form.id);
    toggle.setAttribute('aria-expanded', 'false');
    const pixel = node('span', '', 'delivery-feedback-icon');
    pixel.setAttribute('aria-hidden', 'true');
    toggle.prepend(pixel);
    const chevron = node('span', '▾', 'choice-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    toggle.append(chevron);
    actions.append(toggle);
    form.append(text, submit, feedback);
    container.append(actions, form);
  } else {
    container.append(actions);
  }
  const delivery = access.deliveryFeedback;
  if (delivery && (!delivery.done || delivery.error)) container.append(node('small', delivery.error ?? (delivery.dispatched ? '已派回实施角色 · 等待处理或复验' : '主 Agent 正在处理交付反馈'), delivery.error ? 'error-message' : ''));
}

function renderCollaborationReview(container, review) {
  const key = JSON.stringify(review ?? null);
  if (key === container.dataset.contentKey) return;
  container.dataset.contentKey = key;
  container.replaceChildren();
  container.hidden = !review;
  if (!review) return;
  const { id, plan, paused, revision, error } = review;
  if (!plan && !error) {
    container.append(node('strong', paused ? '协作计划已暂停' : revision ? '主 Agent 正在重拟协作计划' : '主 Agent 正在拆分协作计划'));
    container.append(node('p', '计划就绪后会在这里显示。确认前不会派工。'));
    return;
  }

  const heading = node('h3', plan ? '待确认协作计划' : '协作计划未生成');
  container.append(heading);
  container.append(node('p', plan ? '检查角色分工和交付顺序。确认后才会派工，最后由独立 Agent 验收。' : error, plan ? '' : 'error-message'));
  if (plan?.order) container.append(node('p', `派工顺序：${collaborationOrders[plan.order]}`));

  const actions = node('div', '', 'actions');
  const feedback = node('p', '', 'feedback');
  feedback.setAttribute('role', 'status');
  const form = node('form');
  form.hidden = true;
  const label = node('label', '修改意见');
  const input = node('textarea');
  input.required = true;
  input.rows = 3;
  input.maxLength = 6000;
  input.placeholder = '例如：加一个独立的产品 Agent，先定交互、接口约定和验收标准，再交给前后端实现。';
  label.append(input);
  const submit = node('button', '提交修改意见', 'primary');
  submit.type = 'submit';
  const cancel = button('取消', () => toggleRevision(false));
  form.append(label, submit, cancel);

  const revise = button(plan ? '退回修改' : '补充意见并重试', () => toggleRevision(true));
  const shellControls = new Map();
  const approve = button('确认并派工', () => {
    const shell = Object.fromEntries([...shellControls].map(([index, control]) => [index, control.values()[0]]));
    act('approve', { revision, shell }, '正在确认并派工…');
  });
  approve.className = 'primary';
  if (plan) actions.append(approve);
  actions.append(revise);
  if (paused) container.append(node('p', '请在协作任务卡里继续派工，再确认或退回计划。'));
  container.append(actions, form, feedback);

  if (plan) {
    const roles = plan.roles?.length ? plan.roles : plan.assignments.map((assignment, index) => ({ name:`仓库 ${index + 1} · 实施`, assignment }));
    const list = node('ol', '', 'collaboration-plan-roles');
    for (const [index, role] of roles.entries()) {
      const item = node('li');
      const details = node('details');
      const summary = node('summary', role.name);
      if (role.read_only) summary.append(node('small', '只读', 'role-read-only'));
      if (role.after?.length) summary.append(node('small', ` · 等待 ${role.after.map(i => roles[i - 1].name).join('、')}`));
      details.append(summary, node('p', role.assignment));
      item.append(details);
      if (!role.read_only) {
        const label = node('div', '', 'role-shell-choice');
        label.append(node('small', 'Shell 权限'));
        const control = shellAccessPicker('ask', `${role.name}的 Shell 权限`);
        control.trigger.disabled = paused;
        shellControls.set(index + 1, control);
        label.append(control.picker);
        item.append(label);
      }
      list.append(item);
    }
    container.append(list, node('small', '信任后，该角色可用你的本机账号运行 Shell 命令；只读角色不开放 Shell。'));
  }

  approve.disabled = revise.disabled = paused;
  function toggleRevision(open) {
    form.hidden = !open;
    actions.hidden = open;
    (open ? input : revise).focus();
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) {
      setFeedback(feedback, '请填写修改意见。', true);
      input.focus();
      return;
    }
    act('revise', { revision, feedback:text }, '正在退回给主 Agent…');
  });
  async function act(action, body, pending) {
    for (const { picker } of shellControls.values()) closeChoice(picker);
    const controls = [approve, revise, submit, cancel, input, ...[...shellControls.values()].map(choice => choice.trigger)];
    if (approve.disabled) return;
    controls.forEach(control => control.disabled = true);
    setFeedback(feedback, pending);
    try {
      await api(`/api/collaboration/${encodeURIComponent(id)}/${action}`, body);
      setFeedback(feedback, action === 'approve' ? '计划已确认，等待派工。' : '修改意见已提交，等待主 Agent 重拟。');
      if (discussionMode && discussionTaskId === id) {
        setFeedback($('discussion-view-feedback'), feedback.textContent);
      }
      refreshDetail();
      await collaborationRequest;
      refreshCollaboration();
    } catch (error) {
      setFeedback(feedback, error.message, true);
      controls.forEach(control => control.disabled = false);
    }
  }
}

let collaborationRequest;
let collaborationTasks = [];
const collaborationHistoryPageSize = 20;
let collaborationHistoryLimit = 0;
let discussionMode = false;
let discussionTaskId = null;
let hiddenChatPosition;
const discussionBoards = new Map();

function switchSessionView(discussion, restore = true) {
  if (discussion && !discussionMode) {
    const history = $('history');
    hiddenChatPosition = {
      ...historyPosition(history),
      follow:distanceFromLatest(history) < 40,
      paneTop:$('session-view').scrollTop,
      pageTop:window.scrollY,
    };
  }
  discussionMode = discussion;
  if (discussion) closeSideChat(false);
  $('session-view').hidden = discussion;
  $('discussion-view').hidden = !discussion;
  renderBoard();
  if (!discussion && hiddenChatPosition) {
    if (restore) {
      restoreHistoryPosition($('history'), hiddenChatPosition);
      $('session-view').scrollTop = hiddenChatPosition.paneTop;
      window.scrollTo({ top:hiddenChatPosition.pageTop, behavior:'instant' });
      updateJumpToLatest();
    }
    hiddenChatPosition = null;
  }
}

async function openTaskDiscussion(id, workflow = false) {
  if ($('collaboration-dialog').open) $('collaboration-dialog').close();
  if (discussionTaskId !== id) $('discussion-workflow').open = false;
  discussionTaskId = id;
  expandedCollaboration.add(id);
  switchSessionView(true);
  if (workflow) $('discussion-workflow').open = true;
  setFeedback($('discussion-view-feedback'), '');
  renderCollaborationViews();
  await refreshCollaboration();
  if (id && discussionMode && discussionTaskId === id) $('discussion-view-title').focus();
}

$('back-to-session').addEventListener('click', () => {
  switchSessionView(false);
  $('detail-title').focus({ preventScroll:true });
});

$('toggle-collaboration-history').addEventListener('click', () => {
  collaborationHistoryLimit = collaborationHistoryLimit ? 0 : collaborationHistoryPageSize;
  renderCollaborationViews();
  $('collaboration-list').scrollTop = 0;
});
$('more-collaboration-history').addEventListener('click', () => {
  collaborationHistoryLimit += collaborationHistoryPageSize;
  renderCollaborationViews();
});

async function refreshCollaboration() {
  if (!$('collaboration-dialog').open && !discussionMode) return;
  if (collaborationRequest) return collaborationRequest;
  collaborationRequest = loadCollaboration();
  return collaborationRequest;
}

async function loadCollaboration() {
  try {
    collaborationTasks = (await api('/api/collaboration')).reverse();
    renderCollaborationViews();
  } catch (error) {
    setFeedback($(discussionMode ? 'discussion-view-feedback' : 'collaboration-feedback'), error.message, true);
  } finally {
    collaborationRequest = null;
  }
}

function renderCollaborationList() {
    const activity = new Map();
    const agents = new Map(snapshot?.agents.map(agent => [agent.id, agent]));
    for (const agent of agents.values()) {
      let root = agent;
      const visited = new Set();
      while (root.parentId && agents.has(root.parentId) && !visited.has(root.id)) {
        visited.add(root.id);
        root = agents.get(root.parentId);
      }
      const id = collaborationId(root.id);
      if (!id) continue;
      const previous = activity.get(id);
      activity.set(id, { active:isActive(agent) || Boolean(previous?.active), at:Math.max(previous?.at ?? 0, agent.lastConversationAt ?? agent.createdAt ?? 0) });
    }
    const cutoff = Date.now() - threeDays;
    const recent = [];
    const history = [];
    const ranked = collaborationTasks.map(task => {
      const session = activity.get(task.input.id);
      const at = Math.max(task.created_at ?? 0, session?.at ?? 0, (task.board?.completed_at ?? 0) * 1000,
        ...(task.board?.posts ?? []).map(post => post.at * 1000));
      return { task, at, active:session?.active };
    }).sort((a, b) => b.at - a.at);
    for (const { task, at, active } of ranked) {
      (active || at >= cutoff ? recent : history).push(task);
    }
    const showingHistory = collaborationHistoryLimit > 0;
    const tasks = showingHistory ? history.slice(0, collaborationHistoryLimit) : recent;
    $('collaboration-range').textContent = showingHistory ? '历史任务 · 每次显示 20 条' : '显示最近 3 天有活动的任务，以及运行中或有待处理会话的任务。';
    const toggle = $('toggle-collaboration-history');
    toggle.hidden = !history.length && !showingHistory;
    toggle.textContent = showingHistory ? '返回近期任务' : `查看历史任务（${history.length}）`;
    toggle.setAttribute('aria-pressed', String(showingHistory));
    $('more-collaboration-history').hidden = !showingHistory || history.length <= collaborationHistoryLimit;
    syncNodes($('collaboration-list'), tasks.length ? tasks : [null], task => task?.input.id ?? `empty:${showingHistory}`, task => {
      if (!task) return node('small', showingHistory ? '没有历史任务。' : '没有近期的协作任务。');
      const summary = node('article', '', 'request collaboration-overview');
      summary.append(node('strong', task.input.goal), node('p', `验收条件：${task.input.acceptance}`), node('small'),
        button('打开讨论板', () => openTaskDiscussion(task.input.id)));
      return summary;
    }, (task, summary) => {
      if (task) summary.children[2].textContent = collaborationSummaries.get(task.input.id)?.status ?? '协作任务';
    });
}

function renderCollaborationViews() {
  if ($('collaboration-dialog').open) renderCollaborationList();
  if (!discussionMode) return;
  const task = collaborationTasks.find(item => item.input.id === discussionTaskId);
  $('discussion-view-goal').textContent = task?.input.goal ?? '从左侧选择一个协作任务。';
  $('discussion-workflow').hidden = !task;
  const content = $('discussion-view-content');
  if (!task) {
    $('discussion-view').append($('discussion-workflow'));
    content.replaceChildren();
    $('discussion-workflow-content').replaceChildren();
    return;
  }
  let board = discussionBoards.get(discussionTaskId);
  if (!board) {
    board = collaborationDiscussionBoard(discussionTaskId);
    discussionBoards.set(discussionTaskId, board);
  }
  const workflow = $('discussion-workflow');
  const overview = board.querySelector('.discussion-overview-panel');
  if (workflow.parentElement !== overview) overview.append(workflow);
  if (content.firstElementChild !== board) content.replaceChildren(board);
  renderCollaborationWorkflow(task, board);
}

function renderCollaborationWorkflow(task, boardSection) {
    const rows = [{ task, sessions:task.steps.map((_, index) => {
      const id = `ses_${task.input.id}_${index}`;
      return snapshot?.agents.find(agent => agent.id === id && agent.canReply)?.status ?? null;
    }) }];
    syncNodes($('discussion-workflow-content'), rows, row => `task:${row.task.input.id}`, row => {
      const card = node('details', '', 'collaboration-card');
      const summary = node('summary');
      summary.append(node('strong'), node('small'));
      const { id, goal } = row.task.input;
      const pin = sessionPinButton(event => {
        event.preventDefault();
        toggleSessionPin(id, goal);
      });
      pin.dataset.taskId = id;
      pin.dataset.taskTitle = goal;
      summary.append(pin);
      const details = node('div', '', 'collaboration-details');
       details.append(node('div', '', 'collaboration-stages'), collaborationNotes(row.task.input, []));
      card.open = true;
      card.append(summary, details);
      return card;
    }, (row, card) => {
      const { task, sessions } = row;
       const { input, plan, steps, reports, review, alignment, confirmed = {}, discussions = [], review_history: reviewHistory = [] } = task;
      const contentKey = JSON.stringify(row);
      if (card.dataset.contentKey === contentKey) return;
      card.dataset.contentKey = contentKey;
      const summary = card.firstElementChild;
       const [details, notesSection] = card.lastElementChild.children;
      renderCollaborationPin(summary.lastElementChild, input.id, input.goal);
      const delivered = Number(Boolean(plan)) + reports.filter(report => report?.decision === 'delivered').length + Number(Boolean(review));
      const waiting = sessions.filter(status => status === 'waiting').length;
      const running = sessions.filter(status => status === 'running').length;
       const status = review ? collaborationVerdicts[review.verdict]
         : waiting ? `${waiting} 个等主人处理`
         : reports.some(report => report?.decision === 'needs_input') || discussions.some(topic => topic.error && !topic.reply) ? '等主人决定'
        : steps.some(step => step.error) ? '停止推进'
        : task.paused ? '已暂停'
        : running ? `${running} 个运行中`
         : discussions.some(topic => !topic.reply) ? '有角色在等回复'
         : reviewHistory.length ? `返工与复验 · 第 ${reviewHistory.length} 轮`
         : alignment && Object.keys(confirmed).length < plan.roles.filter(role => !role.read_only).length ? '正在对齐约定'
         : !plan ? (task.revision ? '正在重拟计划' : '正在拆分') : task.approved ? '实施与验收' : '待确认计划';
      summary.firstElementChild.textContent = input.goal;
      summary.firstElementChild.title = input.goal;
      summary.children[1].textContent = `${status} · 已交付 ${delivered}/${steps.length}`;
      details.replaceChildren(node('small', `验收条件：${input.acceptance}`));
      if (input.background) details.append(node('p', `共享背景：${input.background}`));
      if (input.directories.length) details.append(node('small', `关联目录：${input.directories.join(' · ')}`));
      if (plan?.order) details.append(node('strong', `派工顺序：${collaborationOrders[plan.order]}`));
      const names = !plan && steps.length === 1 ? ['主 Agent · 拆分']
        : task.flexible ? ['主 Agent · 拆分', ...(plan?.roles ?? []).map(role => role.name), ...(plan ? ['独立验收'] : [])]
        : ['主 Agent · 拆分', '仓库 1 · 实施', '仓库 2 · 实施', '独立验收'];
      const reviewIndex = steps.length - 1;
      for (const [index, name] of names.entries()) {
        const stage = node('div', '', 'collaboration-stage');
        const step = steps[index];
        const result = index === 0 ? plan : index === reviewIndex ? review : reports[index - 1];
         const topic = discussions.find(topic => topic.from === index && !topic.reply);
         const status = result?.decision === 'needs_input' || topic?.error ? '等主人决定' : topic ? `等 ${names[topic.to]} 回复` : result ? '已交付' : step.error ? '停止推进' : sessions[index] === 'waiting' ? '等主人处理' : step.sent ? '已派发' : step.submitting ? '正在投递' : '尚未派发';
        stage.append(node('strong', `${name} · ${status}`));
        if (index > 0 && index < reviewIndex) {
          const role = plan?.roles?.[index - 1];
          const directories = role ? role.directories.map(i => input.directories[i - 1]) : [input.directories[index - 1]];
          stage.append(node('small', directories.length ? directories.join(' · ') : '任务专用目录'));
          if (role?.read_only) stage.append(node('small', '只读'));
          else if (task.approved) stage.append(roleShellSettings({ id:input.id, index, shell:step.shell ?? 'ask' }));
           const pending = role?.after.filter(i => reports[i - 1]?.decision !== 'delivered');
           if (pending?.length) stage.append(node('small', `交付依赖：${pending.map(i => names[i]).join('、')}`));
           if (plan) stage.append(node('p', role?.assignment ?? plan.assignments[index - 1]));
           if (alignment?.[index]) stage.append(node('small', confirmed[index] ? `已确认约定：${confirmed[index]}` : `待共同确认：${alignment[index]}`));
          if (result?.decision === 'delivered') stage.append(node('small', `交接：${result.summary}\n文件：${result.files}\n测试：${result.tests}`));
       }
        if (reviewHistory.length) {
          const discussionSection = node('section', '', 'request collaboration-plan');
          discussionSection.append(node('h3', '返工记录'));
         for (const [index, finding] of reviewHistory.entries()) {
           const entry = node('div', '', 'collaboration-stage');
           entry.append(node('strong', `独立验收 · 第 ${index + 1} 次返工`), node('p', finding.summary));
           if (finding.owners?.length) entry.append(node('small', `派回：${finding.owners.map(i => names[i]).join('、')}`));
           discussionSection.append(entry);
         }
         details.append(discussionSection);
       }
        if (index === reviewIndex && review) stage.append(node('p', `${collaborationVerdicts[review.verdict]}：${review.summary}`));
        if (step.error) stage.append(node('small', step.error, 'error-message'));
        if (step.dispatch_note) stage.append(node('small', `投递待确认：${step.dispatch_note}`));
        if (sessions[index]) stage.append(button('打开会话', () => {
          selectSession(`ses_${input.id}_${index}`);
        }));
        details.append(stage);
      }
      const notes = task.notes ?? [];
      const entries = notesSection.children[1];
      syncNodes(entries, notes.length ? notes : [null], note => JSON.stringify(note), note => {
        if (!note) return node('small', '还没有追加记录。');
        const entry = node('div', '', 'collaboration-stage');
        entry.append(node('small', note.author == null ? '主人' : names[note.author]), node('p', note.text));
        if (note.targets.length) entry.append(node('small', note.targets.map(index => `${names[index]}：${note.sent.includes(index) ? '已投递' : '待投递'}`).join(' · ')));
        if (note.error) entry.append(node('small', note.error, 'error-message'));
        return entry;
      });
      updateCollaborationTargets(notesSection, names.map((name, index) => [name, index]));
       boardSection.updateBoard(task, names, sessions);
      if (!review) {
        const actions = node('div', '', 'actions');
        actions.append(button(task.paused ? '继续派工' : '暂停后续派工', event => collaborationAction(input.id, 'pause', !task.paused, event.currentTarget)));
        if (task.paused) actions.append(node('small', '已暂停后续派工，已发出的会话仍可继续。'));
        details.append(actions);
      }
    });
}

function collaborationProgress(task, names, sessions) {
  const { steps, reports, plan, review, alignment, confirmed, discussions = [] } = task;
  const end = steps.length - 1;
  return names.map((name, index) => {
    const step = steps[index];
    const report = reports[index - 1];
    const topic = discussions.find(topic => topic.from === index && !topic.reply);
    const state = (label, reason = '', tone = '') => ({ name, label, reason, tone });
    if (step.error) return state('已停工', step.error, 'blocked');
    if (sessions[index] === 'waiting') return state('等你处理', '请在会话里查看授权或输入请求。', 'blocked');
    if (index === 0 && plan) return state(task.approved ? '计划已批准' : '待批准', '', task.approved ? 'done' : 'blocked');
    if (index === end && review) return state(collaborationVerdicts[review.verdict], '', review.verdict === 'pass' ? 'done' : 'blocked');
    if (report?.decision === 'delivered') return state('已交付', '', 'done');
    if (report?.decision === 'needs_input' || topic?.error) return state('等你决定', report?.question ?? topic.error, 'blocked');
    if (topic) return state('等同伴回复', `等待 ${names[topic.to]} 答复。`);
    if (sessions[index] === 'running') return state('进行中', '', 'running');
    if (task.paused) return state('已暂停', '后续派工已暂停。');
    if (step.dispatch_note) return state('投递待确认', step.dispatch_note, 'blocked');
    if (index > 0 && !task.approved) return state('未派工', '等待计划批准。');
    const legacy = plan?.order === 'first_then_second' && index === 2 ? [1] : plan?.order === 'second_then_first' && index === 1 ? [2] : [];
    const dependencies = index === end ? reports.map((_, i) => i + 1) : plan?.roles?.[index - 1]?.after ?? legacy;
    const waiting = dependencies.filter(i => reports[i - 1]?.decision !== 'delivered');
    if (index > 0 && index < end && alignment && !plan?.roles?.[index - 1]?.read_only && !confirmed?.[index]) {
      return state('对齐中', alignment[index] ? '等待其他角色完成对齐。' : '正在等待提出开工约定。');
    }
    if (waiting.length) return state('等待上游', `等 ${waiting.map(i => names[i]).join('、')} 交付。`);
    return state(step.sent ? '等待结果' : '待派工');
  });
}

function renderDiscussionProgress(container, task, states) {
  const key = JSON.stringify([states, task.reports, task.review, task.paused]);
  if (key === container.dataset.contentKey) return;
  container.dataset.contentKey = key;
  const heading = node('div', '', 'discussion-section-heading');
  const delivered = task.reports.filter(report => report?.decision === 'delivered').length;
  heading.append(node('h3', '任务进度'));
  if (task.reports.length) heading.append(node('small', `${delivered}/${task.reports.length} 个角色已交付`));
  const list = node('ul', '', 'discussion-progress-roles');
  for (const [index, state] of states.entries()) {
    const role = node('li');
    const badge = node('span', state.label, 'discussion-progress-badge');
    badge.dataset.tone = state.tone;
    role.append(node('strong', state.name), badge);
    if (state.reason) role.append(node('small', state.reason));
    if (task.steps[index].error) role.append(button('查看会话', () => selectSession(`ses_${task.input.id}_${index}`)));
    list.append(role);
  }
  container.replaceChildren(heading, list);
}

function collaborationDiscussionBoard(id) {
  const section = node('section', '', 'discussion-board');
  const decisions = discussionDecisions();
  const feed = node('div', '', 'discussion-board-feed');
  const timeline = node('div', '', 'discussion-timeline');
  const overview = node('section', '', 'discussion-overview-panel');
  const progress = node('div', '', 'discussion-progress');
  overview.append(progress);
  const tools = node('div', '', 'discussion-board-tools');
  const heading = node('div', '', 'discussion-section-heading');
  const count = node('small');
  heading.append(node('h3', '任务讨论'), count);
  timeline.append(overview, decisions.container, tools, feed);
  const editor = node('div', '', 'discussion-editor');
  const controls = node('div', '', 'discussion-editor-actions');
  const sendTools = node('div', '', 'discussion-send-tools');
  const replyBar = node('div', '', 'discussion-reply-bar');
  const reply = node('small');
  const composer = node('textarea');
  composer.placeholder = '发起话题、同步进度，或选择角色发送 @ 提醒';
  composer.setAttribute('aria-label', '讨论板留言');
  composer.maxLength = 2000;
  const kinds = { discussion:'讨论', progress:'进度', pending:'待对齐', decision:'约定', request:'请处理' };
  const kind = makeChoice('留言类型', Object.entries(kinds).map(([value, label]) => ({ value, label })), ['discussion'], { allowEmpty:false });
  let mentions = makeChoice('@ 角色', [], [], { multiple:true });
  const remind = node('input');
  remind.type = 'checkbox';
  remind.checked = true;
  const reminder = node('label', '', 'discussion-reminder');
  reminder.append(remind, document.createTextNode('提醒主 Agent'));
  function updateReminder(targets = mentions.values()) {
    reminder.lastChild.textContent = targets.length ? `提醒已选 ${targets.length} 个角色` : '提醒主 Agent';
    send.textContent = remind.checked ? '发布并提醒' : '仅发布';
  }
  remind.addEventListener('change', () => updateReminder());
  const feedback = node('small');
  feedback.setAttribute('role', 'status');
  let thread = null;
  function selectThread(post) {
    thread = post?.id ?? null;
    reply.textContent = post ? `正在回复：${post.text.slice(0, 60)}` : '';
    replyBar.hidden = !post;
  }
  const cancel = button('取消回复', () => selectThread(null));
  replyBar.append(reply, cancel);
  replyBar.hidden = true;
  async function act(input, control) {
    control.disabled = true;
    setFeedback(feedback, '');
    try {
      await api(`/api/collaboration/${encodeURIComponent(id)}/board`, input);
      await refreshCollaboration();
      return true;
    } catch (error) {
      setFeedback(feedback, error.message, true);
      return false;
    } finally {
      control.disabled = control === send && composer.disabled;
    }
  }
  const send = button('发布并提醒', async event => {
    const value = composer.value;
    if (!value.trim()) return;
    if (await act({ action:'post', thread, text:value, kind:kind.values()[0], mentions:mentions.values().map(Number), remind:remind.checked }, event.currentTarget)) {
      if (composer.value === value) composer.value = '';
      selectThread(null);
    }
  });
  send.className = 'primary';
  const clear = button('清理讨论板', event => {
    if (window.confirm('清空这项任务的留言和待发送的 @ 提醒？')) act({ action:'clear' }, event.currentTarget);
  });
  const retention = node('details', '', 'discussion-retention discussion-disclosure');
  const autoConfirm = node('input');
  autoConfirm.type = 'checkbox';
  const autoConfirmLabel = node('label', '', 'discussion-auto-confirm');
  autoConfirmLabel.append(autoConfirm, document.createTextNode('允许 Agent 自动确认约定'));
  const autoConfirmHelp = node('p', '相关角色明确达成一致后，Agent 可确认约定。需要你拍板的事项仍会留在「待你处理」。');
  autoConfirmHelp.id = `discussion-auto-confirm-help-${id}`;
  autoConfirm.setAttribute('aria-describedby', autoConfirmHelp.id);
  let savedAutoConfirm = false;
  autoConfirm.addEventListener('change', async () => {
    const enabled = autoConfirm.checked;
    if (await act({ action:'set_auto_confirm', enabled }, autoConfirm)) savedAutoConfirm = enabled;
    autoConfirm.checked = savedAutoConfirm;
  });
  const settings = node('div', '', 'discussion-settings-panel discussion-disclosure-body');
  const policy = node('dl', '', 'discussion-retention-policy');
  policy.append(node('dt', '留言上限'), node('dd', '120 条'), node('dt', '验收通过后'), node('dd', '保留 30 天'),
    node('dt', '未验收话题'), node('dd', '闲置 90 天后清理'));
  settings.append(autoConfirmLabel, autoConfirmHelp, node('h4', '留言保留'), policy, clear);
  retention.append(node('summary', '讨论设置'), settings);
  tools.append(heading, retention);
  sendTools.append(kind.picker, mentions.picker, reminder);
  controls.append(sendTools, send);
  editor.append(replyBar, composer, controls, feedback);
  section.append(timeline, editor);
  section.updateBoard = (task, names, sessions) => {
    const { board, delivery_feedback:deliveryFeedback } = task;
    savedAutoConfirm = Boolean(board?.auto_confirm);
    if (!autoConfirm.disabled) autoConfirm.checked = savedAutoConfirm;
    decisions.update(task, names);
    const states = collaborationProgress(task, names, sessions);
    renderDiscussionProgress(progress, task, states);
    const posts = board?.posts ?? [];
    const groups = new Map(posts.filter(post => !post.thread).map(post => [post.id, [post]]));
    for (const post of posts) if (post.thread) groups.get(post.thread)?.push(post);
    if (thread && !groups.has(thread)) selectThread(null);
    const options = names.map((label, value) => ({ label, value }));
    const optionKey = JSON.stringify(options);
    if (mentions.picker.dataset.options !== optionKey) {
      const next = makeChoice('@ 角色', options, mentions.values(), { multiple:true, onChange:updateReminder });
      next.picker.dataset.options = optionKey;
      mentions.picker.replaceWith(next.picker);
      mentions = next;
      updateReminder();
    }
    clear.hidden = !posts.length;
    count.textContent = `${groups.size} 个话题 · ${posts.length} 条留言`;
    const feedbackPending = deliveryFeedback && !deliveryFeedback.done && !deliveryFeedback.error;
    const round = task.review_history?.length ?? 0;
    const followUpOwners = names.slice(1, -1)
      .map((label, i) => ({ label, value:i + 1 }))
      .filter(({ value }) => !task.plan?.roles?.[value - 1]?.read_only);
    const canFollowUp = task.approved && !task.paused && task.review?.verdict === 'pass' && !feedbackPending && followUpOwners.length > 0;
    const expired = !feedbackPending && board?.completed_at && Date.now() / 1000 >= board.completed_at + 30 * 86400;
    send.disabled = Boolean(expired);
    composer.disabled = Boolean(expired);
    const notices = index => {
      if (task.paused) return '任务已暂停';
      const step = task.steps[index];
      if (!step) return '角色已变更';
      if (!step.sent && step.turn === 0) return `尚未派工${states[index]?.reason ? ` · ${states[index].reason}` : ''}`;
      if (sessions[index] === 'waiting') return '会话等主人处理';
      if (sessions[index] === 'running') return '等待会话空闲';
      return board?.notice_wait?.[index] ?? '等待投递';
    };
    const followUpStatus = post => {
      const followUp = post.follow_up;
      if (!followUp) return '';
      if (followUp.verified) return '复验通过';
      if (deliveryFeedback?.source_post !== post.id) return '该轮处理已结束';
      const review = task.review;
      if (review?.verdict === 'rework') return '复验需返工';
      if (review?.verdict === 'needs_input') return '复验等你决定';
      if (task.paused) return '处理已暂停';
      const owner = states[followUp.owner];
      const reviewer = states.at(-1);
      if (task.reports[followUp.owner - 1]?.decision === 'delivered') {
        return reviewer.tone === 'blocked' ? `复验 · ${reviewer.label}` : '已提交 · 等待独立复验';
      }
      if (owner?.tone === 'blocked' || owner?.tone === 'running' || task.steps[followUp.owner]?.sent) return owner.label;
      return '已安排 · 等待派工';
    };
    syncNodes(feed, groups.size ? [...groups.values()].reverse() : [null], group => JSON.stringify([group, names, expired,
      group?.flatMap(p => p.mentions.map(notices)), group?.filter(p => p.kind === 'request' && p.role == null).map(p =>
        [followUpStatus(p), p.follow_up ? null : canFollowUp, round])]), group => {
      if (!group) {
        const empty = node('div', '', 'discussion-empty');
        empty.append(node('strong', expired ? '讨论保留期已过' : '还没有话题'), node('p', expired ? '可以通过交付反馈重新开启工作。' : '发一条进度、提出问题，或记录一个约定。'));
        return empty;
      }
      const [root, ...replies] = group;
       const entry = node('article', '', 'discussion-board-thread');
       const renderPost = post => {
         const row = node('div', '', post.thread ? 'discussion-board-reply' : 'discussion-board-post');
         row.dataset.authorRole = post.role ?? 'owner';
        const replied = index => replies.some(reply => reply.id !== post.id && reply.role === index && reply.at >= post.at);
        const targets = post.mentions.map(index => `${names[index] ?? '原角色'} · ${post.notified.includes(index) ? (replied(index) ? '已回帖' : '已通知') : notices(index)}`);
        if (!post.mentions.includes(0) && post.notified.includes(0)) targets.push(replied(0) ? '主 Agent · 已回帖' : '主 Agent · 已代收');
        const date = new Date(post.at * 1000);
        const time = node('time', date.toLocaleString('zh-CN', { timeZone:'Asia/Shanghai', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' }));
        time.dateTime = date.toISOString();
        const meta = node('div', '', 'discussion-post-meta');
        const badge = node('small', post.agreed ? '已确认约定' : kinds[post.kind], 'discussion-status');
        badge.dataset.kind = post.agreed ? 'decision' : post.kind;
         meta.append(node('strong', post.author, 'discussion-author'), badge, time);
        row.append(meta, node('p', post.text));
        if (targets.length) row.append(node('small', targets.join(' · '), 'discussion-mentions'));
         if (post.confirmed_by) {
           const confirmation = node('div', '', 'discussion-confirmation');
           confirmation.append(node('strong', `${post.confirmed_by} · 确认记录`));
           if (post.confirmation) confirmation.append(node('p', post.confirmation));
           row.append(confirmation);
         }
         if (post.kind === 'request' && post.role == null) {
           if (post.follow_up) {
             const status = node('div', '', 'discussion-follow-up-status');
             status.append(node('strong', `${names[post.follow_up.owner] ?? '执行负责人'} · ${followUpStatus(post)}`),
               node('p', `完成标准：${post.follow_up.acceptance}`));
             row.append(status);
           } else if (!expired && canFollowUp) {
             row.append(discussionFollowUpForm(id, post, round, followUpOwners));
           }
         }
         return row;
      };
      entry.append(renderPost(root));
      if (replies.length) {
        const threadReplies = node('div', '', 'discussion-replies');
        threadReplies.append(node('small', `${replies.length} 条回复`), ...replies.map(renderPost));
        entry.append(threadReplies);
      }
      const actions = node('div', '', 'discussion-thread-actions');
      if (!expired) actions.append(button('回复话题', () => { selectThread(root); composer.focus(); }));
      if (!root.agreed && !expired) actions.append(button('标为已确认约定', event => act({ action:'resolve', thread:root.id }, event.currentTarget)));
      entry.append(actions);
      return entry;
    });
  };
  return section;
}

function discussionFollowUpForm(id, post, round, options) {
  const details = node('details', '', 'discussion-follow-up discussion-disclosure');
  const summary = node('summary', '安排处理');
  const form = node('form', '', 'discussion-disclosure-body discussion-decision-form');
  const suggested = options.filter(option => post.mentions.includes(option.value));
  const owner = makeChoice('执行负责人', options, suggested.length === 1 ? [suggested[0].value] : []);
  const label = node('label', '完成标准');
  const acceptance = node('textarea');
  acceptance.required = true;
  acceptance.rows = 2;
  acceptance.placeholder = '例如：从原入口打开新版页面，并用测试数据验证修改和回读';
  label.append(acceptance);
  const submit = node('button', '确认派工', 'primary');
  const feedback = node('small', '', 'feedback');
  feedback.setAttribute('role', 'status');
  let attempt;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const [role] = owner.values();
    const standard = acceptance.value.trim();
    if (!role || !standard) {
      setFeedback(feedback, '请选择一位执行负责人并填写完成标准。', true);
      return;
    }
    if (submit.disabled) return;
    if (attempt?.owner !== role || attempt?.acceptance !== standard) {
      attempt = { id:`msg_${uuid().replaceAll('-', '')}`, owner:role, round, acceptance:standard };
    }
    await collaborationAction(id, `board/${encodeURIComponent(post.id)}/follow-up`, attempt, submit, feedback);
  });
  form.append(owner.picker, label, submit, feedback);
  details.append(summary, form);
  return details;
}

function discussionDecisions() {
  const container = node('div', '', 'discussion-decisions');
  const pending = node('section', '', 'discussion-pending');
  const count = node('small', '', 'discussion-status');
  const heading = node('div', '', 'discussion-section-heading');
  heading.append(node('h3', '待你处理'), count);
  const list = node('div', '', 'discussion-pending-list');
  pending.append(heading, list);
  const history = node('details', '', 'discussion-decision-history discussion-disclosure');
  const label = node('summary', '决定与阻塞记录');
  const recordCount = node('span', '', 'discussion-disclosure-count');
  label.append(recordCount);
  const records = node('div', '', 'discussion-decision-records');
  history.append(label, records);
  container.append(pending, history);

  function update(task, names) {
    const { input:{ id }, plan, steps, reports, review, paused, discussions = [], notes = [], review_history:reviewHistory = [] } = task;
    const cards = [];
    const past = [];
    if (!task.approved && (plan || steps[0].error)) {
      const request = { id, plan, paused, revision:task.revision, error:steps[0].error };
      cards.push({ key:JSON.stringify(request), create:() => {
        const card = node('article', '', 'discussion-decision collaboration-plan');
        renderCollaborationReview(card, request);
        const actions = card.querySelector(':scope > .actions');
        if (actions) card.append(actions, card.querySelector(':scope > form'), card.querySelector(':scope > .feedback'));
        return card;
      } });
    }
    reports.forEach((report, offset) => {
      if (report?.decision !== 'needs_input') return;
      const index = offset + 1;
      const turn = steps[index].turn;
      const name = names[index];
      cards.push({ key:JSON.stringify(['role', index, turn, name, report]), create:() => {
        const card = discussionDecisionCard(name, report.question, report.summary);
        card.append(discussionDecisionForm(id, `role/${index}/answer`, { body:{ turn } }));
        return card;
      } });
    });
    discussions.forEach((topic, index) => {
      const author = names[topic.from];
      const recipient = names[topic.to];
      if (topic.error && !topic.reply) {
        cards.push({ key:JSON.stringify(['discussion', index, author, topic.question, topic.error]), create:() => {
          const card = discussionDecisionCard(author, topic.question, topic.error);
          card.append(discussionDecisionForm(id, `discussion/${index}/answer`));
          return card;
        } });
      } else {
        past.push({
          id:`discussion:${index}`, title:'阻塞提问', text:topic.question,
          author:{ name:author, role:topic.from },
          responder:topic.owner_answered ? { name:'主人', role:'owner' } : { name:recipient, role:topic.to },
          response:topic.reply, waiting:!topic.reply,
        });
      }
    });
    const round = reviewHistory.length;
    if (review && review.verdict !== 'pass') {
      const options = names.slice(1, -1).flatMap((name, offset) => plan?.roles?.[offset]?.read_only ? [] : [{ value:offset + 1, label:name }]);
      cards.push({ key:JSON.stringify(['review', round, review, options]), create:() => {
        const owners = makeChoice('选择返工负责人', options, review.owners ?? [], { multiple:true });
        const card = discussionDecisionCard('独立验收', review.verdict === 'needs_input' ? '验收需要你的决定' : '需要安排返工');
        card.append(node('p', review.summary));
        card.append(discussionDecisionForm(id, 'rework', { owners, round, required:review.verdict === 'needs_input' }));
        return card;
      } });
    }
    const owner = { name:'主人', role:'owner' };
    if (task.approved) past.push({ id:'approved', title:'计划已确认', text:'角色按依赖派工。', author:owner });
    if (task.revision_feedback) past.push({ id:'revision', title:'最近一次计划修改意见', text:task.revision_feedback, author:owner });
    for (const note of notes) {
      if (note.answered_question) past.push({ id:note.id, title:'已提交答复', text:note.answered_question, response:note.text, responder:owner });
      else if (note.author == null && note.id.startsWith('owner_')) past.push({ id:note.id, title:'已提交答复', text:note.text, author:owner });
    }
    reviewHistory.forEach((finding, index) => past.push({
      id:`review:${index}`, title:`第 ${index + 1} 次返工`, text:finding.summary,
      author:{ name:'独立验收', role:names.length - 1 },
      response:finding.owners?.length ? `派回：${finding.owners.map(i => names[i]).join('、')}` : '',
      responseLabel:'处理情况',
    }));

    pending.hidden = cards.length === 0;
    count.textContent = `${cards.length} 项`;
    syncNodes(list, cards, card => card.key, card => card.create());
    history.hidden = past.length === 0;
    recordCount.textContent = `${past.length} 条`;
    syncNodes(records, past, record => JSON.stringify(record), ({ title, text, author, responder, response, waiting, responseLabel = '答复' }) => {
      const entry = node('article', '', 'discussion-decision-record');
      const columns = node('div', '', 'discussion-record-columns');
      const hasResponse = Boolean(response || waiting);
      columns.dataset.pair = String(hasResponse);
      columns.append(discussionRecordBlock(author, hasResponse && responseLabel === '答复' ? '原问题' : '记录', text));
      if (waiting) columns.append(discussionRecordBlock(responder, '等待回复'));
      else if (response) columns.append(discussionRecordBlock(responder, responseLabel, response));
      entry.append(node('h4', title), columns);
      return entry;
    });
  }
  return { container, update };
}

function discussionRecordBlock(author, label, text) {
  const block = node('div', '', 'discussion-record-block');
  const heading = node('div', '', 'discussion-record-heading');
  heading.append(node('small', label));
  if (author?.name) {
    block.dataset.authorRole = author.role;
    heading.append(node('strong', author.name, 'discussion-author'));
  }
  block.append(heading);
  if (text) block.append(node('p', text, 'discussion-prose'));
  return block;
}

function discussionDecisionCard(author, title, context) {
  const card = node('article', '', 'discussion-decision');
  card.append(node('small', author, 'discussion-decision-author'), node('h4', title));
  if (context) {
    const details = node('details', '', 'discussion-decision-context discussion-disclosure');
    details.append(node('summary', '查看上下文'), node('p', context, 'discussion-disclosure-body discussion-prose'));
    card.append(details);
  }
  return card;
}

function discussionDecisionForm(id, action, { body = {}, owners, round, required = true } = {}) {
  const form = node('form', '', 'discussion-decision-form');
  const label = node('label', owners ? '返工意见' : '你的答复');
  const input = node('textarea');
  input.required = required;
  input.maxLength = 2000;
  input.rows = 2;
  input.placeholder = owners ? (required ? '写下你的决定和返工要求' : '补充返工要求（可选）') : '写明你的决定，等待中的角色会收到答复';
  label.append(input);
  const submit = node('button', owners ? '派回返工并复验' : '提交答复并继续', 'primary');
  submit.type = 'submit';
  const feedback = node('small', '', 'feedback');
  feedback.setAttribute('role', 'status');
  if (owners) form.append(owners.picker);
  form.append(label, submit, feedback);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled) return;
    const text = input.value.trim();
    if (required && !text) {
      setFeedback(feedback, '请填写你的决定。', true);
      input.focus();
      return;
    }
    const payload = owners ? { round, owners:owners.values().map(Number), feedback:text } : { ...body, text };
    collaborationAction(id, action, payload, submit, feedback, owners ? '返工已提交，等待派工。' : '答复已提交，等待角色继续。');
  });
  return form;
}

async function collaborationAction(id, action, body, control, feedback = $('discussion-view-feedback'), success = '') {
  control.disabled = true;
  setFeedback(feedback, '');
  try {
    await api(`/api/collaboration/${encodeURIComponent(id)}/${action}`, body);
    if (success) setFeedback($('discussion-view-feedback'), success);
    await collaborationRequest;
    await refreshCollaboration();
    return true;
  } catch (error) {
    setFeedback(feedback, error.message, true);
    return false;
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
    const upcoming = schedules.filter(entry => {
      const once = entry.local ? entry.trigger.cadence === 'once' : entry.trigger.type === 'at';
      const triggered = once && entry.status !== 'paused' && Number.isFinite(entry.lastRunAt) && !Number.isFinite(entry.nextDueAt);
      return entry.status !== 'done' && !triggered;
    });
    setFeedback(feedback, upcoming.length ? '' : '暂无待触发的定时任务。');
    syncNodes(list, upcoming, entry => JSON.stringify([entry, snapshot?.agents.some(agent => agent.id === entry.sessionId)]), renderSchedule);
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
  const scheduledAt = entry.local ? trigger.startAt : Date.parse(trigger.at);
  const plannedTime = Number.isFinite(scheduledAt) ? `北京时间 ${scheduleDate.format(scheduledAt)}` : '';
  const cadence = entry.local
    ? { once:'一次', daily:'每天', weekly:'每周' }[trigger.cadence]
    : { at:'一次', every:`每隔 · ${trigger.every}`, cron:`Cron · ${trigger.cron}` }[trigger.type];
  const recurring = entry.local ? trigger.cadence !== 'once' : trigger.type === 'cron';
  const zone = recurring && entry.tz ? `调度时区：${entry.tz === 'Asia/Shanghai' ? '北京时间' : entry.tz}` : '';
  const plan = entry.local && recurring && plannedTime ? `首次：${plannedTime}` : plannedTime;
  card.append(node('strong', entry.name || entry.id), node('small', [entry.running ? '运行中' : labels[entry.status] ?? entry.status, cadence, plan, zone].filter(Boolean).join(' · ')));
  if (entry.directory) card.append(node('small', entry.directory));
  if (Number.isFinite(entry.nextDueAt)) card.append(node('small', `下次运行：北京时间 ${scheduleDate.format(entry.nextDueAt)}`));
  if (Number.isFinite(entry.lastRunAt)) {
    const outcomes = { fired:'已触发', succeeded:'已完成', late:'延迟', skipped:'已跳过', failed:'失败', expired:'已过期' };
    card.append(node('small', `上次运行：北京时间 ${scheduleDate.format(entry.lastRunAt)}${entry.lastOutcome ? ` · ${outcomes[entry.lastOutcome] ?? entry.lastOutcome}` : ''}`));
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
  const rounds = entry.maxRounds == null ? `第 ${entry.round} 轮 · 不限轮数` : `第 ${entry.round} / ${entry.maxRounds} 轮`;
  card.append(node('strong', entry.goal), node('small', `${loopLabels[entry.status]} · ${rounds}`));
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
  if (discussionMode) switchSessionView(false, selected === id);
  if (selected === id) return;
  closeSideChat(false);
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
  for (const ancestor of ancestors) {
    const group = collaborationId(ancestor);
    if (group) expandedCollaboration.add(group);
  }
  localStorage.setItem('opencode-board-session', id);
  detailCache = null;
  chatHistory = { ids:[], messages:[], cursor:null, loading:false, error:false, paged:false };
  followLatest = true;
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
  renderCollaborationReview($('chat-collaboration-plan'), null);
  renderRoleShell(null);
  $('queued-messages').replaceChildren();
  renderQueueResume([]);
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
  const history = $('history');
  if (!discussionMode && (!followLatest || history.scrollHeight <= history.clientHeight)
      && history.scrollTop <= 24 && !chatHistory?.error) loadOlderHistory();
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

function historyPosition(history) {
  const top = history.getBoundingClientRect().top;
  const anchor = [...history.querySelectorAll('[data-message-id]')].find(item => item.getBoundingClientRect().bottom > top);
  return { id:anchor?.dataset.messageId, offset:anchor && anchor.getBoundingClientRect().top - top, top:history.scrollTop };
}

function restoreHistoryPosition(history, position) {
  if (position.follow) {
    history.scrollTop = history.scrollHeight;
    return;
  }
  const anchor = position.id && history.querySelector(`[data-message-id="${CSS.escape(position.id)}"]`);
  if (anchor) {
    history.scrollTop += anchor.getBoundingClientRect().top - history.getBoundingClientRect().top - position.offset;
  } else {
    history.scrollTop = position.top;
  }
}

function updateJumpToLatest() {
  const history = $('history');
  $('jump-to-latest').hidden = distanceFromLatest(history) <= Math.min(240, history.clientHeight / 2);
}

let followLatest = true;
function keepLatestVisible() {
  if (followLatest && !discussionMode) $('history').scrollTop = $('history').scrollHeight;
  updateJumpToLatest();
}

$('history').addEventListener('scroll', () => {
  if (!discussionMode && detailKey) followLatest = distanceFromLatest($('history')) < 40;
  loadHistoryAtTop();
  updateJumpToLatest();
}, { passive:true });
$('history').addEventListener('load', event => {
  if (event.target instanceof HTMLImageElement) keepLatestVisible();
}, true);
new ResizeObserver(keepLatestVisible).observe($('history'));
$('jump-to-latest').addEventListener('click', () => {
  const history = $('history');
  history.focus({ preventScroll:true });
  followLatest = true;
  keepLatestVisible();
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
  renderCollaborationReview($('chat-collaboration-plan'), data.collaborationReview);
  renderRoleShell(data.collaborationRolePermissions);
  if (!data.queued?.length && !data.warnings?.some(warning => warning.startsWith('消息队列不可用'))) {
    interruptedQueues.delete(selected);
  }
  renderQueue(data.queued ?? []);
  const pendingKey = JSON.stringify([data.permissions, data.forms]);
  if (pendingKey !== requestsKey && !requestsBusy) {
    requestsKey = pendingKey;
    $('requests').replaceChildren(...(data.permissions ?? []).map(permissionCard), ...(data.forms ?? []).map(formCard));
  }
  renderHistory(data.warnings);
  const history = $('history');
  if (history.scrollHeight <= history.clientHeight) loadHistoryAtTop();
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
  const position = discussionMode ? null : {
    ...historyPosition(history),
    follow:!prepending && followLatest,
  };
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
      const hasTools = message.parts.some(part => part.type === 'tool');
      if (hasTools || message.type === 'shell') item.classList.add('activity-message');
      const author = message.author ?? chatAuthors[message.type];
      const heading = node('div', '', 'message-heading');
      heading.append(node('small', `${author}${message.created ? ` · ${time.format(message.created)}` : ''}`));
      if (message.discussionLabel) heading.append(node('span', `协作讨论 · ${message.discussionLabel}`, 'discussion-badge'));
      item.append(heading);
      const memoryParts = [];
      let bubble = null;
      for (const part of message.parts) {
        if (part.type === 'text') {
          if (part.text) item.append(node('p', part.text));
          if (part.text) memoryParts.push(part.text);
        }
        if (part.type === 'markdown') {
          const content = chatMarkdown(part.html);
          memoryParts.push(part.text ?? content.textContent);
          if (hasTools && !bubble) {
            bubble = node('div', '', 'message assistant');
            item.append(bubble);
          }
          (bubble ?? item).append(content);
        }
        if (part.type === 'tool') {
          bubble = null;
          const activity = node('div', '', 'chat-tool');
          const status = toolStates[part.status] ?? part.status;
          const label = toolLabel(part.name);
          const heading = node('div', '', 'chat-tool-heading');
          heading.append(node('strong', label, 'chat-tool-label'));
          if (part.name && part.name !== label) heading.append(node('code', part.name, 'chat-tool-name'));
          if (status) {
            const badge = node('small', status, 'chat-tool-status');
            badge.dataset.status = part.status;
            heading.append(badge);
          }
          activity.append(heading);
          if (part.target) {
            const target = node(part.href ? 'a' : 'code', part.target, 'chat-tool-target');
            if (part.href) {
              target.href = part.href;
              target.target = '_blank';
              target.rel = 'noopener noreferrer';
              const external = node('span', '↗', 'chat-tool-external');
              external.setAttribute('aria-hidden', 'true');
              target.append(external);
            }
            activity.append(target);
            if (part.href) {
              const preview = target.cloneNode(false);
              preview.className = 'chat-tool-preview';
              preview.setAttribute('aria-label', `打开原图：${part.target}`);
              addWorkspaceImagePreview(target, preview, true);
              if (preview.hasChildNodes()) activity.append(preview);
            }
          }
          item.append(activity);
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
        if (part.type === 'images') item.append(node('small', `图片附件：${part.names.join('、')}`));
        if (part.type === 'memories') item.append(memoryReferences(part.entries));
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
  if (position) restoreHistoryPosition(history, position);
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
    await api(`/api/session/${encodeURIComponent(id)}/compact`, { id:`msg_${uuid().replaceAll('-', '')}` });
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
  renderQueueResume(queued);
  syncNodes($('queued-messages'), queued, message => JSON.stringify(message), message => {
    const row = node('div', '', 'queued-message');
    const content = node('div', '', 'queued-message-content');
    const preview = node('small', ['排队中', message.text, message.images?.length && `${message.images.length} 张图片`].filter(Boolean).join(' · '));
    preview.title = message.text;
    content.append(preview);
    if (message.memories?.length) content.append(memoryReferences(message.memories));
    const actions = node('div', '', 'queued-message-actions');
    const prioritize = button('优先发送', () => prioritizeMessage(id, message));
    prioritize.className = 'session-action prioritize-button';
    prioritize.title = '让 Agent 在下一次调用模型前读取这条消息';
    const recall = button('', () => recallMessage(id, message));
    recall.className = 'session-action recall-button';
    const icon = node('span', '↶', 'recall-icon');
    icon.setAttribute('aria-hidden', 'true');
    recall.append(icon, document.createTextNode('撤回'));
    actions.append(prioritize, recall);
    row.append(content, actions);
    return row;
  }, (message, row) => {
    const [prioritize, recall] = row.querySelector('.queued-message-actions').children;
    const prioritizing = prioritizingMessages.get(id);
    const resuming = resumingQueues.has(id);
    prioritize.disabled = Boolean(prioritizing) || resuming || interrupting.has(id) || recalling.has(message.id);
    prioritize.textContent = prioritizing === message.id ? '发送中…' : '优先发送';
    recall.disabled = prioritizing === message.id || resuming || recalling.has(message.id);
  });
}

async function prioritizeMessage(id, message) {
  if (selected !== id || prioritizingMessages.has(id) || interrupting.has(id) || resumingQueues.has(id) || recalling.has(message.id)) return;
  prioritizingMessages.set(id, message.id);
  renderQueue(detailCache?.queued ?? []);
  setFeedback($('send-status'), '');
  try {
    await api(`/api/session/${encodeURIComponent(id)}/inbox/${encodeURIComponent(message.id)}/prioritize`, {});
    interruptedQueues.delete(id);
    if (selected === id && detailCache) detailCache.queued = (detailCache.queued ?? []).filter(item => item.id !== message.id);
  } catch (error) {
    if (selected === id) setFeedback($('send-status'), error.message, true);
  } finally {
    prioritizingMessages.delete(id);
    if (selected === id) {
      renderQueue(detailCache?.queued ?? []);
      ++detailVersion;
      detailPending = false;
      refreshDetail();
    }
  }
}

function renderQueueResume(queued) {
  const control = $('resume-queue');
  const resuming = resumingQueues.has(selected);
  control.hidden = !interruptedQueues.has(selected) || !queued.length;
  control.disabled = resuming || interrupting.has(selected) || prioritizingMessages.has(selected) || queued.some(message => recalling.has(message.id));
  $('resume-queue-label').textContent = resuming ? '正在恢复…' : `恢复发送 · ${queued.length} 条`;
}

$('resume-queue').addEventListener('click', async () => {
  const id = selected;
  const queued = detailCache?.queued ?? [];
  const [head] = queued;
  if (!id || !head || !interruptedQueues.has(id) || $('resume-queue').disabled) return;
  resumingQueues.add(id);
  renderQueue(queued);
  setFeedback($('send-status'), '');
  try {
    await api(`/api/session/${encodeURIComponent(id)}/resume-queue/${encodeURIComponent(head.id)}`, {});
    interruptedQueues.delete(id);
  } catch (error) {
    if (selected === id) setFeedback($('send-status'), error.message, true);
  } finally {
    resumingQueues.delete(id);
    if (selected === id) {
      renderQueue(detailCache?.queued ?? []);
      ++detailVersion;
      detailPending = false;
      refreshDetail();
    }
  }
});

async function recallMessage(id, message) {
  if (recalling.has(message.id) || resumingQueues.has(id) || prioritizingMessages.get(id) === message.id) return;
  recalling.add(message.id);
  if (selected === id) $('send-status').textContent = '';
  renderQueue(detailCache?.queued ?? []);
  try {
    const restoredMessage = await api(`/api/session/${encodeURIComponent(id)}/inbox/${encodeURIComponent(message.id)}/recall`, {});
    // Keep any draft the user has typed while waiting for the cancellation.
    const previous = drafts.get(id);
    const text = previous?.text ? `${previous.text}\n\n${message.text}` : message.text;
    drafts.set(id, { text, sending:previous?.sending });
    if (message.skills?.length) {
      const restored = new Map((draftSkills.get(id) ?? []).map(skill => [skill.id, skill]));
      for (const id of message.skills) if (!restored.has(id)) restored.set(id, { id, name:id });
      draftSkills.set(id, [...restored.values()]);
    }
    if (restoredMessage?.images?.length) {
      const images = restoredMessage.images.map(image => ({ ...image, id:uuid() }));
      draftImages.set(id, [...(draftImages.get(id) ?? []), ...images]);
    }
    renderBoard();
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
  if (!id || interrupting.has(id) || resumingQueues.has(id) || prioritizingMessages.has(id)) return;
  interrupting.add(id);
  renderBoard();
  renderQueue(detailCache?.queued ?? []);
  setFeedback($('send-status'), '正在中断…');
  try {
    const result = await api(`/api/session/${encodeURIComponent(id)}/interrupt`, {});
    if (result.interrupted) interruptedQueues.add(id);
    if (selected === id) $('send-status').textContent = result.interrupted ? '已中断当前轮次。' : '当前没有可中断的运行。';
  } catch (error) {
    if (selected === id) setFeedback($('send-status'), error.message, true);
  } finally {
    interrupting.delete(id);
    renderBoard();
    if (selected === id) {
      renderQueue(detailCache?.queued ?? []);
      ++detailVersion;
      detailPending = false;
      refreshDetail();
    }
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
  if (!fields.length || fields.some(field => !supported.includes(field.type) || field.when?.length)) {
    card.append(node('p', '此表单含有樱团暂不支持的字段，请在 OpenCode 客户端处理。'));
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
      let custom;
      if (multiple && field.custom) {
        const label = node('label', `${field.title || field.key} · 自定义答案（可选，每行一项）`);
        custom = node('textarea');
        custom.rows = 2;
        custom.value = initial.filter(value => !options?.some(option => option.value === value)).join('\n');
        label.append(custom);
        card.append(label);
      }
      return { field, choice, custom };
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
    for (const { field, input, choice, custom } of controls) {
      const value = input?.value ?? choice.values()[0] ?? '';
      const multiple = field.type === 'multiselect';
      const customValues = custom ? custom.value.split('\n').map(value => value.trim()).filter(Boolean) : [];
      const values = multiple ? [...new Set([...choice.values(), ...customValues])] : [];
      if (choice && field.required && (multiple ? !values.length : value === '')) {
        feedback.textContent = `请${custom ? '选择或填写' : '选择'}「${field.title || field.key}」。`;
        (custom ?? choice.trigger).focus();
        return;
      }
      if (multiple) {
        if (values.length) answer.set(field.key, values);
      } else if (value !== '') {
        answer.set(field.key, field.type === 'boolean' ? value === 'true' : input?.type === 'number' ? Number(value) : value);
      }
    }
    settle(id, card, feedback, `form/${encodeURIComponent(form.id)}`, { answer:Object.fromEntries(answer) });
  });
  return card;
}

async function settle(id, card, feedback, path, body) {
  const controls = card.querySelectorAll('button, input, textarea');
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

function memoryReferences(entries) {
  const details = node('details', '', 'message-memories');
  const list = node('ul');
  list.append(...entries.map(entry => node('li', typeof entry === 'string' ? entry : entry.text)));
  const excerpt = (typeof entries[0] === 'string' ? entries[0] : entries[0]?.text)?.replace(/\s+/g, ' ').slice(0, 36);
  details.append(node('summary', `引用了 ${entries.length} 条记忆${excerpt ? ` · ${excerpt}${excerpt.length === 36 ? '…' : ''}` : ''}`), list);
  return details;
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
  memoryWorkspace = selectedAgent?.directory ?? (absoluteDirectory(workspace) ? workspace : null);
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
    const saved = await api('/api/memory', { id:entry?.id ?? `mem_${uuid().replaceAll('-', '')}`, text, workspace:directory, updatedAt:entry?.updatedAt });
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
  renderImagePreviews();
}

function renderImagePreviews() {
  $('image-toggle').hidden = shellMode;
  const id = selected;
  const images = shellMode ? [] : draftImages.get(id) ?? [];
  syncNodes($('image-previews'), images, image => image.id, image => {
    const preview = node('div', '', 'image-preview');
    const thumbnail = node('img');
    thumbnail.src = image.uri;
    thumbnail.alt = image.name;
    const name = node('small', image.name);
    name.title = image.name;
    const remove = button('×', () => {
      draftImages.set(id, (draftImages.get(id) ?? []).filter(item => item.id !== image.id));
      renderImagePreviews();
      renderBoard();
    });
    remove.setAttribute('aria-label', `移除图片：${image.name}`);
    preview.append(thumbnail, name, remove);
    return preview;
  });
}

async function addImages(files) {
  const id = selected;
  if (!id || shellMode || $('compose').hidden || !files.length) return;
  try {
    if (files.length > 4 || files.some(file => !imageTypes.has(file.type))) throw Error('请选择 PNG、JPEG、WebP 或 GIF 图片（每条最多 4 张）。');
    if (files.reduce((sum, file) => sum + file.size, 0) > 7 * 1024 * 1024) throw Error('每条消息的图片总大小不能超过 7 MiB。');
    const added = await Promise.all(files.map(file => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ id:uuid(), name:file.name || '截图', uri:reader.result });
      reader.onerror = () => reject(Error('读取图片失败，请重试。'));
      reader.readAsDataURL(file);
    })));
    const images = [...(draftImages.get(id) ?? []), ...added];
    if (images.length > 4 || images.reduce((sum, image) => sum + image.uri.length, 0) > Math.ceil(7 * 1024 * 1024 / 3) * 4 + 160) {
      throw Error('每条消息最多附 4 张图片，总计不能超过 7 MiB。');
    }
    draftImages.set(id, images);
    renderBoard();
    if (selected === id) { renderImagePreviews(); setFeedback($('send-status'), ''); }
  } catch (error) {
    if (selected === id) setFeedback($('send-status'), error.message, true);
  }
}

$('image-toggle').addEventListener('click', () => $('image-picker').click());
$('image-picker').addEventListener('change', event => {
  addImages([...event.target.files]);
  event.target.value = '';
});
$('draft').addEventListener('paste', event => {
  const images = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'));
  if (shellMode || !images.length) return;
  if (!event.clipboardData.getData('text/plain')) event.preventDefault();
  addImages(images);
});
$('compose').addEventListener('dragover', event => {
  if (shellMode || !event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  $('compose').classList.add('image-drop');
});
$('compose').addEventListener('dragleave', event => {
  if (!$('compose').contains(event.relatedTarget)) $('compose').classList.remove('image-drop');
});
$('compose').addEventListener('drop', event => {
  $('compose').classList.remove('image-drop');
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  addImages([...event.dataTransfer.files]);
});

$('shell-toggle').addEventListener('click', () => {
  setShellMode(!shellMode);
  $('draft').focus();
});

$('draft').addEventListener('input', event => {
  const hadDraft = hasSessionDraft(selected);
  const buffer = shellMode ? shellDrafts : drafts;
  const previous = buffer.get(selected);
  const text = $('draft').value;
  if (text !== previous?.text) buffer.set(selected, { text, sending:previous?.sending });
  if (hadDraft !== hasSessionDraft(selected)) renderBoard();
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

function chatMarkdown(html) {
  const content = node('div', '', 'markdown');
  // The Rust renderer escapes raw HTML and sanitizes the resulting markup.
  content.innerHTML = html;
  const tablePreviews = new Map();
  for (const link of content.querySelectorAll('a[href]')) {
    link.target = '_blank';
    const href = link.getAttribute('href');
    if (!/^\/api\/session\/[\w-]+\/file\?path=/.test(href)) continue;
    const path = new URL(link.href).searchParams.get('path');
    if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(path ?? '')) continue;
    const table = link.closest('table');
    let previewLink = link;
    if (table) {
      if (!tablePreviews.has(table)) {
        const gallery = node('div', '', 'workspace-image-gallery');
        table.after(gallery);
        tablePreviews.set(table, gallery);
      }
      previewLink = link.cloneNode(true);
      tablePreviews.get(table).append(previewLink);
    }
    addWorkspaceImagePreview(link, previewLink, Boolean(table));
  }
  addCodeCopyButtons(content);
  return content;
}

function addWorkspaceImagePreview(link, previewLink, removeLinkOnError = false) {
  const path = new URL(link.href).searchParams.get('path');
  if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(path ?? '')) return;
  const preview = node('img', '', 'workspace-image-preview');
  preview.alt = '';
  preview.loading = 'lazy';
  preview.decoding = 'async';
  preview.addEventListener('error', () => (removeLinkOnError ? previewLink : preview).remove(), { once:true });
  preview.src = link.href;
  previewLink.append(preview);
}

const sideChats = new Map();
const sideChat = $('side-chat');
const sideDraft = $('side-chat-draft');
let sideReturnFocus;

function closeSideChat(restoreFocus = true) {
  if (sideChat.hidden) return;
  sideChat.hidden = true;
  $('side-chat-toggle').setAttribute('aria-expanded', 'false');
  if (restoreFocus) (sideReturnFocus?.isConnected ? sideReturnFocus : $('draft')).focus();
  sideReturnFocus = null;
}

function toggleSideChat() {
  if (!sideChat.hidden) { closeSideChat(); return; }
  if (!selected || $('compose').hidden) return;
  if (!sideChats.has(selected)) sideChats.set(selected, { turns:[], draft:'' });
  closeSkillPicker();
  sideReturnFocus = document.activeElement;
  sideChat.hidden = false;
  $('side-chat-toggle').setAttribute('aria-expanded', 'true');
  const thread = sideChats.get(selected);
  sideDraft.value = thread.draft;
  renderSideChat(thread);
  clampSideChat();
  sideDraft.focus();
}

function renderSideChat(thread) {
  const history = $('side-chat-history');
  const message = (author, content, type) => {
    const article = node('article', '', `message ${type}`);
    article.append(node('small', author), content);
    return article;
  };
  const ask = question => message('主人', node('p', question), 'user');
  const rows = thread.turns.flatMap(turn => [ask(turn.question), message('樱团', chatMarkdown(turn.html), 'assistant')]);
  if (thread.pending) rows.push(ask(thread.pending));
  if (!rows.length) rows.push(node('small', '基于当前主会话回答。问答只留在这个小窗，刷新页面后清空。', 'muted'));
  history.replaceChildren(...rows);
  history.scrollTop = history.scrollHeight;
  $('side-chat-send').disabled = Boolean(thread.pending);
  $('side-chat-clear').disabled = Boolean(thread.pending) || !(thread.turns.length || thread.draft || thread.error);
  setFeedback($('side-chat-status'), thread.pending ? '樱团正在想…' : thread.error ?? '', Boolean(thread.error));
}

$('side-chat-toggle').addEventListener('click', toggleSideChat);
$('side-chat-close').addEventListener('click', () => closeSideChat());
$('side-chat-clear').addEventListener('click', () => {
  const thread = { turns:[], draft:'' };
  sideChats.set(selected, thread);
  sideDraft.value = '';
  renderSideChat(thread);
  sideDraft.focus();
});
sideDraft.addEventListener('input', () => {
  const thread = sideChats.get(selected);
  thread.draft = sideDraft.value;
  $('side-chat-clear').disabled = Boolean(thread.pending) || !(thread.turns.length || thread.draft || thread.error);
});

$('side-chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = selected;
  const thread = sideChats.get(id);
  const question = sideDraft.value.trim();
  if (!thread || !question || thread.pending) return;
  thread.pending = question;
  thread.error = '';
  thread.draft = sideDraft.value = '';
  renderSideChat(thread);
  try {
    const history = thread.turns.slice(-4).map(({ question, text }) => ({ question, answer:[...text].slice(0, 2000).join('') }));
    const answer = await api(`/api/session/${encodeURIComponent(id)}/side-question`, { question, history }, 125000);
    thread.turns.push({ question, ...answer });
  } catch (error) {
    thread.error = error.message;
    if (!thread.draft) thread.draft = question;
  } finally {
    thread.pending = '';
    if (selected === id && !sideChat.hidden) {
      if (sideDraft.value !== thread.draft) sideDraft.value = thread.draft;
      renderSideChat(thread);
    }
  }
});

function clampSideChat(left = sideChat.offsetLeft, top = sideChat.offsetTop) {
  if (sideChat.hidden) return;
  sideChat.style.left = `${Math.max(8, Math.min(left, window.innerWidth - sideChat.offsetWidth - 8))}px`;
  sideChat.style.top = `${Math.max(8, Math.min(top, window.innerHeight - sideChat.offsetHeight - 8))}px`;
  sideChat.style.right = sideChat.style.bottom = 'auto';
}
window.addEventListener('resize', () => clampSideChat());
const sideHandle = $('side-chat-title');
let sideDrag;
sideHandle.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  sideDrag = { x:event.clientX - sideChat.offsetLeft, y:event.clientY - sideChat.offsetTop };
  sideHandle.setPointerCapture(event.pointerId);
  sideChat.classList.add('dragging');
  event.preventDefault();
});
sideHandle.addEventListener('pointermove', event => {
  if (sideDrag && sideHandle.hasPointerCapture(event.pointerId)) clampSideChat(event.clientX - sideDrag.x, event.clientY - sideDrag.y);
});
sideHandle.addEventListener('lostpointercapture', () => {
  sideDrag = null;
  sideChat.classList.remove('dragging');
});

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let lastPetal;
document.documentElement.addEventListener('pointerleave', () => { lastPetal = null; });
document.addEventListener('pointermove', event => {
  if (event.pointerType !== 'mouse' || reducedMotion.matches) return;
  const { clientX:x, clientY:y, timeStamp:time } = event;
  if (lastPetal && (time - lastPetal.time < 24 || Math.hypot(x - lastPetal.x, y - lastPetal.y) < 6)) return;
  lastPetal = { x, y, time };

  const petal = node('span', '', 'cursor-petal');
  petal.setAttribute('aria-hidden', 'true');
  petal.style.left = `${x + 4}px`;
  petal.style.top = `${y + 4}px`;
  const drift = Math.random() * 36 - 18;
  const fall = 24 + Math.random() * 22;
  const spin = drift * 7;
  const dialog = event.target.closest('dialog[open]');
  (dialog ?? document.body).append(petal);
  const duration = 620;
  const cleanup = setTimeout(() => petal.remove(), duration + 100);
  petal.animate([
    { opacity:.85, transform:`rotate(${spin / 3}deg)` },
    { opacity:.65, transform:`translate(${drift / 3}px, ${fall * .4}px) rotate(${spin / 2}deg)`, offset:.45 },
    { opacity:0, transform:`translate(${drift}px, ${fall}px) rotate(${spin}deg) scale(.65)` },
  ], { duration, easing:'ease-out' }).onfinish = () => {
    clearTimeout(cleanup);
    petal.remove();
  };
}, { passive:true });

function composerEnter(event, submit) {
  if (event.isComposing || event.keyCode === 229) return;
  const newlineShortcut = event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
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
    if (!event.repeat) submit(event.currentTarget.value.trim());
  }
}
sideDraft.addEventListener('keydown', event => composerEnter(event, text => {
  if (text) $('side-chat-form').requestSubmit();
}));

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
  composerEnter(event, text => {
    if (text || !shellMode && draftImages.get(selected)?.length) $('compose').requestSubmit();
  });
});

document.addEventListener('keydown', event => {
  if (discussionMode) return;
  if ((event.key === ';' || event.code === 'Semicolon') && event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey
      && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229
      && !$('compose').hidden && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    if (!event.repeat) toggleSideChat();
    return;
  }
  if (event.key.toLowerCase() === 'k' && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
      && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229
      && !$('compose').hidden && !shellMode && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    if (!event.repeat) $('skill-toggle').click();
    return;
  }
  if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || document.querySelector('dialog[open]')) return;
  if (!sideChat.hidden) {
    event.preventDefault();
    closeSideChat();
    return;
  }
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
  const images = shell ? [] : draftImages.get(id) ?? [];
  if (!id || (!text.trim() && !images.length) || previous?.sending) return;
  if (images.length > 4 || images.reduce((sum, image) => sum + image.uri.length, 0) > Math.ceil(7 * 1024 * 1024 / 3) * 4 + 160) {
    setFeedback($('send-status'), '每条消息最多附 4 张图片，总计不能超过 7 MiB。请先移除多余图片。', true);
    return;
  }
  const memories = shell ? [] : selectedMemories;
  const attachments = shell ? [] : draftSkills.get(id) ?? [];
  const skills = attachments.map(skill => skill.id);
  const attachmentKey = JSON.stringify([memories, skills, images.map(image => image.id)]);
  const messageId = previous?.text === text && previous.attachmentKey === attachmentKey && previous.id ? previous.id : `msg_${uuid().replaceAll('-', '')}`;
  const state = { id:messageId, text, sending:true, attachmentKey };
  buffer.set(id, state);
  const send = $('send-message');
  send.disabled = true;
  closeSkillPicker();
  setFeedback($('send-status'), shell ? '正在提交命令…' : '正在发送…');
  try {
    await api(`/api/session/${encodeURIComponent(id)}/${shell ? 'shell' : 'message'}`, shell ? { id:messageId, command:text } : { id:messageId, text, memories, skills, images:images.map(({ name, uri }) => ({ name, uri })) });
    if (selected === id) playSound('sent');
    if (!shell) interruptedQueues.delete(id);
    if (buffer.get(id) === state) buffer.delete(id);
    if (!shell && draftSkills.get(id) === attachments) draftSkills.delete(id);
    if (!shell && images.length) draftImages.set(id, (draftImages.get(id) ?? []).filter(image => !images.includes(image)));
    renderBoard();
    if (selected === id) {
      renderQueueResume(detailCache?.queued ?? []);
      renderSkillChips();
      renderImagePreviews();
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
    if (selected === id && shellMode === shell) {
      playSound('failed');
      setFeedback($('send-status'), shell ? `${error.message}\n请先查看会话记录，确认命令是否已执行。` : error.message, true);
    }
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
    for (const [id, change] of recentTitles) {
      const agent = snapshot?.agents.find(agent => agent.id === id);
      if (agent?.title === change.title || Date.now() >= change.expires) recentTitles.delete(id);
      else if (agent) agent.title = change.title;
    }
    collaborationSummaries = new Map((state.collaboration ?? []).map(task => [task.id, task]));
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
      const remembered = !selected && snapshot.agents.find(agent => agent.id === rememberedSession);
      if (remembered && (isRecentSession(remembered) || pinnedSessions.has(remembered.id) || pinnedSessions.has(collaborationId(remembered.id)))) selectSession(remembered.id);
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
const inboxPinsKey = 'opencode-board-inbox-pins';
let inboxUpdates = [];
let inboxWarning = '';
let inboxStale = false;
let inboxRead = loadInboxRead();
let inboxPins = loadInboxPins();

function loadInboxRead() {
  try {
    return new Set(JSON.parse(localStorage.getItem(inboxReadKey) ?? '[]'));
  } catch {
    return new Set();
  }
}

function loadInboxPins() {
  try {
    const items = JSON.parse(localStorage.getItem(inboxPinsKey) ?? '[]');
    return new Map(items.filter(item => typeof item?.id === 'string' && Number.isFinite(item.created))
      .map(item => [item.id, item]));
  } catch {
    return new Map();
  }
}

function readInboxUpdates(ids) {
  const stored = loadInboxRead();
  for (const id of ids) inboxRead.add(id);
  const known = new Set([...inboxUpdates.map(item => item.id), ...inboxPins.keys()]);
  inboxRead = new Set([...known].filter(id => inboxRead.has(id) || stored.has(id)));
  try {
    localStorage.setItem(inboxReadKey, JSON.stringify([...inboxRead]));
  } catch {
    // Keep read state for this tab when local storage is unavailable.
  }
  renderInbox();
}

function markVisibleInboxUpdatesRead() {
  if (!selected || !detailCache || document.hidden || !document.hasFocus() || document.querySelector('dialog[open]')) return;
  const updates = new Map(inboxUpdates.map(item => [item.id, item]));
  for (const [id, item] of inboxPins) if (!updates.has(id)) updates.set(id, item);
  const unread = [...updates.values()].filter(item => item.sessionId === selected && !inboxRead.has(item.id));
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
  for (const item of updates.values()) {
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
  const pinned = [...inboxPins.values()].reverse();
  const updates = inboxUpdates.filter(item => !inboxPins.has(item.id) && !inboxRead.has(item.id));
  const unread = updates.length + pinned.filter(item => !inboxRead.has(item.id)).length;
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
  const inboxRow = item => {
    const agent = agents.get(item.sessionId);
    return { ...item, title:agent?.title ?? item.title ?? item.sessionId, canOpen:agent?.canReply,
      label:outcomes[item.outcome], kind:item.outcome, unread:!inboxRead.has(item.id), pinned:inboxPins.has(item.id) };
  };
  renderInboxList('inbox-pending', pending, snapshot ? '暂时没有待处理的授权或提问。' : '正在读取待处理事项…');
  $('inbox-pinned-section').hidden = !pinned.length;
  renderInboxList('inbox-pinned', pinned.map(inboxRow), '');
  renderInboxList('inbox-updates', updates.reverse().sort((a, b) => b.created - a.created).map(inboxRow), '没有未读更新。');
}

function renderInboxList(id, rows, emptyText) {
  syncNodes($(id), rows.length || !emptyText ? rows : [{ emptyText }], row => JSON.stringify(row), row => {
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
    if (row.created == null) return item;
    const entry = node('div', '', 'inbox-update-row');
    const pin = sessionPinButton(() => toggleInboxPin(row));
    pin.setAttribute('aria-pressed', row.pinned);
    pin.setAttribute('aria-label', `置顶收件箱消息：${row.title}`);
    pin.title = row.pinned ? '取消置顶' : '置顶消息';
    pin.dataset.inboxId = row.id;
    entry.append(item, pin);
    return entry;
  });
}

function toggleInboxPin(row) {
  if (!inboxPins.delete(row.id)) {
    const { id, title, sessionId, outcome, created, error } = row;
    inboxPins.set(id, { id, title, sessionId, outcome, created, error });
  }
  try {
    localStorage.setItem(inboxPinsKey, JSON.stringify([...inboxPins.values()]));
  } catch {
    // Keep the pin for this tab when browser storage is unavailable.
  }
  renderInbox();
  const moved = [...$('inbox-dialog').querySelectorAll('[data-inbox-id]')].find(pin => pin.dataset.inboxId === row.id);
  (moved ?? $('inbox-dialog').querySelector('button')).focus();
}

$('open-inbox').addEventListener('click', () => {
  $('inbox-dialog').showModal();
  renderInbox();
});
$('inbox-read-all').addEventListener('click', () => readInboxUpdates([...inboxUpdates.map(item => item.id), ...inboxPins.keys()]));
window.addEventListener('storage', event => {
  if (event.key !== null && event.key !== inboxReadKey && event.key !== inboxPinsKey) return;
  inboxRead = loadInboxRead();
  inboxPins = loadInboxPins();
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
  playSound('reply');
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
