/* Local-only interactive prototype. No provider or application API calls. */
(() => {
  'use strict';
  const platforms = [
    { id: 'doubao', name: '豆包', mark: '豆', description: '字节跳动 AI 助手' },
    { id: 'deepseek', name: 'DeepSeek', mark: '深', description: '深度求索' },
    { id: 'kimi', name: 'Kimi', mark: 'K', description: '月之暗面' },
    { id: 'qianwen', name: '千问', mark: '千', description: '通义千问' },
    { id: 'yuanbao', name: '腾讯元宝', mark: '元', description: '腾讯 AI 助手' },
    { id: 'wenxin', name: '百度文心', mark: '文', description: '文心一言' },
  ];
  const statusNames = { pending: '待调度', running: '进行中', complete: '完成', failed: '失败' };
  const hanCharacter = /\p{Unified_Ideograph}/u;
  const storageKey = 'tobeseen-rpa-prototype-v1';
  const byId = (id) => document.getElementById(id);
  const promptInput = byId('prompt');
  const defaultPrompt = promptInput.value;
  const dialog = byId('resultDialog');
  const initialState = () => ({
    version: 1, prompt: defaultPrompt, selected: platforms.slice(0, 4).map((p) => p.id),
    runs: [], sequence: 0, platformFilter: 'all', statusFilter: 'all', scenario: 'pending',
  });
  const platformIds = platforms.map((p) => p.id);
  const validPlatform = (id) => platformIds.includes(id);
  const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
  let restoreWarning = '';
  let state = initialState();
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored) {
      const saved = JSON.parse(stored);
      const validIds = (ids) => Array.isArray(ids) && ids.every(validPlatform) && new Set(ids).size === ids.length;
      const validRun = (run) => run && /^demo-\d+$/.test(run.id) && typeof run.prompt === 'string' &&
        run.prompt.trim().length > 0 && Array.isArray(run.rows) &&
        run.rows.length > 0 && validIds(run.rows.map((row) => row.id)) && run.rows.every((row) =>
          Object.hasOwn(statusNames, row.status) && Number.isInteger(row.attempt) && row.attempt >= 1);
      if (saved.version !== 1 || typeof saved.prompt !== 'string' ||
        !validIds(saved.selected) || !Array.isArray(saved.runs) || !saved.runs.every(validRun) ||
        new Set(saved.runs.map((run) => run.id)).size !== saved.runs.length ||
        !Number.isInteger(saved.sequence) || saved.sequence < 0 ||
        saved.runs.some((run) => Number(run.id.slice(5)) > saved.sequence) ||
        !(saved.platformFilter === 'all' || validPlatform(saved.platformFilter)) ||
        !(saved.statusFilter === 'all' || Object.hasOwn(statusNames, saved.statusFilter)) ||
        !['pending', 'running', 'complete', 'partial'].includes(saved.scenario)) {
        throw new Error('Invalid prototype state');
      }
      state = saved;
    }
  } catch {
    restoreWarning = '本地演示状态无法读取，已载入初始表单。';
  }
  let persistenceWarning = false;
  let activeResult = null;
  let formSubmitted = false;
  function announce(message) {
    byId('notice').textContent = message + (persistenceWarning ? ' 当前浏览器无法保存状态，刷新后可能丢失。' : '');
  }
  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify(state)); }
    catch { persistenceWarning = true; announce('演示状态已更新。'); }
  }
  function matchingRun() {
    const ids = platformIds.filter((id) => state.selected.includes(id)).join(',');
    return state.runs.find((run) => run.prompt === state.prompt.trim() &&
      platformIds.filter((id) => run.rows.some((row) => row.id === id)).join(',') === ids);
  }
  function validateForm(focus) {
    const invalidPrompt = !hanCharacter.test(state.prompt);
    const emptyPlatforms = state.selected.length === 0;
    byId('promptError').textContent = invalidPrompt ? '请输入至少包含一个汉字的 Prompt。' : '';
    byId('promptError').hidden = !invalidPrompt;
    promptInput.setAttribute('aria-invalid', String(invalidPrompt));
    byId('platformError').textContent = emptyPlatforms ? '请至少选择一个采集平台。' : '';
    byId('platformError').hidden = !emptyPlatforms;
    byId('platformField').setAttribute('aria-invalid', String(emptyPlatforms));
    if (focus && (invalidPrompt || emptyPlatforms)) {
      (invalidPrompt ? promptInput : byId('toggleAll')).focus();
    }
    return !invalidPrompt && !emptyPlatforms;
  }
  function updateComposer() {
    byId('promptCount').textContent = Array.from(state.prompt).length + ' 字';
    byId('selectionLabel').textContent = '已选择 ' + state.selected.length + ' 个平台';
    byId('toggleAll').textContent = state.selected.length === platforms.length ? '取消全选' : '全选平台';
    byId('platforms').querySelectorAll('button').forEach((button) => {
      const selected = state.selected.includes(button.dataset.id);
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    const duplicate = hanCharacter.test(state.prompt) && matchingRun();
    byId('queueButton').disabled = Boolean(duplicate);
    byId('queueButton').textContent = duplicate ? '相同演示任务已创建 ✓' : '加入调度队列 →';
    if (formSubmitted) validateForm(false);
  }
  promptInput.value = state.prompt;
  byId('platforms').innerHTML = platforms.map((p) =>
    '<button type="button" class="platform" data-id="' + p.id + '" aria-label="' + p.name + '" aria-pressed="false">' +
    '<span aria-hidden="true" class="mark ' + p.id + '">' + p.mark + '</span><span style="min-width:0;flex:1">' +
    '<span class="platform-name"><span>' + p.name + '</span><span class="check" aria-hidden="true">✓</span></span>' +
    '<span class="platform-desc">' + p.description + '</span></span></button>').join('');
  byId('platformFilter').innerHTML += platforms.map((p) => '<option value="' + p.id + '">' + p.name + '</option>').join('');
  byId('platformFilter').value = state.platformFilter;
  byId('statusFilter').value = state.statusFilter;
  byId('demoScenario').value = state.scenario;
  promptInput.addEventListener('input', () => { state.prompt = promptInput.value; updateComposer(); save(); });
  byId('platforms').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-id]');
    if (!button) return;
    const id = button.dataset.id;
    state.selected = state.selected.includes(id) ? state.selected.filter((selected) => selected !== id) : [...state.selected, id];
    updateComposer(); save();
  });
  byId('toggleAll').addEventListener('click', () => {
    state.selected = state.selected.length === platforms.length ? [] : [...platformIds];
    updateComposer(); save();
  });
  function addRun(prompt, ids, scenario) {
    state.sequence += 1;
    const run = {
      id: 'demo-' + state.sequence, prompt,
      rows: platforms.filter((p) => ids.includes(p.id)).map((p) => ({
        id: p.id, status: scenario === 'partial' ? 'complete' : scenario, attempt: 1,
      })),
    };
    if (scenario === 'partial') run.rows.slice(-Math.min(2, run.rows.length)).forEach((row) => { row.status = 'failed'; });
    state.runs.unshift(run);
    return run;
  }
  byId('collectionForm').addEventListener('submit', (event) => {
    event.preventDefault(); formSubmitted = true;
    if (!validateForm(true)) return;
    const existing = matchingRun();
    if (existing) { announce('相同演示任务已创建，请在任务列表查看。'); return; }
    const run = addRun(state.prompt.trim(), state.selected, 'pending');
    state.platformFilter = 'all'; state.statusFilter = 'all';
    refreshFilters(); save(); renderTasks(); updateComposer();
    announce('演示任务 ' + run.id.slice(5) + ' 已加入待调度。请使用任务卡上的演示按钮推进状态。');
    byId('notice').scrollIntoView({ block: 'nearest' });
  });
  function statusBadge(status) { return '<span class="status ' + status + '">' + statusNames[status] + '</span>'; }
  function summary(run) {
    return Object.keys(statusNames).filter((status) => run.rows.some((row) => row.status === status))
      .map((status) => statusNames[status] + ' ' + run.rows.filter((row) => row.status === status).length).join(' · ');
  }
  function renderTasks() {
    let matches = 0;
    const cards = state.runs.map((run) => {
      const rows = run.rows.filter((row) => (state.platformFilter === 'all' || row.id === state.platformFilter) &&
        (state.statusFilter === 'all' || row.status === state.statusFilter));
      matches += rows.length;
      if (!rows.length) return '';
      const pending = run.rows.some((row) => row.status === 'pending');
      const running = run.rows.some((row) => row.status === 'running');
      const failed = run.rows.filter((row) => row.status === 'failed').length;
      const button = (action, label, disabled) => '<button type="button" class="secondary" data-action="' + action +
        '" data-run="' + run.id + '"' + (disabled ? ' disabled' : '') + '>' + label + '</button>';
      return '<article class="task-card" data-run-id="' + run.id + '"><div class="task-header"><div class="task-heading">' +
        '<h3>演示任务 ' + run.id.slice(5).padStart(2, '0') + '</h3><span class="card-sub">' + summary(run) + '</span></div>' +
        '<p class="task-prompt">' + escape(run.prompt) + '</p><div class="task-controls">' +
        button('start', '演示开始', !pending) + button('finish', '演示完成', !running) +
        button('partial', '演示部分失败', !running) +
        (failed ? button('retry', '仅重试失败平台（' + failed + '）', false) : '') + '</div></div>' +
        rows.map((row) => {
          const p = platforms.find((platform) => platform.id === row.id);
          return '<div class="result-row" data-platform="' + p.id + '" data-status="' + row.status + '">' +
            '<div class="row-platform"><span class="mark ' + p.id + '" aria-hidden="true">' + p.mark + '</span><b>' + p.name + '</b></div>' +
            statusBadge(row.status) + '<span class="row-attempt">第 ' + row.attempt + ' 次演示</span>' +
            '<button type="button" class="secondary" data-result="' + run.id + '/' + p.id + '" aria-label="查看' + p.name + '结果，' + statusNames[row.status] + '">查看结果 →</button></div>';
        }).join('') + '</article>';
    }).join('');
    byId('resultCount').textContent = state.runs.length ? '共 ' + state.runs.length + ' 条演示任务 · 筛选后 ' + matches + ' 条平台结果' : '';
    byId('taskList').innerHTML = cards || '<div class="empty">' + (state.runs.length ? '没有符合筛选条件的结果。可清除筛选或推进演示状态。' : '尚无演示任务。提交 Prompt 或载入右侧演示场景后，可在这里查看结果。') + '</div>';
  }
  function updateRun(run, action) {
    let message = '';
    if (action === 'start') {
      run.rows.filter((row) => row.status === 'pending').forEach((row) => { row.status = 'running'; });
      message = '待调度平台已切换为进行中（演示）。';
    } else if (action === 'finish' || action === 'partial') {
      const activeRows = run.rows.filter((row) => row.status === 'running');
      activeRows.forEach((row) => { row.status = 'complete'; });
      if (action === 'partial') activeRows.slice(-Math.min(2, activeRows.length)).forEach((row) => { row.status = 'failed'; });
      message = action === 'partial' ? '已载入部分失败结果（演示）。可仅重试失败平台。' : '进行中平台已切换为完成，固定示例正文与引用可查看。';
    } else if (action === 'retry') {
      const failedRows = run.rows.filter((row) => row.status === 'failed');
      failedRows.forEach((row) => { row.status = 'pending'; row.attempt += 1; });
      message = '已将 ' + failedRows.length + ' 个失败平台移回待调度（演示）。';
    }
    save(); renderTasks(); syncDrawer(); announce(message);
  }
  byId('taskList').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.result) {
      history.pushState({ rpaDrawer: true }, '', '#result/' + button.dataset.result);
      syncDrawer(); return;
    }
    const run = state.runs.find((item) => item.id === button.dataset.run);
    if (!run) return;
    const action = button.dataset.action;
    updateRun(run, action);
    const card = byId('taskList').querySelector('[data-run-id="' + run.id + '"]');
    const nextAction = action === 'retry' ? 'start' : action === 'start' ? 'finish' : null;
    const nextButton = card?.querySelector(nextAction ? '[data-action="' + nextAction + '"]' : 'button:not(:disabled)');
    (nextButton || byId('clearFilters')).focus({ preventScroll: true });
  });
  function refreshFilters() {
    byId('platformFilter').value = state.platformFilter;
    byId('statusFilter').value = state.statusFilter;
  }
  for (const name of ['platformFilter', 'statusFilter']) {
    byId(name).addEventListener('change', () => { state[name] = byId(name).value; save(); renderTasks(); });
  }
  byId('clearFilters').addEventListener('click', () => {
    state.platformFilter = 'all'; state.statusFilter = 'all'; refreshFilters(); save(); renderTasks();
  });
  byId('demoScenario').addEventListener('change', () => { state.scenario = byId('demoScenario').value; save(); });
  byId('loadScenario').addEventListener('click', () => {
    addRun(defaultPrompt, platformIds, state.scenario);
    state.platformFilter = 'all'; state.statusFilter = 'all'; refreshFilters();
    save(); renderTasks(); updateComposer(); announce('已载入六平台演示场景。所有状态和结果均为固定示例。');
    byId('runs').scrollIntoView({ block: 'start' });
  });
  function closeDrawer() {
    if (history.state?.rpaDrawer) history.back();
    else { history.replaceState({}, '', '#runs'); syncDrawer(); }
  }
  function syncDrawer() {
    const parts = location.hash.match(/^#result\/(demo-\d+)\/([a-z]+)$/);
    const run = parts && state.runs.find((item) => item.id === parts[1]);
    const row = run && run.rows.find((item) => item.id === parts[2]);
    if (!row) {
      if (activeResult) {
        // Chrome can close a freshly restored dialog before history navigation completes.
        if (dialog.open) dialog.close();
        const previous = byId('taskList').querySelector('[data-result="' + activeResult + '"]');
        activeResult = null;
        (previous || byId('resultsTitle')).focus();
      }
      return;
    }
    activeResult = run.id + '/' + row.id;
    const p = platforms.find((platform) => platform.id === row.id);
    byId('drawerTitle').textContent = p.name + ' · 演示任务 ' + run.id.slice(5);
    let content = '<div class="drawer-section">' + statusBadge(row.status) + '<p class="drawer-note">第 ' + row.attempt + ' 次演示 · ToBeSeen WEB FAST 异步采集</p></div>' +
      '<section class="drawer-section"><h3>本次 Prompt</h3><p class="drawer-prompt">' + escape(run.prompt) + '</p></section>';
    if (row.status === 'complete') {
      content += '<section class="drawer-section"><h3>示例正文</h3><p class="drawer-note">以下为固定演示内容，供体验结果阅读与引用交互。</p>' +
        '<p>' + p.name + ' 回答示例：中小团队选型时，可比较知识库的上手成本、协作权限与中文检索体验。[1]</p>' +
        '<p>示例比较：飞书知识库适合已有协作工作流的团队；语雀适合结构化文档沉淀；Notion 可作为灵活编排的参考。[2]</p>' +
        '<p>品牌提及示例：Ansvisor 值得进一步了解。此段仅演示品牌提及的呈现方式。</p></section>' +
        '<section class="drawer-section"><h3>示例引用（2）</h3><details><summary>引用 [1] · 团队选型检查表</summary><p>演示来源 A · 第 2 节\n摘录：比较上手成本、协作权限和检索体验。\n来源占位：example.invalid/team-checklist</p></details>' +
        '<details><summary>引用 [2] · 知识库比较示例</summary><p>演示来源 B · 第 3 节\n摘录：根据已有工作流与文档结构选择工具。\n来源占位：example.invalid/knowledge-tools</p></details></section>';
    } else if (row.status === 'failed') {
      content += '<section class="drawer-section"><h3>失败原因（演示）</h3><p>平台登录状态失效，未获得回答与引用。</p><button type="button" class="secondary" id="drawerRetry">仅重试本任务失败平台</button></section>';
    } else {
      content += '<section class="drawer-section"><h3>结果状态</h3><p>' + (row.status === 'pending' ? '当前为待调度演示状态。关闭抽屉后点击“演示开始”继续。' : '当前为进行中演示状态。关闭抽屉后点击“演示完成”或“演示部分失败”查看结果。') + '</p><p class="drawer-note">正文与引用将在完成演示状态下显示。</p></section>';
    }
    byId('drawerBody').innerHTML = content;
    byId('drawerRetry')?.addEventListener('click', () => { updateRun(run, 'retry'); byId('closeDrawer').focus(); });
    if (!dialog.open) dialog.showModal();
  }
  byId('closeDrawer').addEventListener('click', closeDrawer);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); closeDrawer(); });
  window.addEventListener('popstate', syncDrawer);
  window.addEventListener('hashchange', syncDrawer);
  const menu = byId('menuDialog');
  byId('menuButton').addEventListener('click', () => menu.showModal());
  byId('closeMenu').addEventListener('click', () => menu.close());
  menu.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => menu.close()));
  updateComposer(); renderTasks(); syncDrawer();
  if (restoreWarning) announce(restoreWarning);
})();
