(function () {
  'use strict';

  var MF = window.MF;
  var STORAGE_KEY = 'motion-fitness-app-v1';
  var state = null;
  var ui = {
    tab: 'today',
    selectedDate: MF.todayISO(),
    today: MF.todayISO(),
    chatDraft: '',
    renderedTab: null,
    sheet: null
  };
  var loading = false;
  var loadingPhase = '';
  var chatSeq = 0;
  var workout = null;
  var toastTimer = null;
  var pendingNative = {};
  var dayTimer = null;
  var autoRefreshTimer = null;
  var lastAutoRefreshAt = Date.now();

  /* ---------------------------------------------------------------- */
  /* Native bridge and network                                        */
  /* ---------------------------------------------------------------- */

  window.__nativeHttpResult = function (id, resultJson) {
    var entry = pendingNative[id];
    if (!entry) return;
    delete pendingNative[id];
    if (entry.timer) clearTimeout(entry.timer);
    var parsed;
    try {
      parsed = JSON.parse(resultJson);
    } catch (error) {
      entry.reject(new Error('网络返回格式异常'));
      return;
    }
    if (parsed && parsed.error) {
      entry.reject(new Error(parsed.error));
    } else {
      entry.resolve({ status: parsed.status || 0, body: parsed.body || '' });
    }
  };

  function hasNativeBridge() {
    return Boolean(
      window.NativeBridge &&
        typeof window.NativeBridge.httpRequest === 'function' &&
        typeof window.NativeBridge.loadApp === 'function'
    );
  }

  function nativeHttp(method, url, headers, body, timeoutMs) {
    var timeout = timeoutMs || 120000;
    if (!/^https:\/\//i.test(url)) {
      return Promise.reject(new Error('仅支持 HTTPS 地址'));
    }

    if (hasNativeBridge()) {
      return new Promise(function (resolve, reject) {
        var id = MF.uid('req');
        var timer = setTimeout(function () {
          delete pendingNative[id];
          try {
            if (window.NativeBridge.cancelRequest) window.NativeBridge.cancelRequest(id);
          } catch (error) {
            // ignore
          }
          reject(new Error('请求超时，请检查网络或稍后重试'));
        }, timeout);
        pendingNative[id] = { resolve: resolve, reject: reject, timer: timer };
        try {
          window.NativeBridge.httpRequest(
            id,
            method,
            url,
            JSON.stringify(headers || {}),
            body === null || body === undefined ? '' : JSON.stringify(body)
          );
        } catch (error) {
          clearTimeout(timer);
          delete pendingNative[id];
          reject(new Error(String(error && error.message ? error.message : error)));
        }
      });
    }

    if (typeof fetch !== 'function') {
      return Promise.reject(new Error('当前环境不支持网络请求'));
    }

    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var browserTimer = controller
      ? setTimeout(function () {
          controller.abort();
        }, timeout)
      : null;
    var options = {
      method: method,
      headers: headers || {}
    };
    if (body !== null && body !== undefined && method !== 'GET') {
      options.body = JSON.stringify(body);
    }
    if (controller) options.signal = controller.signal;

    return fetch(url, options)
      .then(function (response) {
        return response.text().then(function (text) {
          return { status: response.status, body: text };
        });
      })
      .then(
        function (result) {
          if (browserTimer) clearTimeout(browserTimer);
          return result;
        },
        function (error) {
          if (browserTimer) clearTimeout(browserTimer);
          throw new Error(
            '网络请求失败：请检查网络、接口地址，或确认该接口允许跨域（CORS）。' +
              (error && error.message ? ' ' + error.message : '')
          );
        }
      );
  }

  function normalizeBaseUrl(value) {
    var base = String(value || '').trim();
    if (!base) base = MF.DEFAULT_SETTINGS.baseUrl;
    if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
    return base.replace(/\/+$/, '');
  }

  function chatEndpoint(baseUrl) {
    var base = normalizeBaseUrl(baseUrl);
    if (/\/chat\/completions$/i.test(base)) return base;
    return base + '/chat/completions';
  }

  function modelsEndpoint(baseUrl) {
    var base = normalizeBaseUrl(baseUrl).replace(/\/chat\/completions$/i, '');
    return base + '/models';
  }

  function searchEndpoint(baseUrl) {
    var base = normalizeBaseUrl(baseUrl).replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
    if (/\/v1$/i.test(base)) return base + '/tools/search';
    return base + '/v1/tools/search';
  }

  function apiErrorMessage(status, body) {
    var detail = '';
    try {
      var parsed = JSON.parse(body);
      if (parsed && parsed.error) {
        detail = String(parsed.error.message || parsed.error || '');
      } else if (parsed && parsed.message) {
        detail = String(parsed.message);
      }
    } catch (error) {
      detail = String(body || '').slice(0, 200);
    }
    if (status === 401) return 'API Key 无效或已过期，请在设置里检查。';
    if (status === 402) return 'DeepSeek 账户余额不足。';
    if (status === 403) return '当前 API Key 没有访问权限。';
    if (status === 404) return '接口地址或模型不存在，请检查 Base URL 和模型名称。';
    if (status === 429) return '请求过于频繁，请稍后再试。';
    if (status >= 500) return 'DeepSeek 服务暂时不可用，请稍后重试。';
    return detail ? '请求失败：' + detail.slice(0, 220) : '请求失败（HTTP ' + status + '）';
  }

  function parseJsonBody(body) {
    try {
      return JSON.parse(body);
    } catch (error) {
      return null;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Persistence                                                      */
  /* ---------------------------------------------------------------- */

  function normalizeChat(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(function (message) {
        return message && typeof message === 'object';
      })
      .map(function (message) {
        return {
          id: MF.safeText(message.id, 80) || MF.uid('msg'),
          role: message.role === 'user' ? 'user' : 'assistant',
          content: MF.safeText(message.content, 6000),
          at: MF.num(message.at, Date.now()),
          error: Boolean(message.error),
          local: Boolean(message.local),
          retryText: MF.safeText(message.retryText, 4000),
          model: MF.safeText(message.model, 120),
          searchUsed: Boolean(message.searchUsed),
          searchError: MF.safeText(message.searchError, 300),
          sources: MF.formatSearchSources(message.sources),
          planUpdateDates: Array.isArray(message.planUpdateDates)
            ? message.planUpdateDates.filter(function (date) {
                return typeof date === 'string';
              }).slice(0, 7)
            : [],
          planUpdateText: MF.safeText(message.planUpdateText, 500)
        };
      })
      .filter(function (message) {
        return message.content;
      })
      .slice(-60);
  }

  function normalizeLogs(raw) {
    var logs = {};
    if (!raw || typeof raw !== 'object') return logs;
    Object.keys(raw).slice(0, 40).forEach(function (date) {
      var value = raw[date];
      if (!value || typeof value !== 'object' || !value.done || typeof value.done !== 'object') return;
      var done = {};
      Object.keys(value.done).slice(0, 40).forEach(function (id) {
        if (value.done[id] === true) done[id] = true;
      });
      logs[date] = { done: done, updatedAt: MF.num(value.updatedAt, Date.now()) };
    });
    return logs;
  }

  function createState() {
    var profile = MF.createDefaultProfile();
    var plan = MF.createInitialPlan(profile);
    return {
      version: 1,
      profile: profile,
      plan: plan,
      settings: Object.assign({}, MF.DEFAULT_SETTINGS),
      chat: [],
      logs: {}
    };
  }

  function normalizeState(raw) {
    var base = createState();
    if (!raw || typeof raw !== 'object') return base;

    var profile = MF.normalizeProfile(raw.profile);
    var settings = MF.normalizeSettings(raw.settings);
    var currentWeek = MF.startOfWeekISO(MF.todayISO());
    var plan = raw.plan;
    if (!MF.isUsablePlan(plan, currentWeek)) {
      plan = MF.createInitialPlan(profile);
    }

    return {
      version: 1,
      profile: profile,
      plan: plan,
      settings: settings,
      chat: normalizeChat(raw.chat),
      logs: normalizeLogs(raw.logs)
    };
  }

  function loadState() {
    var rawText = '';
    try {
      if (window.NativeBridge && typeof window.NativeBridge.loadApp === 'function') {
        rawText = window.NativeBridge.loadApp() || '';
      }
    } catch (error) {
      rawText = '';
    }
    if (!rawText) {
      try {
        rawText = localStorage.getItem(STORAGE_KEY) || '';
      } catch (error) {
        rawText = '';
      }
    }
    if (!rawText) return createState();
    try {
      return normalizeState(JSON.parse(rawText));
    } catch (error) {
      return createState();
    }
  }

  function persist() {
    if (!state) return;
    var payload = JSON.stringify(state);
    try {
      if (window.NativeBridge && typeof window.NativeBridge.saveApp === 'function') {
        window.NativeBridge.saveApp(payload);
      }
    } catch (error) {
      // Native persistence failure falls back to localStorage below.
    }
    try {
      localStorage.setItem(STORAGE_KEY, payload);
    } catch (error) {
      // Storage may be full or unavailable; the running app still works.
    }
  }

  /* ---------------------------------------------------------------- */
  /* Small helpers                                                    */
  /* ---------------------------------------------------------------- */

  function el(id) {
    return document.getElementById(id);
  }

  function icon(name, cls) {
    return '<svg class="icon ' + (cls || '') + '" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }

  function esc(value) {
    return MF.escapeHtml(value);
  }

  function today() {
    return MF.todayISO();
  }

  function getDay(date) {
    var days = state.plan.days;
    for (var i = 0; i < days.length; i += 1) {
      if (days[i].date === date) return days[i];
    }
    return days[0];
  }

  function doneFor(date) {
    var log = state.logs[date];
    return log && log.done ? log.done : {};
  }

  function doneCount(day) {
    var map = doneFor(day.date);
    return day.exercises.filter(function (exercise) {
      return map[exercise.id];
    }).length;
  }

  function isDayDone(day) {
    return day.exercises.length > 0 && doneCount(day) === day.exercises.length;
  }

  function assessment() {
    return MF.computeAssessment(state.profile, state.plan);
  }

  function formatTime(ts) {
    var date = new Date(ts);
    return MF.pad2(date.getHours()) + ':' + MF.pad2(date.getMinutes());
  }

  function ringHtml(score, tone, size, caption) {
    var radius = 52;
    var circumference = 2 * Math.PI * radius;
    var offset = circumference * (1 - MF.clamp(score, 0, 100) / 100);
    return (
      '<div class="ring tone-' + esc(tone) + '" style="width:' + size + 'px;height:' + size + 'px">' +
      '<svg viewBox="0 0 120 120" aria-hidden="true">' +
      '<circle class="ring-track" cx="60" cy="60" r="' + radius + '"></circle>' +
      '<circle class="ring-value" cx="60" cy="60" r="' + radius + '" stroke-dasharray="' +
      circumference.toFixed(2) + '" stroke-dashoffset="' + offset.toFixed(2) + '"></circle>' +
      '</svg>' +
      '<div class="ring-center"><strong>' + Math.round(score) + '</strong><span>' + esc(caption) + '</span></div>' +
      '</div>'
    );
  }

  function toast(message, type) {
    var host = el('toast-host');
    if (!host) return;
    host.innerHTML =
      '<div class="toast ' + esc(type || 'brand') + '">' +
      icon(type === 'error' ? 'alert' : type === 'warn' ? 'alert' : 'check-circle', 'sm') +
      '<span>' + esc(message) + '</span></div>';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      host.innerHTML = '';
      toastTimer = null;
    }, 3000);
  }

  function showBootError(message) {
    var boot = el('boot');
    if (boot) {
      boot.innerHTML =
        '<div class="boot-name">启动失败</div><p style="max-width:280px;text-align:center;color:#8d9a90;font-size:12px">' +
        esc(message) +
        '</p>';
    }
  }

  /* ---------------------------------------------------------------- */
  /* Header / navigation                                              */
  /* ---------------------------------------------------------------- */

  function topbarHtml() {
    var connected = Boolean(state.settings.apiKey);
    var date = MF.formatMonthDay(ui.today) + ' ' + MF.WEEKDAYS[MF.weekdayIndex(ui.today)];
    return (
      '<div class="brand">' +
      '<div class="brand-mark">' + icon('bolt') + '</div>' +
      '<div class="brand-copy"><div class="brand-title">动刻 <span>MOVE</span></div>' +
      '<div class="brand-sub">' + esc(date) + ' · 每日训练</div></div>' +
      '</div>' +
      '<div class="topbar-actions">' +
      '<button type="button" class="status-pill ' + (connected ? 'is-on' : '') + '" data-action="' +
      (connected ? 'go-coach' : 'open-settings') + '">' +
      '<span class="dot"></span>' + (connected ? 'AI 已连接' : '连接 AI') + '</button>' +
      '<button type="button" class="icon-btn" data-action="open-settings" aria-label="AI 设置">' +
      icon('settings') +
      '</button></div>'
    );
  }

  function tabbarHtml() {
    var tabs = [
      { id: 'today', icon: 'home', label: '今日' },
      { id: 'plan', icon: 'calendar', label: '计划' },
      { id: 'body', icon: 'heart', label: '状态' },
      { id: 'coach', icon: 'chat', label: '教练' }
    ];
    return tabs
      .map(function (tab) {
        return (
          '<button type="button" class="tab ' + (ui.tab === tab.id ? 'active' : '') +
          '" data-action="tab" data-tab="' + tab.id + '" aria-label="' + tab.label + '">' +
          icon(tab.icon) + '<span>' + tab.label + '</span></button>'
        );
      })
      .join('');
  }

  function render(options) {
    options = options || {};
    var view = el('view');
    if (!view) return;
    var tabChanged = ui.renderedTab !== ui.tab;
    var previousScroll = view.scrollTop;

    el('topbar').innerHTML = topbarHtml();
    view.className = 'view' + (ui.tab === 'coach' ? ' is-chat' : '');
    view.innerHTML = renderView();
    el('tabbar').innerHTML = tabbarHtml();
    var toastHost = el('toast-host');
    if (toastHost) toastHost.classList.toggle('is-coach', ui.tab === 'coach');

    if (ui.tab === 'coach') {
      if (state.chat.length > 0 || loading) {
        requestAnimationFrame(scrollChatBottom);
      }
    } else if (tabChanged || options.resetScroll) {
      view.scrollTop = 0;
    } else {
      view.scrollTop = previousScroll;
    }
    ui.renderedTab = ui.tab;
  }

  function renderView() {
    if (ui.tab === 'plan') return planViewHtml();
    if (ui.tab === 'body') return bodyViewHtml();
    if (ui.tab === 'coach') return coachViewHtml();
    return todayViewHtml();
  }

  function scrollChatBottom() {
    var chat = el('chat-scroll');
    if (chat) chat.scrollTop = chat.scrollHeight;
  }

  function setTab(tab) {
    if (ui.tab === tab) {
      if (tab === 'today') {
        var view = el('view');
        if (view) view.scrollTop = 0;
      }
      return;
    }
    closeSheet();
    ui.tab = tab;
    render({ resetScroll: true });
  }

  function selectDay(date) {
    if (!date) return;
    ui.selectedDate = date;
    if (ui.tab !== 'today') ui.tab = 'today';
    render({ resetScroll: false });
    setTimeout(scrollToPlan, 50);
  }

  function scrollToPlan() {
    var plan = el('today-plan');
    if (plan) plan.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function goToday() {
    ui.selectedDate = ui.today;
    ui.tab = 'today';
    render({ resetScroll: true });
  }

  function goCoach(prompt) {
    closeSheet();
    ui.tab = 'coach';
    if (prompt) ui.chatDraft = prompt;
    render({ resetScroll: true });
    setTimeout(function () {
      var input = el('chat-input');
      if (input && prompt) {
        input.focus();
        input.selectionStart = prompt.length;
        input.selectionEnd = prompt.length;
      }
      scrollChatBottom();
    }, 90);
  }

  /* ---------------------------------------------------------------- */
  /* Today view                                                       */
  /* ---------------------------------------------------------------- */

  function todayViewHtml() {
    var day = getDay(ui.selectedDate);
    var a = assessment();
    var isToday = day.date === today();
    var html = '<div class="view-inner">';
    if (!state.profile.onboarded) html += onboardHtml();
    html += heroHtml(day, a, isToday);
    html += weekSectionHtml();
    html +=
      '<section class="section"><div class="section-head"><div><h2>训练安排</h2>' +
      '<p>' + MF.escapeHtml(MF.WEEKDAYS[MF.weekdayIndex(day.date)]) + ' · ' +
      MF.escapeHtml(MF.formatMonthDay(day.date)) + '</p></div>' +
      '<button type="button" class="section-link" data-action="open-day" data-date="' + day.date + '">' +
      '详情' + icon('chevron', 'xs') + '</button></div>' +
      planCardHtml(day, { interactive: true, showActions: true, id: 'today-plan' }) +
      '</section>';
    html += statsHtml(a);
    html += coachPromoHtml();
    html += footerHtml();
    html += '</div>';
    return html;
  }

  function onboardHtml() {
    return (
      '<div class="onboard">' +
      '<div class="onboard-icon">' + icon('target') + '</div>' +
      '<div class="onboard-copy"><strong>让计划更像你</strong>' +
      '<span>补全身高体重、睡眠与训练目标，教练会重新评估状态并重排本周计划。</span></div>' +
      '<button type="button" class="btn btn-sm" data-action="open-profile" aria-label="完善身体档案与训练计划">完善计划</button>' +
      '</div>'
    );
  }

  function heroHtml(day, a, isToday) {
    var total = day.exercises.length;
    var count = doneCount(day);
    var allDone = total > 0 && count === total;
    var taskLabel = total === 0 ? '恢复' : allDone ? '已完成' : count > 0 ? '继续训练' : '开始训练';
    var primaryIcon = total === 0 ? 'moon' : allDone ? 'refresh' : 'play';
    var primary =
      '<button type="button" class="btn btn-primary" data-action="' +
      (isToday ? 'start-workout' : 'today') + '" data-date="' + day.date + '">' +
      icon(primaryIcon, 'sm') + (isToday ? taskLabel : '回到今天') + '</button>';
    var trainDays = state.plan.days.filter(function (item) {
      return item.type === 'train';
    }).length;
    return (
      '<section class="hero">' +
      '<div class="hero-top">' +
      '<div class="hero-copy">' +
      '<div class="eyebrow"><span class="live-dot"></span>' +
      (isToday ? '今日训练' : '本周安排') + ' · ' + MF.escapeHtml(MF.formatMonthDay(day.date)) +
      ' · ' + MF.WEEKDAYS[MF.weekdayIndex(day.date)] + '</div>' +
      '<h1 class="hero-title">' + esc(day.type === 'rest' ? '休息，也是训练的一部分' : day.title) + '</h1>' +
      '<p class="hero-sub">' + esc(day.reason || day.tips) + '</p>' +
      '</div>' +
      '<div class="hero-side">' + ringHtml(a.score, a.tone, 84, '状态分') +
      '<span class="hero-side-label">' + esc(a.label) + '</span></div>' +
      '</div>' +
      '<div class="hero-meta">' +
      '<span class="pill">' + icon('clock', 'xs') + (day.durationMin ? day.durationMin + ' 分钟' : '休息日') + '</span>' +
      '<span class="pill">' + icon('flame', 'xs') + '强度 ' + esc(day.intensity) + '</span>' +
      '<span class="pill">' + icon('target', 'xs') + esc(day.focus) + '</span>' +
      (day.source === 'ai' ? '<span class="pill brand">' + icon('spark', 'xs') + 'AI 已调整</span>' : '') +
      '</div>' +
      '<div class="hero-stats">' +
      '<div><span>本周训练</span><strong>' + trainDays + ' 练</strong></div>' +
      '<div><span>周训练量</span><strong>' + a.weeklyLoad + ' 分</strong></div>' +
      '<div><span>BMI</span><strong>' + a.bmi + '</strong></div>' +
      '</div>' +
      '<div class="actions">' + primary +
      '<button type="button" class="btn btn-ghost" data-action="adjust-plan" data-date="' + day.date + '">' +
      icon('spark', 'sm') + '让 AI 调整</button></div>' +
      '</section>'
    );
  }

  function weekSectionHtml() {
    var start = state.plan.weekStart;
    return (
      '<section class="section"><div class="section-head">' +
      '<div><h2>本周节奏</h2><p>' + MF.escapeHtml(MF.formatMonthDay(start)) + ' – ' +
      MF.escapeHtml(MF.formatMonthDay(MF.addDaysISO(start, 6))) + '</p></div>' +
      '<button type="button" class="section-link" data-action="tab" data-tab="plan">全部' +
      icon('chevron', 'xs') + '</button></div>' +
      weekStripHtml() +
      '</section>'
    );
  }

  function weekStripHtml() {
    var html = '<div class="week-strip">';
    state.plan.days.forEach(function (day) {
      var count = doneCount(day);
      var done = isDayDone(day);
      var active = day.date === ui.selectedDate;
      var isToday = day.date === today();
      var focus = day.type === 'rest' ? '休息' : day.type === 'recovery' ? '恢复' : day.focus;
      html +=
        '<button type="button" class="day-chip ' + (active ? 'is-active ' : '') +
        (isToday ? 'is-today' : '') + '" data-action="select-day" data-date="' + day.date + '">' +
        '<span class="dow">周' + MF.WEEKDAYS_SHORT[MF.weekdayIndex(day.date)] + '</span>' +
        '<span class="date">' + MF.pad2(MF.parseISO(day.date).getDate()) + '</span>' +
        '<span class="focus">' + esc(focus) + '</span>' +
        '<span class="dot' + (done ? ' done' : '') + '"></span>' +
        '</button>';
    });
    html += '</div>';
    return html;
  }

  function planCardHtml(day, options) {
    options = options || {};
    var interactive = options.interactive !== false;
    var map = doneFor(day.date);
    var total = day.exercises.length;
    var count = day.exercises.filter(function (exercise) {
      return map[exercise.id];
    }).length;
    var allDone = total > 0 && count === total;
    var percent = total ? Math.round((count / total) * 100) : 0;
    var idAttr = options.id ? ' id="' + options.id + '"' : '';

    var html =
      '<div class="card plan-card"' + idAttr + '>' +
      '<div class="plan-top"><div class="plan-top-main">' +
      '<div class="plan-kicker">' + icon('dumbbell', 'xs') +
      (day.type === 'train' ? '训练安排' : day.type === 'recovery' ? '主动恢复' : '休息安排') +
      (day.source === 'ai' ? '<span class="tag">AI</span>' : '') + '</div>' +
      '<h3 class="plan-name">' + esc(day.type === 'rest' ? '恢复与休息' : day.focus) + '</h3>' +
      '<p class="plan-reason">' + esc(day.reason || day.tips) + '</p>' +
      '</div>' +
      '<div class="plan-progress"><strong>' +
      (total ? count + '/' + total : '休息') + '</strong>' +
      '<div class="progress"><i style="width:' + percent + '%"></i></div></div>' +
      '</div>';

    if (total === 0) {
      html +=
        '<div class="rest-panel"><div class="rest-icon">' + icon('moon') + '</div>' +
        '<div><strong>' + (day.date === today() ? '今天不安排正式训练' : '这天不安排正式训练') + '</strong>' +
        '<p>' + esc(day.tips) + '</p></div></div>';
    }

    if (day.warmup && day.warmup.length) {
      html +=
        '<div class="block"><div class="block-title">' + icon('play', 'xs') + '热身</div>' +
        day.warmup.map(function (line) {
          return '<div class="block-line">' + esc(line) + '</div>';
        }).join('') +
        '</div>';
    }

    if (total) {
      html +=
        '<div class="block"><div class="block-title">' + icon('dumbbell', 'xs') + '主训练' +
        (interactive ? '<span style="margin-left:auto;font-weight:400;letter-spacing:0;text-transform:none">点圆圈标记</span>' : '') +
        '</div><div class="exercise-list">';
      day.exercises.forEach(function (exercise) {
        var done = Boolean(map[exercise.id]);
        var check;
        if (interactive) {
          check =
            '<button type="button" role="checkbox" aria-checked="' + done +
            '" aria-label="' + (done ? '取消完成：' : '标记完成：') + esc(exercise.name) +
            '" class="check ' + (done ? 'done' : '') + '" data-action="toggle-ex" data-date="' +
            day.date + '" data-id="' + esc(exercise.id) + '">' +
            (done ? icon('check') : '') + '</button>';
        } else {
          check = '<span class="check ' + (done ? 'done' : '') + '">' + (done ? icon('check') : '') + '</span>';
        }
        html +=
          '<div class="exercise ' + (done ? 'done' : '') + '">' + check +
          '<div class="ex-main"><div class="ex-title"><span class="ex-name">' + esc(exercise.name) + '</span>' +
          (exercise.restSec ? '<span class="ex-rest">休息 ' + exercise.restSec + 's</span>' : '') +
          '</div><div class="ex-meta"><strong>' + exercise.sets + ' 组</strong><span>×</span><strong>' +
          esc(exercise.reps) + '</strong></div>' +
          (exercise.note ? '<p class="ex-note">' + esc(exercise.note) + '</p>' : '') +
          '</div></div>';
      });
      html += '</div></div>';
    }

    if (day.cooldown && day.cooldown.length) {
      html +=
        '<div class="block"><div class="block-title">' + icon('heart', 'xs') + '放松</div>' +
        day.cooldown.map(function (line) {
          return '<div class="block-line">' + esc(line) + '</div>';
        }).join('') +
        '</div>';
    }

    if (day.tips) {
      html += '<div class="plan-tip">' + icon('info', 'sm') + '<span>' + esc(day.tips) + '</span></div>';
    }

    if (options.showActions) {
      html +=
        '<div class="plan-actions">' +
        (total
          ? '<button type="button" class="btn btn-primary" data-action="start-workout" data-date="' + day.date + '">' +
            icon(allDone ? 'refresh' : 'play', 'sm') + (allDone ? '再看一遍' : '进入训练') + '</button>'
          : '<button type="button" class="btn btn-primary" data-action="adjust-plan" data-date="' + day.date + '">' +
            icon('spark', 'sm') + '和教练聊聊</button>') +
        '<button type="button" class="btn btn-ghost" data-action="adjust-plan" data-date="' + day.date + '">' +
        icon('chat', 'sm') + '调整</button></div>';
    }

    html += '</div>';
    return html;
  }

  function statsHtml(a) {
    return (
      '<section class="section"><div class="section-head">' +
      '<div><h2>身体快照</h2><p>来自今天的身体状态与档案</p></div>' +
      '<button type="button" class="section-link" data-action="tab" data-tab="body">查看全部' +
      icon('chevron', 'xs') + '</button></div>' +
      '<div class="stats-grid">' +
      '<div class="stat-card"><span class="label">状态分</span><div class="value">' + a.score +
      '</div><span class="foot">' + esc(a.label) + '</span></div>' +
      '<div class="stat-card"><span class="label">BMI</span><div class="value">' + a.bmi +
      '</div><span class="foot">' + esc(a.bmiLabel) + '</span></div>' +
      '<div class="stat-card"><span class="label">本周训练</span><div class="value">' + a.weeklyLoad +
      '<span class="unit">分</span></div><span class="foot">建议 ≥150 分钟</span></div>' +
      '</div></section>'
    );
  }

  function coachPromoHtml() {
    var connected = Boolean(state.settings.apiKey);
    return (
      '<section class="section"><div class="coach-card">' +
      '<div class="coach-avatar">' + icon('spark') + '</div>' +
      '<div class="coach-copy"><strong>' + (connected ? 'AI 教练在线' : '连接你的 DeepSeek') + '</strong>' +
      '<span>' + (connected ? '聊天改计划、查动作、评估状态，联网资料会附来源。' : '填写自己的 API Key，开启联网私教对话。') +
      '</span></div>' +
      '<button type="button" class="btn btn-sm ' + (connected ? '' : 'btn-primary') + '" data-action="' +
      (connected ? 'go-coach' : 'open-settings') + '">' + (connected ? '聊聊' : '连接') + '</button>' +
      '</div></section>'
    );
  }

  function footerHtml() {
    return (
      '<div class="footer"><span>动刻 MOVE · 把今天练好，比练狠更重要</span>' +
      '<span>数据仅保存在本机</span></div>'
    );
  }

  /* ---------------------------------------------------------------- */
  /* Plan view                                                        */
  /* ---------------------------------------------------------------- */

  function planViewHtml() {
    var start = state.plan.weekStart;
    var a = assessment();
    var html = '<div class="view-inner">';
    html +=
      '<section class="section" style="margin-top:4px"><div class="section-head">' +
      '<div><h2>本周计划</h2><p>' + esc(MF.formatMonthDay(start)) + ' – ' +
      esc(MF.formatMonthDay(MF.addDaysISO(start, 6))) + ' · 每周 ' +
      state.profile.daysPerWeek + ' 练</p></div>' +
      '<button type="button" class="section-link" data-action="ai-replan">AI 重排' +
      icon('spark', 'xs') + '</button></div>' +
      '<div class="card plan-refine" style="margin-top:2px;margin-bottom:10px;padding:12px">' +
      '<div class="plan-refine-copy"><strong>计划需要更贴合你？</strong>' +
      '<span>完善身高体重、目标与训练偏好，保存后会重排本周计划。</span></div>' +
      '<button type="button" class="btn btn-sm btn-primary" data-action="open-profile">完善计划</button>' +
      '</div>' +
      '<div class="plan-list">';
    state.plan.days.forEach(function (day) {
      html += daySummaryHtml(day);
    });
    html += '</div></section>';
    html +=
      '<div class="coach-card" style="margin-top:13px">' +
      '<div class="coach-avatar">' + icon('spark') + '</div>' +
      '<div class="coach-copy"><strong>计划不是死的</strong><span>点开任意一天查看或开始训练，也可以直接让 AI 重排这一周。</span></div>' +
      '<button type="button" class="btn btn-sm" data-action="go-coach">对话</button></div>';
    html +=
      '<div class="card" style="margin-top:12px;padding:13px">' +
      '<div class="stats-grid">' +
      '<div class="stat-card" style="border:0;background:transparent;padding:0"><span class="label">周训练量</span><div class="value">' +
      a.weeklyLoad + '<span class="unit">分</span></div><span class="foot">建议 ≥150 分钟</span></div>' +
      '<div class="stat-card" style="border:0;background:transparent;padding:0"><span class="label">训练天数</span><div class="value">' +
      state.plan.days.filter(function (d) { return d.type === 'train'; }).length +
      '<span class="unit">天</span></div><span class="foot">按恢复状态自动调量</span></div>' +
      '<div class="stat-card" style="border:0;background:transparent;padding:0"><span class="label">恢复日</span><div class="value">' +
      state.plan.days.filter(function (d) { return d.type !== 'train'; }).length +
      '<span class="unit">天</span></div><span class="foot">恢复也是训练</span></div>' +
      '</div></div>';
    html += footerHtml();
    html += '</div>';
    return html;
  }

  function daySummaryHtml(day) {
    var count = doneCount(day);
    var total = day.exercises.length;
    var done = isDayDone(day);
    var percent = total ? Math.round((count / total) * 100) : 0;
    var status;
    if (done) status = '<span class="ds-status done">' + icon('check', 'xs') + '已完成</span>';
    else if (day.type === 'rest') status = '<span class="ds-status">休息</span>';
    else if (day.type === 'recovery') status = '<span class="ds-status recovery">恢复</span>';
    else status = '<span class="ds-status">' + count + '/' + total + '</span>';
    return (
      '<button type="button" class="day-summary ' + (day.date === ui.selectedDate ? 'is-selected ' : '') +
      '" data-action="open-day" data-date="' + day.date + '">' +
      '<div class="ds-date"><strong>' + MF.pad2(MF.parseISO(day.date).getDate()) +
      '</strong><span>' + (MF.parseISO(day.date).getMonth() + 1) + '月 · 周' +
      MF.WEEKDAYS_SHORT[MF.weekdayIndex(day.date)] + '</span></div>' +
      '<div class="ds-main"><div class="ds-title">' +
      esc(day.type === 'rest' ? '完全休息' : day.title) +
      (day.source === 'ai' ? '<span class="tag">AI</span>' : '') + '</div>' +
      '<div class="ds-meta">' + (day.durationMin ? day.durationMin + ' 分钟 · ' : '') +
      esc(day.intensity || '低') + '强度 · ' + esc(day.focus) + '</div>' +
      (total ? '<div class="mini-progress"><i style="width:' + percent + '%"></i></div>' : '') +
      '</div>' + status + '</button>'
    );
  }

  /* ---------------------------------------------------------------- */
  /* Body view                                                        */
  /* ---------------------------------------------------------------- */

  function bodyViewHtml() {
    var a = assessment();
    var p = state.profile;
    var goal = MF.GOALS[p.goal] || MF.GOALS.maintain;
    var html = '<div class="view-inner">';
    html +=
      '<section class="body-hero" style="margin-top:4px">' +
      ringHtml(a.score, a.tone, 104, '恢复') +
      '<div class="body-hero-copy"><span class="status-badge ' + esc(a.tone) + '">' + esc(a.label) +
      '</span><h2>' + esc(a.action) + '</h2><p>睡眠、酸痛、压力、静息心率与血压综合加权。</p></div>' +
      '</section>';

    html +=
      '<section class="section"><div class="section-head"><div><h2>身体指标</h2>' +
      '<p>估算值 · 基于当前档案</p></div>' +
      '<button type="button" class="section-link" data-action="open-profile">编辑档案' +
      icon('chevron', 'xs') + '</button></div>' +
      '<div class="metric-grid">' +
      '<div class="metric-card"><span class="metric-label">BMI</span><div class="metric-value">' +
      a.bmi + '</div><div class="metric-foot">' + esc(a.bmiLabel) + ' · 理想 ' + esc(a.idealWeight) + '</div></div>' +
      '<div class="metric-card"><span class="metric-label">基础代谢</span><div class="metric-value">' +
      a.bmr + '<small>kcal</small></div><div class="metric-foot">Mifflin-St Jeor</div></div>' +
      '<div class="metric-card"><span class="metric-label">每日消耗</span><div class="metric-value">' +
      a.tdee + '<small>kcal</small></div><div class="metric-foot">目标摄入 ' + a.targetCalories + ' kcal</div></div>' +
      '<div class="metric-card"><span class="metric-label">蛋白质目标</span><div class="metric-value">' +
      a.protein + '<small>g</small></div><div class="metric-foot">最大心率 ' + a.maxHr + ' bpm</div></div>' +
      '</div></section>';

    html +=
      '<section class="section"><div class="section-head"><div><h2>恢复信号</h2>' +
      '<p>状态分 ' + a.score + ' / 100</p></div></div>' +
      '<div class="card signal-block">' +
      a.signals.map(function (signal) {
        var cls = signal.score >= 70 ? 'good' : signal.score >= 50 ? 'mid' : 'low';
        return (
          '<div class="signal"><div class="signal-head"><span>' + esc(signal.label) +
          '</span><strong>' + esc(signal.value) + '</strong></div>' +
          '<div class="signal-track"><i class="' + cls + '" style="width:' +
          MF.clamp(signal.score, 4, 100) + '%"></i></div></div>'
        );
      }).join('') +
      '<div class="signal" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">' +
      '<div class="signal-head"><span>' + icon('trend', 'xs') + '本周训练量</span><strong>' +
      a.weeklyLoad + ' / 150 分钟</strong></div>' +
      '<div class="signal-track"><i class="good" style="width:' +
      Math.min(100, Math.round((a.weeklyLoad / 150) * 100)) + '%"></i></div></div>' +
      '</div></section>';

    html +=
      '<section class="section"><div class="section-head"><div><h2>心率区间</h2>' +
      '<p>最大心率 ' + a.maxHr + ' bpm</p></div></div>' +
      '<div class="card signal-block"><div class="zone-list">' +
      a.hrZones.map(function (zone) {
        var width = Math.round((zone.high / a.maxHr) * 100);
        return (
          '<div class="zone"><span class="name">' + esc(zone.name) + '</span>' +
          '<div class="track"><i class="' + esc(zone.tone) + '" style="width:' + width + '%"></i></div>' +
          '<span class="range">' + zone.range + '</span></div>'
        );
      }).join('') +
      '</div></div></section>';

    html +=
      '<section class="section"><div class="section-head"><div><h2>风险提示</h2>' +
      '<p>出现持续疼痛或不适请就医</p></div></div>' +
      '<div class="warning-list">' +
      (a.warnings.length
        ? a.warnings.map(function (warning) {
            return '<div class="warning">' + icon('alert', 'xs') + '<span>' + esc(warning) + '</span></div>';
          }).join('')
        : '<div class="warning ok">' + icon('shield', 'xs') + '<span>目前没有明显的运动风险信号。继续保持规律睡眠与训练。</span></div>') +
      '</div></section>';

    html +=
      '<section class="section"><div class="section-head"><div><h2>身体档案</h2>' +
      '<p>用于计划与评估</p></div><button type="button" class="section-link" data-action="open-profile">修改' +
      icon('chevron', 'xs') + '</button></div>' +
      '<div class="profile-chips">' +
      '<span class="profile-chip">' + (p.sex === 'female' ? '女' : '男') + ' · ' + p.age + ' 岁</span>' +
      '<span class="profile-chip">' + p.heightCm + ' cm</span>' +
      '<span class="profile-chip">' + p.weightKg + ' kg</span>' +
      '<span class="profile-chip">' + esc(goal.label) + '</span>' +
      '<span class="profile-chip">' + esc(MF.EXPERIENCE[p.experience].label) + '</span>' +
      '<span class="profile-chip">每周 ' + p.daysPerWeek + ' 练</span>' +
      '<span class="profile-chip">' + p.sessionMinutes + ' 分钟</span>' +
      '<span class="profile-chip">' + esc(MF.EQUIPMENT[p.equipment].label) + '</span>' +
      (p.limitations ? '<span class="profile-chip">限制：' + esc(p.limitations) + '</span>' : '') +
      '</div>' +
      '<div class="actions"><button type="button" class="btn" data-action="open-profile">' +
      icon('edit', 'sm') + '编辑档案</button>' +
      '<button type="button" class="btn btn-primary" data-action="ai-assess">' +
      icon('spark', 'sm') + 'AI 深度评估</button></div></section>';

    html +=
      '<div class="disclaimer" style="margin-top:14px;padding:0 3px">' + icon('lock', 'xs') +
      '<span>' + esc(a.disclaimer) + '</span></div>';
    html += footerHtml();
    html += '</div>';
    return html;
  }

  /* ---------------------------------------------------------------- */
  /* Coach view                                                       */
  /* ---------------------------------------------------------------- */

  function coachViewHtml() {
    var connected = Boolean(state.settings.apiKey);
    var html = '<div class="coach-view">';
    html +=
      '<div class="chat-status">' +
      '<div class="chat-id"><div class="chat-avatar">' + icon('spark') + '</div>' +
      '<div class="chat-id-copy"><div class="chat-name">AI 运动教练' +
      '<span class="online-dot ' + (connected ? 'on' : '') + '"></span></div>' +
      '<div class="chat-sub">' + (connected
        ? 'DeepSeek · ' + esc(state.settings.model)
        : '未连接 · 填写 API Key 开始') + '</div></div></div>' +
      '<div class="chat-tools">' +
      '<button type="button" class="search-toggle ' +
      (state.settings.searchMode === 'on' || state.settings.searchMode === 'auto' ? 'on' : '') +
      '" data-action="cycle-search" title="' + esc(MF.SEARCH_MODES[state.settings.searchMode].title) + '">' +
      icon('globe', 'xs') + '联网 ' + esc(MF.SEARCH_MODES[state.settings.searchMode].label) + '</button>' +
      '<button type="button" class="icon-btn" style="width:30px;height:30px" data-action="open-settings" aria-label="AI 设置">' +
      icon('settings', 'sm') + '</button></div></div>';

    html += '<div class="chat-scroll" id="chat-scroll">';
    if (!connected) {
      html += connectCardHtml();
    } else {
      if (state.chat.length === 0) html += welcomeHtml();
      html += state.chat.map(chatMessageHtml).join('');
      if (loading) html += typingHtml();
    }
    html += '</div>';
    html += composerHtml();
    html += '</div>';
    return html;
  }

  function connectCardHtml() {
    return (
      '<div class="welcome">' +
      '<div class="welcome-orb">' + icon('key', 'lg') + '</div>' +
      '<h3>连接你的 DeepSeek</h3>' +
      '<p>动刻不内置公共 Key。填写你自己的 DeepSeek API Key，就能和教练对话、改写计划，并在需要时联网查资料。</p>' +
      '<form id="quick-connect-form" class="connect-card" style="margin-top:13px">' +
      '<div class="key-row"><input id="quick-key" class="input" type="password" placeholder="sk-..." autocomplete="off" spellcheck="false" autocapitalize="off">' +
      '<button type="submit" class="btn btn-primary">保存</button></div>' +
      '<div id="quick-error" class="form-error" style="display:none"></div>' +
      '<div class="connect-actions"><button type="button" class="btn-text" data-action="open-settings">' +
      '高级设置（Base URL / 模型 / 联网）' + icon('chevron', 'xs') + '</button>' +
      '<a class="btn-text" href="https://platform.deepseek.com/api_keys" target="_blank" rel="noreferrer">获取 Key' +
      icon('external', 'xs') + '</a></div>' +
      '<div class="connect-note">Key 只保存在当前浏览器的 localStorage；对话会从浏览器直接发往你填写的接口。' +
      '联网搜索会优先调用该接口的 Search API，失败时不会影响正常回答。</div>' +
      '</form>' +
      '<div class="welcome-note">' + icon('shield', 'xs') +
      '<span>建议使用限定额度或单独创建的 Key。网页没有第三方中转服务器，请求只会发往你填写的接口。自定义接口需要允许跨域（CORS）。</span></div>' +
      '</div>'
    );
  }

  function welcomeHtml() {
    return (
      '<div class="welcome">' +
      '<div class="welcome-orb">' + icon('spark', 'lg') + '</div>' +
      '<h3>今天，想怎么练？</h3>' +
      '<p>我会结合你的身体状态与本周计划回答，也能直接改训练安排。需要运动知识时，先联网查资料再回答。</p>' +
      '<div class="suggestions">' +
      MF.SUGGESTIONS.map(function (suggestion, index) {
        return (
          '<button type="button" class="suggestion" data-action="suggestion" data-index="' + index + '">' +
          icon('arrow-right', 'xs') + esc(suggestion) + '</button>'
        );
      }).join('') +
      '</div>' +
      '<div class="welcome-note">' + icon('lock', 'xs') +
      '<span>档案和计划保存在本机；对话内容会发送给你配置的 DeepSeek 接口。</span></div>' +
      '</div>'
    );
  }

  function composerHtml() {
    var connected = Boolean(state.settings.apiKey);
    return (
      '<div class="composer">' +
      '<textarea id="chat-input" rows="1" maxlength="4000" enterkeyhint="send" placeholder="' +
      (connected ? '问动作、聊恢复，或让教练改今天的计划…' : '填写 API Key 后开始对话…') +
      '">' + esc(ui.chatDraft) + '</textarea>' +
      (loading
        ? '<button type="button" class="send-btn stop" data-action="stop" aria-label="停止">' + icon('stop') + '</button>'
        : '<button type="button" class="send-btn" data-action="send" aria-label="发送">' + icon('send') + '</button>') +
      '</div>'
    );
  }

  function typingHtml() {
    var text = loadingPhase === 'search' ? '正在联网检索资料…' : '教练正在整理回答…';
    return (
      '<div class="message"><span class="msg-avatar">' + icon('spark', 'sm') + '</span>' +
      '<div class="msg-content"><div class="bubble typing-bubble">' +
      '<span class="typing-dots"><i></i><i></i><i></i></span><span>' + text + '</span>' +
      '</div></div></div>'
    );
  }

  function chatMessageHtml(message) {
    if (message.role === 'user') {
      return (
        '<div class="message user"><div class="msg-content">' +
        '<div class="bubble">' + esc(message.content) + '</div>' +
        '<div class="msg-meta">' + formatTime(message.at) + '</div></div></div>'
      );
    }

    var html =
      '<div class="message' + (message.error ? ' error' : '') + '">' +
      '<span class="msg-avatar">' + icon('spark', 'sm') + '</span>' +
      '<div class="msg-content"><div class="bubble">' + renderMarkdown(message.content) + '</div>';

    if (message.planUpdateText) {
      html +=
        '<div class="plan-delta"><div class="copy">' + icon('check-circle', 'sm') +
        '<span>' + esc(message.planUpdateText) + '</span></div>' +
        (message.planUpdateDates && message.planUpdateDates.length
          ? '<button type="button" data-action="view-plan-date" data-date="' +
            esc(message.planUpdateDates[0]) + '">查看计划' + icon('arrow-right', 'xs') + '</button>'
          : '') +
        '</div>';
    }

    if (message.sources && message.sources.length) {
      html += sourcesHtml(message.sources);
    } else if (message.searchUsed) {
      html += '<div class="search-error" style="background:rgba(255,255,255,.035);color:var(--muted)">' +
        icon('globe', 'xs') + '<span>已联网检索，本次没有可展示的来源。</span></div>';
    }

    if (message.searchError) {
      html += '<div class="search-error">' + icon('alert', 'xs') + '<span>' + esc(message.searchError) + '</span></div>';
    }

    if (message.error && message.retryText) {
      html += '<button type="button" class="retry-btn" data-action="retry" data-id="' + esc(message.id) + '">' +
        icon('refresh', 'xs') + '重试</button>';
    }

    html +=
      '<div class="msg-meta">' + formatTime(message.at) +
      (message.model ? '<span class="model">' + esc(message.model) + '</span>' : '') +
      (message.searchUsed ? '<span class="model">联网</span>' : '') +
      '</div></div></div>';
    return html;
  }

  function sourcesHtml(sources) {
    return (
      '<details class="sources"><summary>' + icon('globe', 'xs') + '联网检索' +
      '<span class="count">' + sources.length + ' 个来源</span>' +
      icon('chevron-down', 'xs chev') + '</summary><ol>' +
      sources.map(function (source) {
        var url = MF.safeUrl(source.url);
        return (
          '<li><a href="' + esc(url) + '" target="_blank" rel="noreferrer noopener">' +
          esc(source.title || url) + '</a>' +
          (source.snippet ? '<span>' + esc(source.snippet) + '</span>' : '') + '</li>'
        );
      }).join('') +
      '</ol></details>'
    );
  }

  /* ---------------------------------------------------------------- */
  /* Markdown                                                         */
  /* ---------------------------------------------------------------- */

  function inlineMd(text) {
    var safe = esc(text);
    var tokens = safe.split(/(\*\*[^*]+\*\*|`[^`]+`|\[\d+\])/g);
    return tokens.map(function (token) {
      if (!token) return '';
      if (/^\*\*[^*]+\*\*$/.test(token) && token.length > 4) {
        return '<strong>' + token.slice(2, -2) + '</strong>';
      }
      if (/^`[^`]+`$/.test(token) && token.length > 2) {
        return '<code class="inline-code">' + token.slice(1, -1) + '</code>';
      }
      if (/^\[\d+\]$/.test(token)) {
        return '<sup class="cite">' + token + '</sup>';
      }
      return token;
    }).join('');
  }

  function renderMarkdown(text) {
    var lines = String(text || '').split(/\r?\n/);
    var out = [];
    lines.forEach(function (line) {
      var trimmed = line.trim();
      if (!trimmed) return;
      if (/^#{1,4}\s+/.test(trimmed)) {
        out.push('<div class="md-h">' + inlineMd(trimmed.replace(/^#{1,4}\s+/, '')) + '</div>');
        return;
      }
      if (/^[-*•]\s+/.test(trimmed)) {
        out.push('<div class="md-li"><span class="md-dot">•</span><span>' +
          inlineMd(trimmed.replace(/^[-*•]\s+/, '')) + '</span></div>');
        return;
      }
      if (/^\d+[.)]\s+/.test(trimmed)) {
        var marker = trimmed.match(/^(\d+)[.)]\s+/)[1];
        out.push('<div class="md-li"><span class="md-num">' + marker + '</span><span>' +
          inlineMd(trimmed.replace(/^\d+[.)]\s+/, '')) + '</span></div>');
        return;
      }
      out.push('<p class="md-p">' + inlineMd(trimmed) + '</p>');
    });
    return out.join('') || '<p class="md-p"></p>';
  }

  /* ---------------------------------------------------------------- */
  /* Sheets                                                           */
  /* ---------------------------------------------------------------- */

  function openSheet(type, content) {
    ui.sheet = type;
    var root = el('sheet-root');
    if (!root) return;
    root.innerHTML =
      '<div class="sheet-backdrop"><div class="sheet" role="dialog" aria-modal="true">' +
      content +
      '</div></div>';
  }

  function closeSheet() {
    ui.sheet = null;
    var root = el('sheet-root');
    if (root) root.innerHTML = '';
  }

  function sheetHeadHtml(title, subtitle) {
    return (
      '<div class="sheet-handle"></div>' +
      '<div class="sheet-head"><div class="sheet-head-copy"><h2>' + esc(title) + '</h2>' +
      '<p>' + esc(subtitle || '') + '</p></div>' +
      '<button type="button" class="icon-btn" data-action="close-sheet" aria-label="关闭">' +
      icon('close', 'sm') + '</button></div>'
    );
  }

  function segmentHtml(targetId, selected, options) {
    return (
      '<div class="segmented" data-group="' + esc(targetId) + '">' +
      options.map(function (option) {
        return (
          '<button type="button" class="' + (selected === option.value ? 'active' : '') +
          '" data-action="pick-option" data-target="' + esc(targetId) + '" data-value="' +
          esc(option.value) + '">' + esc(option.label) + '</button>'
        );
      }).join('') +
      '</div>'
    );
  }

  function choiceHtml(targetId, selected, items) {
    return (
      '<div class="choice-grid" data-group="' + esc(targetId) + '">' +
      items.map(function (item) {
        return (
          '<button type="button" class="choice ' + (selected === item.value ? 'active' : '') +
          '" data-action="pick-option" data-target="' + esc(targetId) + '" data-value="' +
          esc(item.value) + '">' +
          '<span class="choice-icon">' + icon(item.icon, 'sm') + '</span>' +
          '<span class="choice-copy"><strong>' + esc(item.label) + '</strong><span>' +
          esc(item.desc) + '</span></span></button>'
        );
      }).join('') +
      '</div>'
    );
  }

  function fieldHtml(label, hint, inputHtml, full) {
    return (
      '<div class="field ' + (full ? 'full' : '') + '"><label>' + esc(label) +
      (hint ? '<span>' + esc(hint) + '</span>' : '') + '</label>' + inputHtml + '</div>'
    );
  }

  function numberInput(id, value, options) {
    options = options || {};
    return (
      '<input id="' + esc(id) + '" class="input" type="number" inputmode="' +
      (options.step && options.step < 1 ? 'decimal' : 'numeric') + '" value="' +
      esc(value === 0 && options.blankZero ? '' : value) + '"' +
      (options.min !== undefined ? ' min="' + options.min + '"' : '') +
      (options.max !== undefined ? ' max="' + options.max + '"' : '') +
      (options.step ? ' step="' + options.step + '"' : '') + '>'
    );
  }

  function rangeHtml(id, label, value, low, mid, high) {
    return (
      '<div class="range-field"><div class="range-head"><span>' + esc(label) +
      '</span><strong id="' + esc(id) + '-out">' + value + '/5</strong></div>' +
      '<input type="range" min="1" max="5" step="1" value="' + value +
      '" data-range-output="' + esc(id) + '-out" data-suffix="/5">' +
      '<div class="range-scale"><span>' + esc(low) + '</span><span>' + esc(mid) +
      '</span><span>' + esc(high) + '</span></div></div>'
    );
  }

  /* ---------------------------------------------------------------- */
  /* Settings sheet                                                   */
  /* ---------------------------------------------------------------- */

  function openSettingsSheet() {
    var s = state.settings;
    var html = sheetHeadHtml('AI 设置', '使用你自己的 API Key；配置只保存在本机。');
    html +=
      '<form id="settings-form" class="sheet-body">' +
      '<div class="form-section"><h3>' + icon('key', 'xs') + 'DeepSeek 连接</h3>' +
      '<div class="form-grid">' +
      fieldHtml('API Key', '仅保存在本机', 
        '<div class="key-row"><input id="settings-key" class="input" type="password" value="' +
        esc(s.apiKey) + '" placeholder="sk-..." autocomplete="off" spellcheck="false" autocapitalize="off">' +
        '<button type="button" class="icon-btn" style="width:38px;height:38px;border:1px solid var(--line);border-radius:9px" data-action="toggle-secret" data-target="settings-key" aria-label="显示密钥">' +
        icon('eye', 'sm') + '</button></div>', true) +
      fieldHtml('Base URL', '默认官方地址',
        '<input id="settings-base" class="input" type="url" value="' + esc(s.baseUrl) +
        '" placeholder="https://api.deepseek.com" autocomplete="off" spellcheck="false" autocapitalize="off">', true) +
      fieldHtml('模型', '默认 deepseek-chat',
        '<input id="settings-model" class="input" type="text" value="' + esc(s.model) +
        '" placeholder="deepseek-chat" autocomplete="off" spellcheck="false" autocapitalize="off">', true) +
      '</div>' +
      '<div class="settings-actions"><button type="button" class="btn btn-sm" data-action="test-connection" id="test-btn">' +
      icon('bolt', 'xs') + '测试连接</button><span class="muted" style="font-size:8px;color:var(--dim)">只请求模型列表，不消耗对话额度</span></div>' +
      '<div id="test-status" class="test-status"></div>' +
      '</div>' +
      '<div class="form-section"><h3>' + icon('globe', 'xs') + '联网搜索</h3>' +
      '<input id="settings-search-mode" type="hidden" value="' + esc(s.searchMode) + '">' +
      '<div class="segmented" data-group="settings-search-mode">' +
      MF.SEARCH_CYCLE.map(function (mode) {
        return '<button type="button" class="' + (s.searchMode === mode ? 'active' : '') +
          '" data-action="pick-option" data-target="settings-search-mode" data-value="' + mode + '">' +
          esc(MF.SEARCH_MODES[mode].label) + '</button>';
      }).join('') +
      '</div>' +
      '<p class="form-note">自动：知识类问题会先检索；开启：每条消息都检索；关闭：只用模型知识。搜索使用你的 Key，通过你配置接口的 Search API 完成（官方为 DeepSeek Search API）。</p>' +
      '</div>' +
      '<div class="form-section"><h3>' + icon('refresh', 'xs') + '自动刷新</h3>' +
      '<input id="settings-auto-refresh" type="hidden" value="' + esc(s.autoRefresh) + '">' +
      segmentHtml('settings-auto-refresh', s.autoRefresh, MF.AUTO_REFRESH_OPTIONS) +
      '<p class="form-note">页面在前台时按间隔软刷新，更新日期、状态与训练计划；不会打断正在输入、生成中的对话或训练计时。切回页面时如果已超过间隔，也会立即刷新一次。</p>' +
      '<div class="settings-actions"><button type="button" class="btn btn-sm" data-action="refresh-now">' +
      icon('refresh', 'xs') + '立即刷新</button><span class="muted" style="font-size:8px;color:var(--dim)">只刷新当前页面数据</span></div>' +
      '</div>' +
      '<div class="privacy-note">' + icon('lock', 'sm') +
      '<span>API Key 与身体档案保存在当前浏览器的 localStorage。对话与检索请求会从浏览器直接发送到你填写的接口。仅在自己信任的设备上使用。' +
      '<br>请使用 HTTPS 接口；自定义接口需要允许跨域（CORS）。清除站点数据会同时清除这些内容。</span></div>' +
      '</form>';
    html +=
      '<div class="sheet-foot"><button type="button" class="btn" data-action="close-sheet">取消</button>' +
      '<button type="submit" form="settings-form" class="btn btn-primary">保存设置</button></div>';
    openSheet('settings', html);
  }

  function saveSettingsForm() {
    var key = el('settings-key').value.trim();
    var base = normalizeBaseUrl(el('settings-base').value);
    var model = el('settings-model').value.trim() || 'deepseek-chat';
    var searchMode = el('settings-search-mode').value;
    var autoRefresh = el('settings-auto-refresh').value;
    if (!/^https:\/\//i.test(base)) {
      toast('网页版仅支持 HTTPS 的 Base URL', 'error');
      return;
    }
    state.settings = MF.normalizeSettings({
      apiKey: key,
      baseUrl: base,
      model: model,
      searchMode: searchMode,
      autoRefresh: autoRefresh
    });
    persist();
    startAutoRefresh();
    closeSheet();
    render();
    toast(key ? 'AI 连接已保存' : '设置已保存', key ? 'success' : 'brand');
  }

  function quickConnect() {
    var input = el('quick-key');
    var error = el('quick-error');
    if (!input) return;
    var key = input.value.trim();
    if (!key) {
      if (error) {
        error.style.display = 'flex';
        error.innerHTML = icon('alert', 'xs') + '<span>请填写 API Key。</span>';
      }
      return;
    }
    var base = normalizeBaseUrl(state.settings.baseUrl);
    if (!/^https:\/\//i.test(base)) {
      if (error) {
        error.style.display = 'flex';
        error.innerHTML = icon('alert', 'xs') + '<span>当前 Base URL 不是 HTTPS，请先到高级设置修改。</span>';
      }
      return;
    }
    state.settings = MF.normalizeSettings({
      apiKey: key,
      baseUrl: base,
      model: state.settings.model,
      searchMode: state.settings.searchMode,
      autoRefresh: state.settings.autoRefresh
    });
    persist();
    render({ resetScroll: true });
    toast('API Key 已保存，可以开始对话了', 'success');
  }

  async function testConnection() {
    var keyInput = el('settings-key');
    var baseInput = el('settings-base');
    var status = el('test-status');
    var button = el('test-btn');
    if (!keyInput || !baseInput || !status) return;
    var key = keyInput.value.trim();
    var base = normalizeBaseUrl(baseInput.value);
    if (!key) {
      status.className = 'test-status bad';
      status.textContent = '请先填写 API Key。';
      return;
    }
    if (!/^https:\/\//i.test(base)) {
      status.className = 'test-status bad';
      status.textContent = '网页版仅支持 HTTPS 的 Base URL。';
      return;
    }
    status.className = 'test-status';
    status.textContent = '正在请求模型列表…';
    if (button) button.disabled = true;
    try {
      var response = await nativeHttp(
        'GET',
        modelsEndpoint(base),
        { authorization: 'Bearer ' + key, accept: 'application/json' },
        null,
        30000
      );
      if (response.status === 200) {
        var data = parseJsonBody(response.body);
        var count = data && Array.isArray(data.data) ? data.data.length : 0;
        status.className = 'test-status ok';
        status.textContent = '连接成功' + (count ? '，可用模型 ' + count + ' 个。' : '。');
      } else {
        status.className = 'test-status bad';
        status.textContent = apiErrorMessage(response.status, response.body);
      }
    } catch (error) {
      status.className = 'test-status bad';
      status.textContent = String(error && error.message ? error.message : error);
    } finally {
      if (button) button.disabled = false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Profile sheet                                                    */
  /* ---------------------------------------------------------------- */

  function openProfileSheet() {
    var p = state.profile;
    var goalItems = Object.keys(MF.GOALS).map(function (key) {
      return {
        value: key,
        label: MF.GOALS[key].label,
        desc: MF.GOALS[key].desc,
        icon: MF.GOALS[key].icon
      };
    });
    var html = sheetHeadHtml('身体档案', '数据越贴近真实，状态评估与训练计划越可靠。');
    html +=
      '<form id="profile-form" class="sheet-body">' +
      '<div class="form-section"><h3>' + icon('user', 'xs') + '基础资料</h3>' +
      '<div class="form-grid">' +
      '<input id="pf-sex" type="hidden" value="' + esc(p.sex) + '">' +
      '<div class="field full"><label>性别</label>' +
      segmentHtml('pf-sex', p.sex, [{ value: 'male', label: '男' }, { value: 'female', label: '女' }]) +
      '</div>' +
      fieldHtml('年龄', '岁', numberInput('pf-age', p.age, { min: 12, max: 90 })) +
      fieldHtml('身高', 'cm', numberInput('pf-height', p.heightCm, { min: 120, max: 230 })) +
      fieldHtml('体重', 'kg', numberInput('pf-weight', p.weightKg, { min: 30, max: 250, step: 0.1 })) +
      fieldHtml('腰围', '选填 · cm', numberInput('pf-waist', p.waistCm, { min: 0, max: 200, step: 0.1, blankZero: true })) +
      '</div></div>' +
      '<div class="form-section"><h3>' + icon('battery', 'xs') + '恢复与状态</h3>' +
      '<div class="form-grid">' +
      fieldHtml('静息心率', 'bpm', numberInput('pf-rhr', p.restingHr, { min: 35, max: 150 })) +
      fieldHtml('睡眠时长', '小时', numberInput('pf-sleep', p.sleepHours, { min: 0, max: 14, step: 0.5 })) +
      fieldHtml('收缩压', '选填 · mmHg', numberInput('pf-bpsys', p.bpSys, { min: 0, max: 250, blankZero: true })) +
      fieldHtml('舒张压', '选填 · mmHg', numberInput('pf-bpdia', p.bpDia, { min: 0, max: 180, blankZero: true })) +
      fieldHtml('每日步数', '步', numberInput('pf-steps', p.steps, { min: 0, max: 50000, step: 500 }), true) +
      '</div>' +
      '<div class="form-grid" style="margin-top:10px">' +
      '<div class="field full">' +
      '<div class="form-grid" style="gap:12px">' +
      '<div class="range-field"><div class="range-head"><span>睡眠质量</span><strong id="pf-quality-out">' +
      p.sleepQuality + '/5</strong></div><input type="range" min="1" max="5" step="1" value="' +
      p.sleepQuality + '" data-range-output="pf-quality-out" data-suffix="/5"><div class="range-scale">' +
      '<span>很差</span><span>一般</span><span>很好</span></div></div>' +
      '<div class="range-field"><div class="range-head"><span>压力水平</span><strong id="pf-stress-out">' +
      p.stress + '/5</strong></div><input type="range" min="1" max="5" step="1" value="' +
      p.stress + '" data-range-output="pf-stress-out" data-suffix="/5"><div class="range-scale">' +
      '<span>放松</span><span>适中</span><span>很高</span></div></div>' +
      '<div class="range-field" style="grid-column:1/-1"><div class="range-head"><span>肌肉酸痛</span><strong id="pf-sore-out">' +
      p.soreness + '/5</strong></div><input type="range" min="1" max="5" step="1" value="' +
      p.soreness + '" data-range-output="pf-sore-out" data-suffix="/5"><div class="range-scale">' +
      '<span>无</span><span>轻微</span><span>明显</span></div></div>' +
      '</div></div></div></div>' +
      '<div class="form-section"><h3>' + icon('target', 'xs') + '训练偏好</h3>' +
      '<div class="field full" style="margin-bottom:7px"><label>当前目标</label>' +
      '<input id="pf-goal" type="hidden" value="' + esc(p.goal) + '">' +
      choiceHtml('pf-goal', p.goal, goalItems) + '</div>' +
      '<div class="form-grid">' +
      '<div class="field full"><label>训练经验</label>' +
      '<input id="pf-experience" type="hidden" value="' + esc(p.experience) + '">' +
      segmentHtml('pf-experience', p.experience, Object.keys(MF.EXPERIENCE).map(function (key) {
        return { value: key, label: MF.EXPERIENCE[key].label };
      })) + '</div>' +
      fieldHtml('每周训练天数', '天',
        '<select id="pf-days" class="select">' + [1, 2, 3, 4, 5, 6, 7].map(function (n) {
          return '<option value="' + n + '"' + (p.daysPerWeek === n ? ' selected' : '') + '>' + n + ' 天</option>';
        }).join('') + '</select>') +
      fieldHtml('单次训练时长', '分钟',
        '<select id="pf-minutes" class="select">' + [15, 20, 30, 45, 60, 75, 90, 120].map(function (n) {
          return '<option value="' + n + '"' + (p.sessionMinutes === n ? ' selected' : '') + '>' + n + ' 分钟</option>';
        }).join('') + '</select>') +
      fieldHtml('器械条件', '训练动作会适配',
        '<select id="pf-equipment" class="select">' + Object.keys(MF.EQUIPMENT).map(function (key) {
          return '<option value="' + key + '"' + (p.equipment === key ? ' selected' : '') + '>' +
            esc(MF.EQUIPMENT[key].label) + '</option>';
        }).join('') + '</select>') +
      fieldHtml('伤病或限制', '选填',
        '<textarea id="pf-limitations" class="textarea" maxlength="300" placeholder="例如：左膝半月板旧伤，避免跳跃；右肩偶尔不适。">' +
        esc(p.limitations) + '</textarea>', true) +
      '</div>' +
      '<div id="profile-error" class="form-error" style="display:none"></div>' +
      '<div style="margin-top:10px"><label class="check-row"><input id="pf-regenerate" type="checkbox" checked>' +
      '保存后重排本周计划（会清空本周完成记录）</label></div>' +
      '<p class="form-note">BMI 与基础代谢是估算值；状态分只用于安排训练强度，不能替代体检。</p>' +
      '</div>' +
      '</form>';
    html +=
      '<div class="sheet-foot"><button type="button" class="btn" data-action="close-sheet">取消</button>' +
      '<button type="submit" form="profile-form" class="btn btn-primary">保存档案</button></div>';
    openSheet('profile', html);
  }

  function rangeValue(outputId, fallback) {
    var input = document.querySelector('input[data-range-output="' + outputId + '"]');
    if (!input) return fallback;
    var value = Number(input.value);
    return isFinite(value) ? value : fallback;
  }

  function saveProfileForm() {
    var error = el('profile-error');
    function bad(message) {
      if (error) {
        error.style.display = 'flex';
        error.innerHTML = icon('alert', 'xs') + '<span>' + esc(message) + '</span>';
      }
      return;
    }
    var draft = {
      sex: el('pf-sex').value,
      age: el('pf-age').value,
      heightCm: el('pf-height').value,
      weightKg: el('pf-weight').value,
      waistCm: el('pf-waist').value,
      restingHr: el('pf-rhr').value,
      sleepHours: el('pf-sleep').value,
      bpSys: el('pf-bpsys').value,
      bpDia: el('pf-bpdia').value,
      steps: el('pf-steps').value,
      sleepQuality: rangeValue('pf-quality-out', 3),
      stress: rangeValue('pf-stress-out', 2),
      soreness: rangeValue('pf-sore-out', 2),
      goal: el('pf-goal').value,
      experience: el('pf-experience').value,
      daysPerWeek: el('pf-days').value,
      sessionMinutes: el('pf-minutes').value,
      equipment: el('pf-equipment').value,
      limitations: el('pf-limitations').value,
      onboarded: true
    };
    var checks = [
      ['age', '年龄', 12, 90],
      ['heightCm', '身高', 120, 230],
      ['weightKg', '体重', 30, 250],
      ['restingHr', '静息心率', 35, 150],
      ['sleepHours', '睡眠时长', 0, 14],
      ['steps', '每日步数', 0, 50000]
    ];
    for (var i = 0; i < checks.length; i += 1) {
      var value = Number(draft[checks[i][0]]);
      if (!isFinite(value) || value < checks[i][2] || value > checks[i][3]) {
        bad('请填写有效的' + checks[i][1] + '（' + checks[i][2] + '–' + checks[i][3] + '）。');
        return;
      }
    }
    if (draft.waistCm && (Number(draft.waistCm) < 40 || Number(draft.waistCm) > 200)) {
      bad('请填写有效的腰围（40–200 cm）。');
      return;
    }
    if (draft.bpSys && draft.bpDia) {
      if (Number(draft.bpSys) < 70 || Number(draft.bpSys) > 250 ||
          Number(draft.bpDia) < 40 || Number(draft.bpDia) > 150) {
        bad('请填写有效的血压数值。');
        return;
      }
    } else if (draft.bpSys || draft.bpDia) {
      bad('血压需要同时填写收缩压和舒张压，或都留空。');
      return;
    }

    var profile = MF.normalizeProfile(draft);
    var regenerate = el('pf-regenerate') ? el('pf-regenerate').checked : true;
    state.profile = profile;
    if (regenerate) {
      var a = MF.computeAssessment(profile);
      state.plan = MF.generateWeek(profile, a, { today: today() });
      state.logs = {};
    }
    ui.selectedDate = today();
    ui.today = today();
    persist();
    closeSheet();
    render({ resetScroll: true });
    toast(regenerate ? '档案已保存，本周计划已重排' : '档案已保存，身体评估已更新', 'success');
  }

  /* ---------------------------------------------------------------- */
  /* Day sheet                                                        */
  /* ---------------------------------------------------------------- */

  function openDaySheet(date) {
    var day = getDay(date);
    ui.selectedDate = date;
    var a = assessment();
    var total = day.exercises.length;
    var allDone = isDayDone(day);
    var html = sheetHeadHtml(
      MF.formatMonthDay(day.date) + ' · ' + MF.WEEKDAYS[MF.weekdayIndex(day.date)],
      '查看训练细节，或让教练直接调整。'
    );
    html += '<div class="sheet-body">';
    html +=
      '<div class="day-sheet-head"><h3>' + esc(day.type === 'rest' ? '完全休息' : day.title) + '</h3>' +
      '<div class="day-sheet-meta">' +
      '<span class="pill">' + icon('clock', 'xs') + (day.durationMin ? day.durationMin + ' 分钟' : '休息') + '</span>' +
      '<span class="pill">' + icon('flame', 'xs') + '强度 ' + esc(day.intensity) + '</span>' +
      '<span class="pill">' + icon('target', 'xs') + esc(day.focus) + '</span>' +
      (day.source === 'ai' ? '<span class="pill brand">' + icon('spark', 'xs') + 'AI</span>' : '') +
      '</div></div>';
    html += planCardHtml(day, { interactive: false, showActions: false });
    html += '</div>';
    html +=
      '<div class="sheet-foot"><button type="button" class="btn" data-action="adjust-plan" data-date="' +
      day.date + '">' + icon('spark', 'sm') + '让 AI 调整</button>' +
      (total
        ? '<button type="button" class="btn btn-primary" data-action="start-workout" data-date="' +
          day.date + '">' + icon('play', 'sm') + (allDone ? '复习训练' : '开始训练') + '</button>'
        : '<button type="button" class="btn btn-primary" data-action="close-sheet">知道了</button>') +
      '</div>';
    openSheet('day', html);
    render();
  }

  /* ---------------------------------------------------------------- */
  /* Chat and DeepSeek calls                                          */
  /* ---------------------------------------------------------------- */

  function chatHistory() {
    return state.chat
      .filter(function (message) {
        return !message.error && !message.local && message.content;
      })
      .slice(-10)
      .map(function (message) {
        return { role: message.role, content: message.content };
      });
  }

  async function doWebSearch(text) {
    var key = state.settings.apiKey;
    if (!key) throw new Error('尚未配置 API Key');
    var query = MF.buildSearchQuery(text);
    var body = {
      query: query,
      count: 5,
      need_content: false,
      ori_question: text.replace(/\s+/g, ' ').slice(0, 128)
    };
    var response;
    try {
      response = await nativeHttp(
        'POST',
        searchEndpoint(state.settings.baseUrl),
        {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: 'Bearer ' + key
        },
        body,
        45000
      );
    } catch (error) {
      throw new Error('联网搜索请求失败：' + String(error && error.message ? error.message : error));
    }

    if (response.status !== 200) {
      if (response.status === 401 || response.status === 403) {
        throw new Error('联网搜索鉴权失败：请检查 API Key，或确认该 Key 已开通 Search API。');
      }
      throw new Error(apiErrorMessage(response.status, response.body));
    }

    var data = parseJsonBody(response.body);
    if (!data || !Array.isArray(data.results)) {
      throw new Error('联网搜索返回了无法解析的结果');
    }
    return {
      used: true,
      sources: MF.formatSearchSources(data.results),
      error: null,
      query: query
    };
  }

  async function callModel(settings, system, userPrompt) {
    var endpoint = chatEndpoint(settings.baseUrl);
    var payload = {
      model: settings.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.6,
      max_tokens: 4096,
      response_format: { type: 'json_object' },
      stream: false
    };
    var headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: 'Bearer ' + settings.apiKey
    };

    var response = await nativeHttp('POST', endpoint, headers, payload, 120000);
    if (response.status === 400 && /response_format|json_object|json mode/i.test(response.body)) {
      delete payload.response_format;
      response = await nativeHttp('POST', endpoint, headers, payload, 120000);
    }
    if (response.status !== 200) {
      throw new Error(apiErrorMessage(response.status, response.body));
    }

    var data = parseJsonBody(response.body);
    var content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';
    if (Array.isArray(content)) {
      content = content.map(function (part) {
        return part && part.text ? part.text : '';
      }).join('');
    }
    if (!content || typeof content !== 'string') {
      throw new Error('模型没有返回可解析的内容，请稍后重试或换一个模型');
    }
    return { content: content, model: 'DeepSeek · ' + settings.model };
  }

  async function sendMessage(textOverride) {
    if (loading) return;
    var text = String(textOverride === undefined || textOverride === null ? ui.chatDraft : textOverride).trim();
    if (!text) return;
    if (!state.settings.apiKey) {
      openSettingsSheet();
      toast('先填写 DeepSeek API Key，再开始对话', 'warn');
      return;
    }

    var history = chatHistory();
    state.chat.push({
      id: MF.uid('user'),
      role: 'user',
      content: text,
      at: Date.now()
    });
    ui.chatDraft = '';
    var seq = ++chatSeq;
    loading = true;
    loadingPhase = MF.shouldSearch(text, state.settings.searchMode) ? 'search' : 'answer';
    persist();
    render({ resetScroll: true });
    scrollChatBottom();

    var search = { used: false, sources: [], error: null, query: '' };
    try {
      if (MF.shouldSearch(text, state.settings.searchMode)) {
        try {
          search = await doWebSearch(text);
        } catch (error) {
          search = {
            used: false,
            sources: [],
            error: MF.safeText(String(error && error.message ? error.message : error), 300),
            query: MF.buildSearchQuery(text)
          };
        }
        if (seq !== chatSeq) return;
        loadingPhase = 'answer';
        render();
        scrollChatBottom();
      }

      var a = assessment();
      var system = MF.buildChatSystemPrompt(state.profile, a, state.plan, today(), search);
      var userPrompt = MF.buildChatUserPrompt(history, text);
      var result = await callModel(state.settings, system, userPrompt);
      if (seq !== chatSeq) return;

      var parsed = MF.parseModelOutput(result.content, state.plan.weekStart);
      var nextProfile = MF.mergeProfileUpdates(state.profile, parsed.profile_updates);
      var planResult = MF.applyPlanUpdates(state.plan, parsed.plan_updates, state.plan.weekStart);
      state.profile = nextProfile;
      state.plan = planResult.plan;

      var planUpdateText = '';
      if (planResult.applied.length) {
        planUpdateText = '已更新 ' + MF.planUpdateSummary(planResult.applied, planResult.plan);
      } else if (Array.isArray(parsed.plan_updates) && parsed.plan_updates.length) {
        planUpdateText = '教练给出了计划建议，但调整日期不在本周，未自动应用。';
      } else if (Object.keys(parsed.profile_updates).length) {
        planUpdateText = '已同步训练偏好到身体档案。';
      }

      state.chat.push({
        id: MF.uid('assistant'),
        role: 'assistant',
        content: parsed.reply,
        at: Date.now(),
        model: result.model,
        searchUsed: Boolean(search.used),
        searchError: search.error || '',
        sources: search.sources || [],
        planUpdateDates: planResult.applied,
        planUpdateText: planUpdateText
      });
      loading = false;
      loadingPhase = '';
      persist();
      render({ resetScroll: true });
      scrollChatBottom();

      if (planResult.applied.length) {
        toast('教练已更新训练计划', 'success');
      } else if (Object.keys(parsed.profile_updates).length) {
        toast('身体档案已同步', 'success');
      }
    } catch (error) {
      if (seq !== chatSeq) return;
      loading = false;
      loadingPhase = '';
      var message = String(error && error.message ? error.message : error);
      state.chat.push({
        id: MF.uid('error'),
        role: 'assistant',
        content: '连接失败：' + message,
        at: Date.now(),
        error: true,
        retryText: text
      });
      persist();
      render({ resetScroll: true });
      scrollChatBottom();
      toast('AI 教练暂时没有回应', 'error');
    }
  }

  function stopResponse() {
    if (!loading) return;
    chatSeq += 1;
    Array.prototype.forEach.call(Object.keys(pendingNative), function (id) {
      try {
        if (window.NativeBridge && window.NativeBridge.cancelRequest) {
          window.NativeBridge.cancelRequest(id);
        }
      } catch (error) {
        // ignore
      }
    });
    loading = false;
    loadingPhase = '';
    state.chat.push({
      id: MF.uid('stop'),
      role: 'assistant',
      content: '已停止本次回复。',
      at: Date.now(),
      local: true
    });
    persist();
    render({ resetScroll: true });
    scrollChatBottom();
    toast('已停止本次回复', 'info');
  }

  function retryMessage(id) {
    for (var i = 0; i < state.chat.length; i += 1) {
      if (state.chat[i].id === id && state.chat[i].retryText) {
        sendMessage(state.chat[i].retryText);
        return;
      }
    }
  }

  function cycleSearch() {
    var index = MF.SEARCH_CYCLE.indexOf(state.settings.searchMode);
    var next = MF.SEARCH_CYCLE[(index + 1) % MF.SEARCH_CYCLE.length];
    state.settings.searchMode = next;
    persist();
    render();
    toast('联网搜索：' + MF.SEARCH_MODES[next].label, 'info');
  }

  /* ---------------------------------------------------------------- */
  /* Exercise state / workout                                         */
  /* ---------------------------------------------------------------- */

  function setExerciseDone(date, id, value) {
    var log = state.logs[date] || { done: {} };
    var done = Object.assign({}, log.done);
    if (value) done[id] = true;
    else delete done[id];
    state.logs[date] = { done: done, updatedAt: Date.now() };
  }

  function toggleExercise(date, id) {
    var day = getDay(date);
    var wasDone = Boolean(doneFor(date)[id]);
    var beforeAll = isDayDone(day);
    setExerciseDone(date, id, !wasDone);
    persist();
    if (workout) {
      renderWorkout();
      if (!beforeAll && isDayDone(day)) toast('训练完成，做得很好', 'success');
    } else {
      render();
      if (!beforeAll && isDayDone(day)) toast('训练完成，做得很好', 'success');
    }
  }

  function startWorkout(date) {
    var day = getDay(date);
    closeSheet();
    if (!day || day.exercises.length === 0) {
      toast('这天是恢复日，散步与拉伸就很好', 'info');
      openDaySheet(date);
      return;
    }
    openWorkout(day);
  }

  function openWorkout(day) {
    if (workout) closeWorkout();
    var map = doneFor(day.date);
    var first = 0;
    for (var i = 0; i < day.exercises.length; i += 1) {
      if (!map[day.exercises[i].id]) {
        first = i;
        break;
      }
    }
    workout = {
      day: day,
      startedAt: Date.now(),
      elapsed: 0,
      current: first,
      timer: null,
      rest: null,
      restTimer: null
    };
    renderWorkout();
    workout.timer = setInterval(function () {
      if (!workout) return;
      workout.elapsed = Math.floor((Date.now() - workout.startedAt) / 1000);
      var timerEl = el('workout-timer');
      if (timerEl) timerEl.textContent = MF.formatClock(workout.elapsed);
    }, 1000);
  }

  function closeWorkout() {
    if (workout && workout.timer) clearInterval(workout.timer);
    if (workout && workout.restTimer) clearInterval(workout.restTimer);
    workout = null;
    var root = el('workout-root');
    if (root) root.innerHTML = '';
    render();
  }

  function renderWorkout() {
    if (!workout) return;
    var day = workout.day;
    var map = doneFor(day.date);
    var total = day.exercises.length;
    var count = day.exercises.filter(function (exercise) {
      return map[exercise.id];
    }).length;
    var allDone = total > 0 && count === total;
    if (workout.current < 0) workout.current = 0;
    if (workout.current >= total) workout.current = Math.max(0, total - 1);
    var current = day.exercises[workout.current];
    var percent = total ? Math.round((count / total) * 100) : 0;
    var root = el('workout-root');
    if (!root) return;

    var html =
      '<div class="workout-overlay"><div class="workout-card" role="dialog" aria-modal="true" aria-label="训练模式">' +
      '<div class="workout-head"><div><span class="workout-live"><i></i>' +
      (allDone ? '训练完成' : '训练进行中') + '</span>' +
      '<h2>' + esc(day.title) + '</h2><p>' + esc(day.focus) + ' · ' + esc(MF.formatMonthDay(day.date)) + '</p></div>' +
      '<div class="workout-head-right"><div class="workout-clock"><span>总用时</span>' +
      '<div class="workout-timer" id="workout-timer">' + MF.formatClock(workout.elapsed) + '</div></div>' +
      '<button type="button" class="icon-btn" data-action="workout-close" aria-label="结束训练">' +
      icon('close', 'sm') + '</button></div></div>';

    if (allDone) {
      html +=
        '<div class="workout-done"><div class="big-check">' + icon('check') + '</div>' +
        '<h3>今天的训练完成了</h3><p>用时 ' + MF.formatClock(workout.elapsed) + '，完成 ' + count +
        ' 个动作。补水和拉伸别忘了。</p>' +
        '<button type="button" class="btn btn-primary" data-action="workout-close">收下这份成就感</button></div>';
    } else if (workout.rest) {
      html += restTimerHtml();
    } else {
      html +=
        '<div class="workout-body">' +
        '<div class="workout-progress"><div class="progress"><i style="width:' + percent + '%"></i></div><span>' +
        count + '/' + total + '</span></div>' +
        '<div class="current-ex"><span class="current-step">动作 ' + (workout.current + 1) + ' / ' + total +
        '</span><div class="current-name">' + esc(current.name) + '</div>' +
        '<div class="current-scheme"><strong>' + current.sets + ' 组</strong><span>×</span><strong>' +
        esc(current.reps) + '</strong>' +
        (current.restSec
          ? '<button type="button" class="current-rest" data-action="workout-rest">' +
            icon('clock', 'xs') + '休息 ' + current.restSec + 's · 计时</button>'
          : '') +
        '</div>' +
        (current.note ? '<p class="current-note">' + esc(current.note) + '</p>' : '') +
        '<div class="current-actions"><button type="button" class="btn" data-action="workout-prev"' +
        (workout.current === 0 ? ' disabled' : '') + '>' + icon('back', 'sm') + '上一项</button>' +
        '<button type="button" class="btn btn-primary" data-action="workout-complete">' +
        icon(map[current.id] ? 'chevron' : 'check', 'sm') +
        (map[current.id] ? '下一项' : '完成本项') + '</button></div></div>' +
        '<div class="workout-list">';
      day.exercises.forEach(function (exercise, index) {
        var done = Boolean(map[exercise.id]);
        html +=
          '<button type="button" class="workout-item ' + (index === workout.current ? 'current ' : '') +
          (done ? 'done ' : '') + '" data-action="workout-select" data-index="' + index + '">' +
          '<span class="check ' + (done ? 'done' : '') + '">' + (done ? icon('check') : '') + '</span>' +
          '<span class="w-name">' + esc(exercise.name) + '</span>' +
          '<span class="w-scheme">' + exercise.sets + ' × ' + esc(exercise.reps) + '</span></button>';
      });
      html += '</div></div>';
      html +=
        '<div class="workout-foot"><span>' + icon('info', 'xs') +
        '出现锐痛、胸闷或眩晕请立即停止</span>' +
        '<button type="button" class="btn btn-sm" data-action="workout-close">结束训练</button></div>';
    }
    html += '</div></div>';
    root.innerHTML = html;
  }

  function restTimerHtml() {
    var rest = workout.rest;
    var total = Math.max(1, rest.total);
    var remaining = Math.max(0, rest.remaining);
    var circumference = 2 * Math.PI * 68;
    var offset = circumference * (1 - remaining / total);
    var next = workout.day.exercises[rest.next] || workout.day.exercises[workout.current];
    var ended = remaining <= 0;
    var html =
      '<div class="workout-body rest-body"><div class="rest-view ' + (rest.running ? 'is-running' : '') + '">' +
      '<div class="rest-kicker"><span class="live-dot"></span>' +
      (ended ? '休息结束' : rest.running ? '休息计时中' : '计时已暂停') + '</div>' +
      '<div class="rest-ring">' +
      '<svg viewBox="0 0 160 160" aria-hidden="true">' +
      '<circle class="rest-track" cx="80" cy="80" r="68"></circle>' +
      '<circle class="rest-fill" id="rest-ring-fill" cx="80" cy="80" r="68" style="stroke-dasharray:' +
      circumference.toFixed(2) + ';stroke-dashoffset:' + offset.toFixed(2) + '"></circle></svg>' +
      '<div class="rest-time" id="rest-time">' + MF.formatClock(remaining) + '</div>' +
      '<span class="rest-unit">' + (ended ? '准备继续' : '剩余') + '</span></div>' +
      '<div class="rest-next">' +
      (next
        ? '<span>下一项</span><strong>' + esc(next.name) + '</strong><em>' +
          next.sets + ' 组 × ' + esc(next.reps) + '</em>'
        : '<span>休息一下</span><strong>调整呼吸</strong>') +
      '</div>' +
      '<div class="rest-actions">' +
      (ended
        ? '<button type="button" class="btn" data-action="rest-add">' + icon('plus', 'xs') + '+15 秒</button>' +
          '<button type="button" class="btn btn-primary" data-action="rest-skip">继续训练</button>'
        : '<button type="button" class="btn" data-action="rest-pause">' +
          icon(rest.running ? 'pause' : 'play', 'sm') + (rest.running ? '暂停' : '继续') + '</button>' +
          '<button type="button" class="btn" data-action="rest-add">+15 秒</button>' +
          '<button type="button" class="btn btn-primary" data-action="rest-skip">跳过休息</button>') +
      '</div>' +
      '<p class="rest-tip">' + (ended ? '准备好了就继续下一项。' : '深呼吸，放松肩颈，保持站立或慢走。') + '</p>' +
      '</div>' +
      '<div class="rest-foot"><button type="button" class="btn-text" data-action="workout-close">结束训练</button></div>' +
      '</div>';
    return html;
  }

  function updateRestDom() {
    if (!workout || !workout.rest) return;
    var rest = workout.rest;
    var time = el('rest-time');
    if (time) time.textContent = MF.formatClock(Math.max(0, rest.remaining));
    var fill = el('rest-ring-fill');
    if (fill) {
      var circumference = 2 * Math.PI * 68;
      fill.style.strokeDashoffset = (circumference * (1 - Math.max(0, rest.remaining) / Math.max(1, rest.total))).toFixed(2);
    }
  }

  function tickRest() {
    if (!workout || !workout.rest || !workout.rest.running) return;
    var rest = workout.rest;
    var remaining = Math.max(0, Math.ceil((rest.endAt - Date.now()) / 1000));
    if (remaining === rest.remaining) return;
    rest.remaining = remaining;
    updateRestDom();
    if (remaining <= 0) finishRest();
  }

  function finishRest() {
    if (!workout || !workout.rest) return;
    if (workout.restTimer) clearInterval(workout.restTimer);
    workout.restTimer = null;
    workout.rest.running = false;
    workout.rest.remaining = 0;
    renderWorkout();
    if (navigator.vibrate) {
      try { navigator.vibrate([120, 70, 120]); } catch (error) {}
    }
  }

  function startRestTimer(seconds, nextIndex) {
    if (!workout) return;
    var total = Math.max(10, Math.min(300, Math.round(Number(seconds) || 45)));
    if (workout.restTimer) clearInterval(workout.restTimer);
    if (nextIndex !== undefined && nextIndex !== null) workout.current = nextIndex;
    workout.rest = {
      total: total,
      remaining: total,
      running: true,
      endAt: Date.now() + total * 1000,
      next: workout.current
    };
    renderWorkout();
    workout.restTimer = setInterval(tickRest, 250);
  }

  function toggleRestTimer() {
    if (!workout || !workout.rest) return;
    var rest = workout.rest;
    if (rest.running) {
      rest.remaining = Math.max(0, Math.ceil((rest.endAt - Date.now()) / 1000));
      rest.running = false;
      if (workout.restTimer) clearInterval(workout.restTimer);
      workout.restTimer = null;
      renderWorkout();
      return;
    }
    if (rest.remaining <= 0) return;
    rest.running = true;
    rest.endAt = Date.now() + rest.remaining * 1000;
    if (workout.restTimer) clearInterval(workout.restTimer);
    workout.restTimer = setInterval(tickRest, 250);
    renderWorkout();
  }

  function addRestTime() {
    if (!workout || !workout.rest) return;
    var rest = workout.rest;
    rest.total += 15;
    rest.remaining += 15;
    if (rest.running) rest.endAt += 15000;
    if (!rest.running) {
      rest.running = true;
      rest.endAt = Date.now() + rest.remaining * 1000;
      if (workout.restTimer) clearInterval(workout.restTimer);
      workout.restTimer = setInterval(tickRest, 250);
    }
    renderWorkout();
  }

  function skipRest() {
    if (!workout) return;
    if (workout.restTimer) clearInterval(workout.restTimer);
    workout.restTimer = null;
    workout.rest = null;
    renderWorkout();
  }

  function workoutCompleteCurrent() {
    if (!workout) return;
    var day = workout.day;
    var current = day.exercises[workout.current];
    if (!current) return;
    var beforeAll = isDayDone(day);
    var map = doneFor(day.date);
    var wasDone = Boolean(map[current.id]);
    if (!wasDone) {
      setExerciseDone(day.date, current.id, true);
      persist();
    }
    var next = -1;
    var updated = doneFor(day.date);
    for (var i = workout.current + 1; i < day.exercises.length; i += 1) {
      if (!updated[day.exercises[i].id]) {
        next = i;
        break;
      }
    }
    if (next < 0) {
      for (var j = 0; j < day.exercises.length; j += 1) {
        if (!updated[day.exercises[j].id]) {
          next = j;
          break;
        }
      }
    }
    if (next >= 0) workout.current = next;
    var nowAll = isDayDone(day);
    if (!wasDone && !nowAll && current.restSec) {
      startRestTimer(current.restSec);
    } else {
      renderWorkout();
    }
    if (!beforeAll && nowAll) toast('训练完成，做得很好', 'success');
  }

  function workoutSelect(index) {
    if (!workout) return;
    workout.current = Number(index) || 0;
    renderWorkout();
  }

  function workoutPrev() {
    if (!workout) return;
    workout.current = Math.max(0, workout.current - 1);
    renderWorkout();
  }

  /* ---------------------------------------------------------------- */
  /* Event wiring                                                     */
  /* ---------------------------------------------------------------- */

  function adjustPlan(date) {
    var day = getDay(date || ui.selectedDate);
    var label = day.date === today() ? '今天' : MF.formatMonthDay(day.date);
    var prompt = '请帮我调整' + label + '的训练计划（' + day.title + '）。我的想法：';
    goCoach(prompt);
    if (!state.settings.apiKey) toast('连接 DeepSeek 后就能让教练改计划', 'warn');
  }

  function aiReplan() {
    goCoach('请根据我最近的训练状态和身体指标，重新安排本周训练计划，并说明调整理由。');
  }

  function aiAssess() {
    goCoach('请根据我的身体指标和本周计划，详细评估我的身体状态，并给出接下来一周的训练与恢复建议。');
  }

  function viewPlanDate(date) {
    if (!date) return;
    var exists = state.plan.days.some(function (day) {
      return day.date === date;
    });
    if (!exists) {
      toast('这条计划已不在本周', 'info');
      return;
    }
    closeSheet();
    ui.tab = 'today';
    ui.selectedDate = date;
    render({ resetScroll: true });
    setTimeout(scrollToPlan, 60);
  }

  function handleAction(element, event) {
    var action = element.getAttribute('data-action');
    var date = element.getAttribute('data-date');
    switch (action) {
      case 'tab':
        setTab(element.getAttribute('data-tab'));
        break;
      case 'go-coach':
        goCoach();
        break;
      case 'today':
        goToday();
        break;
      case 'select-day':
        selectDay(date);
        break;
      case 'open-day':
        openDaySheet(date);
        break;
      case 'toggle-ex':
        toggleExercise(date, element.getAttribute('data-id'));
        break;
      case 'start-workout':
        closeSheet();
        startWorkout(date);
        break;
      case 'adjust-plan':
        adjustPlan(date);
        break;
      case 'ai-replan':
        aiReplan();
        break;
      case 'ai-assess':
        aiAssess();
        break;
      case 'open-settings':
        closeSheet();
        openSettingsSheet();
        break;
      case 'open-profile':
        closeSheet();
        try {
          openProfileSheet();
        } catch (error) {
          if (window.console && console.error) console.error(error);
          toast('档案面板打开失败，请刷新页面后重试', 'error');
        }
        break;
      case 'refresh-now':
        if (softRefresh(true)) {
          toast('已刷新当前页面', 'success');
        } else {
          toast('当前正在操作，稍后再试', 'info');
        }
        break;
      case 'close-sheet':
        closeSheet();
        break;
      case 'view-plan-date':
        viewPlanDate(date);
        break;
      case 'cycle-search':
        cycleSearch();
        break;
      case 'suggestion':
        var suggestion = MF.SUGGESTIONS[Number(element.getAttribute('data-index'))];
        if (suggestion) sendMessage(suggestion);
        break;
      case 'send':
        sendMessage();
        break;
      case 'stop':
        stopResponse();
        break;
      case 'retry':
        retryMessage(element.getAttribute('data-id'));
        break;
      case 'pick-option':
        var target = el(element.getAttribute('data-target'));
        if (target) target.value = element.getAttribute('data-value');
        var group = element.parentElement;
        if (group) {
          Array.prototype.forEach.call(group.children, function (child) {
            if (child.tagName === 'BUTTON') child.classList.toggle('active', child === element);
          });
        }
        break;
      case 'toggle-secret':
        var secret = el(element.getAttribute('data-target'));
        if (secret) {
          var show = secret.type === 'password';
          secret.type = show ? 'text' : 'password';
          element.innerHTML = icon(show ? 'eye-off' : 'eye', 'sm');
        }
        break;
      case 'test-connection':
        testConnection();
        break;
      case 'workout-close':
        closeWorkout();
        break;
      case 'workout-complete':
        workoutCompleteCurrent();
        break;
      case 'workout-rest':
        startRestTimer(workout && workout.day.exercises[workout.current] ? workout.day.exercises[workout.current].restSec : 45);
        break;
      case 'rest-pause':
        toggleRestTimer();
        break;
      case 'rest-add':
        addRestTime();
        break;
      case 'rest-skip':
        skipRest();
        break;
      case 'workout-prev':
        workoutPrev();
        break;
      case 'workout-select':
        workoutSelect(element.getAttribute('data-index'));
        break;
      default:
        break;
    }
  }

  function wireEvents() {
    document.addEventListener('click', function (event) {
      if (event.target && event.target.classList && event.target.classList.contains('sheet-backdrop')) {
        closeSheet();
        return;
      }
      var element = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
      if (!element) return;
      event.preventDefault();
      handleAction(element, event);
    });

    document.addEventListener('submit', function (event) {
      var form = event.target;
      if (!form) return;
      if (form.id === 'settings-form') {
        event.preventDefault();
        saveSettingsForm();
      } else if (form.id === 'profile-form') {
        event.preventDefault();
        saveProfileForm();
      } else if (form.id === 'quick-connect-form') {
        event.preventDefault();
        quickConnect();
      }
    });

    document.addEventListener('input', function (event) {
      var target = event.target;
      if (!target) return;
      if (target.id === 'chat-input') {
        ui.chatDraft = target.value;
        target.style.height = 'auto';
        target.style.height = Math.min(110, target.scrollHeight || 42) + 'px';
        return;
      }
      if (target.matches && target.matches('input[data-range-output]')) {
        var output = el(target.getAttribute('data-range-output'));
        if (output) {
          output.textContent = target.value + (target.getAttribute('data-suffix') || '');
        }
      }
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        if (workout) {
          closeWorkout();
          return;
        }
        if (ui.sheet) {
          closeSheet();
          return;
        }
      }
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.isComposing &&
        event.target &&
        event.target.id === 'chat-input'
      ) {
        event.preventDefault();
        sendMessage();
      }
    });

    window.__handleBack = function () {
      if (workout) {
        closeWorkout();
        return true;
      }
      if (ui.sheet) {
        closeSheet();
        return true;
      }
      if (ui.tab !== 'today') {
        setTab('today');
        return true;
      }
      return false;
    };

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        checkDayRollover();
        var interval = autoRefreshMs();
        if (interval && Date.now() - lastAutoRefreshAt >= interval) softRefresh(false);
      }
    });

    window.addEventListener('resize', function () {
      if (ui.tab === 'coach') {
        setTimeout(scrollChatBottom, 80);
      }
    });
  }

  function checkDayRollover() {
    var current = today();
    if (current === ui.today) return;
    var previous = ui.today;
    ui.today = current;
    if (ui.selectedDate === previous) ui.selectedDate = current;
    if (state.plan.weekStart !== MF.startOfWeekISO(current)) {
      var a = MF.computeAssessment(state.profile);
      state.plan = MF.generateWeek(state.profile, a, { today: current });
      if (!state.plan.days.some(function (day) { return day.date === ui.selectedDate; })) {
        ui.selectedDate = current;
      }
      persist();
      render({ resetScroll: true });
      toast('新的一周，训练计划已重排', 'success');
      return;
    }
    render();
  }

  function autoRefreshMs() {
    var minutes = Number(state && state.settings && state.settings.autoRefresh) || 0;
    return minutes > 0 ? minutes * 60000 : 0;
  }

  function startAutoRefresh() {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
    }
    lastAutoRefreshAt = Date.now();
    var interval = autoRefreshMs();
    if (!interval) return;
    autoRefreshTimer = setInterval(function () {
      if (document.hidden) return;
      softRefresh(false);
    }, interval);
  }

  function softRefresh(force) {
    if (!state || document.hidden) return false;
    if (workout || loading) return false;
    if (!force && ui.sheet) return false;
    if (!force && ui.tab === 'coach') return false;
    var active = document.activeElement;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return false;
    if (ui.tab === 'coach' && ui.chatDraft) return false;
    var beforeDate = ui.today;
    checkDayRollover();
    if (!workout && (force || !ui.sheet) && beforeDate === ui.today) render();
    lastAutoRefreshAt = Date.now();
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* Boot                                                             */
  /* ---------------------------------------------------------------- */

  function init() {
    try {
      state = loadState();
      ui.today = today();
      ui.selectedDate = state.plan.days.some(function (day) {
        return day.date === ui.today;
      })
        ? ui.today
        : state.plan.days[0].date;
      var hashTab = String(window.location.hash || '').replace('#', '');
      if (['today', 'plan', 'body', 'coach'].indexOf(hashTab) >= 0) {
        ui.tab = hashTab;
      }
      persist();
      wireEvents();
      render({ resetScroll: true });
      setTimeout(function () {
        var boot = el('boot');
        if (boot) boot.classList.add('is-hidden');
      }, 420);
      if (dayTimer) clearInterval(dayTimer);
      dayTimer = setInterval(checkDayRollover, 60000);
      startAutoRefresh();
    } catch (error) {
      showBootError(String(error && error.message ? error.message : error));
      if (window.console && console.error) console.error(error);
    }
  }

  init();
})();
