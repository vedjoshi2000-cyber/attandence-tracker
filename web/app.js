(() => {
  "use strict";

  const STORAGE_KEY = "presence_attendance_v1";
  const RING_CIRCUMFERENCE = 2 * Math.PI * 36; // r=36 -> 226.19467
  const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  const defaultState = () => ({
    settings: {
      globalAim: 75,
      alertThreshold: 75,
      notifications: false,
      postClassPrompts: true,
      theme: "light",
      geminiApiKey: "",
      geminiModel: "gemini-2.5-flash"
    },
    subjects: [],
    schedule: [],
    resolvedSlots: {},
    history: []
  });

  let state = defaultState();
  let activeFilter = "all";
  let searchQuery = "";
  let historyVisible = false;
  let serverSyncAvailable = false;
  let lastNotifiedIds = new Set();
  let notifiedSlotsToday = new Set();
  let nextSlotTimer = null;
  let testCheckinSlots = [];

  // DOM refs
  const $ = (id) => document.getElementById(id);

  function uid() {
    return "sub_" + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function todayDateKey() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function formatFriendlyDate() {
    return new Date().toLocaleDateString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric"
    });
  }

  // ---------- Attendance Math ----------

  function calcStats(attended, total, aim, alertThreshold) {
    if (!total || total <= 0) {
      return {
        pct: null,
        pctText: "—",
        status: "neutral",
        statusLabel: "No classes",
        insightHtml: "Mark your first class to see margin.",
        isCritical: false,
        isBelowAim: false
      };
    }

    const pct = (attended / total) * 100;
    const pctText = pct.toFixed(1).replace(/\.0$/, "") + "%";
    const r = aim / 100;

    const isCritical = pct <= alertThreshold + 1e-9;
    const isBelowAim = pct < aim - 1e-9;

    let status = "safe";
    let statusLabel = "Safe";
    if (isCritical) {
      status = "danger";
      statusLabel = pct < alertThreshold ? `Below ${alertThreshold}%` : `At ${alertThreshold}%`;
    } else if (isBelowAim) {
      status = "warn";
      statusLabel = `Below ${aim}%`;
    } else if (pct - aim <= 3) {
      status = "warn";
      statusLabel = "Tight margin";
    }

    let insightHtml = "";
    if (pct >= aim - 1e-9) {
      const canSkip = Math.max(0, Math.floor((attended - r * total + 1e-9) / r));
      if (canSkip > 0) {
        insightHtml = `Can miss <strong>${canSkip}</strong> ${canSkip === 1 ? "class" : "classes"} and stay ≥ ${aim}%`;
      } else {
        insightHtml = `On the edge — attend next class to stay ≥ ${aim}%`;
      }
    } else if (aim >= 100) {
      insightHtml = `Cannot reach 100% after an absence`;
    } else {
      const need = Math.max(1, Math.ceil((r * total - attended - 1e-9) / (1 - r)));
      insightHtml = `Attend next <strong>${need}</strong> ${need === 1 ? "class" : "classes"} in a row for ${aim}%`;
    }

    return {
      pct,
      pctText,
      status,
      statusLabel,
      insightHtml,
      isCritical,
      isBelowAim
    };
  }

  // ---------- Persistence ----------

  function loadLocalState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return mergeWithDefaults(parsed);
    } catch (_) {
      return null;
    }
  }

  function mergeWithDefaults(parsed) {
    const base = defaultState();
    return {
      settings: { ...base.settings, ...(parsed?.settings || {}) },
      subjects: Array.isArray(parsed?.subjects) ? parsed.subjects : [],
      schedule: Array.isArray(parsed?.schedule) ? parsed.schedule : [],
      resolvedSlots: parsed?.resolvedSlots && typeof parsed.resolvedSlots === "object" ? parsed.resolvedSlots : {},
      history: Array.isArray(parsed?.history) ? parsed.history : []
    };
  }

  async function initStorage() {
    const local = loadLocalState();
    if (local) state = local;

    // Try syncing from local Python server if served via http(s)
    if (window.location.protocol.startsWith("http")) {
      try {
        const res = await fetch("/api/state", { cache: "no-store" });
        if (res.ok) {
          serverSyncAvailable = true;
          const serverData = await res.json();
          if (serverData && Array.isArray(serverData.subjects)) {
            // Prefer whichever has subjects/recent updates if local was empty
            const serverHasData = serverData.subjects.length > 0 || serverData.history?.length > 0;
            const localHasData = state.subjects.length > 0 || state.history.length > 0;
            if (serverHasData || !localHasData) {
              state = mergeWithDefaults(serverData);
              localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
            } else {
              await pushToServer();
            }
          }
        }
      } catch (_) {
        serverSyncAvailable = false;
      }
    }

    updateStorageNote();
  }

  async function pushToServer() {
    if (!serverSyncAvailable) return;
    try {
      await fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(state)
      });
    } catch (_) {
      // Ignore transient network errors; localStorage already saved
    }
  }

  function syncNativeBridge() {
    const bridge = window.AndroidBridge;
    if (!bridge) return;
    try {
      bridge.syncSchedule?.(
        JSON.stringify({
          enabled: state.settings.postClassPrompts !== false,
          slots: state.schedule
        })
      );
    } catch (_) {
      // Ignore bridge errors in browser
    }
  }

  function consumeNativePendingActions() {
    const bridge = window.AndroidBridge;
    if (!bridge?.consumePendingActions) return;
    try {
      const raw = bridge.consumePendingActions();
      if (!raw) return;
      const list = JSON.parse(raw);
      if (!Array.isArray(list) || !list.length) return;
      for (const act of list) {
        if (act?.subjectId && act?.status) {
          handleCheckinResponse(act.slotId || "", act.subjectId, act.status);
        }
      }
    } catch (_) {
      // Ignore malformed bridge data
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    pushToServer();
    syncNativeBridge();
  }

  function updateStorageNote() {
    const el = $("storageModeNote");
    if (el) {
      if (window.AndroidBridge) {
        el.textContent = "Storage: Android Local App Storage + Native Alarms";
      } else {
        el.textContent = serverSyncAvailable
          ? "Storage: Browser + Local attendance_data.json synced"
          : "Storage: Browser LocalStorage (run server.py for disk sync)";
      }
    }
  }

  // ---------- Notifications & Alerts ----------

  function maybeSendDesktopAlert(subject, stats) {
    if (stats.isCritical && !lastNotifiedIds.has(subject.id)) {
      const title = `Attendance Alert: ${subject.name}`;
      const body = `${subject.name} is now at ${stats.pctText} (threshold ${state.settings.alertThreshold}%).`;
      if (window.AndroidBridge?.showAlertNotification) {
        lastNotifiedIds.add(subject.id);
        window.AndroidBridge.showAlertNotification(title, body);
        return;
      }
      if (!state.settings.notifications || !("Notification" in window)) return;
      if (Notification.permission !== "granted") return;
      lastNotifiedIds.add(subject.id);
      new Notification(title, { body });
    } else if (!stats.isCritical) {
      lastNotifiedIds.delete(subject.id);
    }
  }

  function renderAlertBanner() {
    const banner = $("alertBanner");
    const threshold = Number(state.settings.alertThreshold) || 75;
    const globalAim = Number(state.settings.globalAim) || 75;

    const critical = [];
    const belowAim = [];

    for (const s of state.subjects) {
      const aim = s.target || globalAim;
      const st = calcStats(s.attended, s.total, aim, threshold);
      if (st.pct === null) continue;
      if (st.isCritical) {
        critical.push({ subject: s, stats: st });
      } else if (st.isBelowAim) {
        belowAim.push({ subject: s, stats: st });
      }
    }

    if (!critical.length && !belowAim.length) {
      banner.className = "alert-banner hidden";
      banner.innerHTML = "";
      return;
    }

    const isDanger = critical.length > 0;
    const list = isDanger ? critical : belowAim;
    const names = list.map((x) => `${x.subject.name} (${x.stats.pctText})`).join(", ");

    banner.className = `alert-banner ${isDanger ? "" : "warn"}`;
    banner.innerHTML = `
      <div class="alert-banner-content">
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
          <line x1="12" y1="9" x2="12" y2="13"/>
          <line x1="12" y1="17" x2="12.01" y2="17"/>
        </svg>
        <div>
          <strong>${
            isDanger
              ? `${critical.length} ${critical.length === 1 ? "subject has" : "subjects have"} dropped to or below ${threshold}%`
              : `${belowAim.length} ${belowAim.length === 1 ? "subject is" : "subjects are"} below your ${globalAim}% aim`
          }</strong>
          <p>${escapeHtml(names)}</p>
        </div>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" id="filterRiskQuickBtn">Show at-risk</button>
    `;

    $("filterRiskQuickBtn")?.addEventListener("click", () => {
      setFilter("risk");
    });
  }

  // ---------- Core Actions ----------

  function markAttendance(subjectId, status, source = "manual") {
    const sub = state.subjects.find((s) => s.id === subjectId);
    if (!sub) return null;

    const prevAttended = sub.attended;
    const prevTotal = sub.total;

    if (status === "present") {
      sub.attended += 1;
      sub.total += 1;
    } else if (status === "absent") {
      sub.total += 1;
    } else if (status === "off") {
      // Cancelled / off class doesn't change attended or total
    } else {
      return null;
    }

    const entry = {
      id: "log_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      subjectId: sub.id,
      subjectName: sub.name,
      status,
      date: todayDateKey(),
      timestamp: new Date().toISOString(),
      source
    };

    state.history.unshift(entry);
    if (state.history.length > 500) state.history.length = 500;

    saveState();

    const aim = sub.target || state.settings.globalAim;
    const stats = calcStats(sub.attended, sub.total, aim, state.settings.alertThreshold);
    maybeSendDesktopAlert(sub, stats);

    render();

    const label = status === "present" ? "Present" : status === "absent" ? "Absent" : "Class Off";
    showToast(`${sub.name}: marked ${label}`, "Undo", () => {
      sub.attended = prevAttended;
      sub.total = prevTotal;
      state.history = state.history.filter((h) => h.id !== entry.id);
      saveState();
      render();
    });

    return { sub, stats, entry };
  }

  function revertHistoryEntry(entryId) {
    const idx = state.history.findIndex((h) => h.id === entryId);
    if (idx === -1) return;
    const entry = state.history[idx];
    const sub = state.subjects.find((s) => s.id === entry.subjectId);
    if (sub) {
      if (entry.status === "present") {
        sub.attended = Math.max(0, sub.attended - 1);
        sub.total = Math.max(0, sub.total - 1);
      } else if (entry.status === "absent") {
        sub.total = Math.max(0, sub.total - 1);
      }
      sub.attended = Math.min(sub.attended, sub.total);
    }
    state.history.splice(idx, 1);
    saveState();
    render();
    showToast(`Reverted ${entry.subjectName} (${entry.status})`);
  }

  function markAllToday(status = "present") {
    const todayDow = new Date().getDay();
    let targets = state.subjects.filter((s) => Array.isArray(s.days) && s.days.includes(todayDow));
    if (!targets.length) {
      targets = state.subjects;
    }
    if (!targets.length) {
      showToast("Add subjects first before marking attendance.");
      return 0;
    }

    const snapshots = targets.map((s) => ({ id: s.id, attended: s.attended, total: s.total }));
    const createdIds = [];

    for (const sub of targets) {
      if (status === "present") {
        sub.attended += 1;
        sub.total += 1;
      } else if (status === "absent") {
        sub.total += 1;
      }
      const entry = {
        id: "log_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        subjectId: sub.id,
        subjectName: sub.name,
        status,
        date: todayDateKey(),
        timestamp: new Date().toISOString(),
        source: "bulk"
      };
      state.history.unshift(entry);
      createdIds.push(entry.id);
    }

    saveState();
    render();

    showToast(`Marked ${targets.length} ${targets.length === 1 ? "subject" : "subjects"} ${status}`, "Undo", () => {
      for (const snap of snapshots) {
        const s = state.subjects.find((x) => x.id === snap.id);
        if (s) {
          s.attended = snap.attended;
          s.total = snap.total;
        }
      }
      state.history = state.history.filter((h) => !createdIds.includes(h.id));
      saveState();
      render();
    });

    return targets.length;
  }

  function addOrUpdateSubject(payload) {
    const { id, name, code, attended, total, target, days, color } = payload;
    const cleanTotal = Math.max(0, Number(total) || 0);
    const cleanAttended = Math.min(cleanTotal, Math.max(0, Number(attended) || 0));

    if (id) {
      const existing = state.subjects.find((s) => s.id === id);
      if (existing) {
        existing.name = name;
        existing.code = code;
        existing.attended = cleanAttended;
        existing.total = cleanTotal;
        existing.target = target || null;
        existing.days = days;
        existing.color = color;
      }
    } else {
      state.subjects.push({
        id: uid(),
        name,
        code,
        attended: cleanAttended,
        total: cleanTotal,
        target: target || null,
        days: Array.isArray(days) ? days : [1, 2, 3, 4, 5],
        color: color || "#2563EB"
      });
    }

    saveState();
    render();
  }

  function deleteSubject(id) {
    state.subjects = state.subjects.filter((s) => s.id !== id);
    state.schedule = state.schedule.filter((slot) => slot.subjectId !== id);
    state.history = state.history.filter((h) => h.subjectId !== id);
    saveState();
    render();
  }

  // ---------- Rendering ----------

  function setFilter(filter) {
    activeFilter = filter;
    document.querySelectorAll(".tab").forEach((tab) => {
      const isActive = tab.dataset.filter === filter;
      tab.classList.toggle("active", isActive);
      tab.setAttribute("aria-selected", String(isActive));
    });
    renderSubjects();
  }

  function applyTheme() {
    const theme = state.settings.theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", theme);
  }

  function renderSummary() {
    const globalAim = Number(state.settings.globalAim) || 75;
    const threshold = Number(state.settings.alertThreshold) || 75;
    const todayDow = new Date().getDay();

    const totalAttended = state.subjects.reduce((sum, s) => sum + s.attended, 0);
    const totalHeld = state.subjects.reduce((sum, s) => sum + s.total, 0);
    const overall = calcStats(totalAttended, totalHeld, globalAim, threshold);

    $("overallPct").textContent = overall.pctText;
    $("overallCounts").textContent = `${totalAttended} / ${totalHeld} classes`;
    $("overallAdvice").innerHTML = overall.insightHtml;

    const ring = $("overallRing");
    const pctNum = overall.pct === null ? 0 : Math.min(100, Math.max(0, overall.pct));
    ring.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - pctNum / 100));
    ring.style.stroke =
      overall.status === "danger"
        ? "var(--danger)"
        : overall.status === "warn"
        ? "var(--warn)"
        : "var(--safe)";

    $("globalAimDisplay").textContent = `${globalAim}%`;
    const pill = $("overallStatusPill");
    pill.textContent = overall.statusLabel;
    pill.className = `status-pill ${overall.status === "neutral" ? "safe" : overall.status}`;

    let safeCount = 0;
    let riskCount = 0;
    for (const s of state.subjects) {
      const st = calcStats(s.attended, s.total, s.target || globalAim, threshold);
      if (st.pct === null) continue;
      if (st.isCritical || st.isBelowAim) riskCount++;
      else safeCount++;
    }
    $("healthSummary").textContent = `${safeCount} safe · ${riskCount} below aim (≤ ${threshold}% alerts active)`;

    const todaySubjects = state.subjects.filter((s) => Array.isArray(s.days) && s.days.includes(todayDow));
    const todayKey = todayDateKey();
    const markedToday = new Set(state.history.filter((h) => h.date === todayKey).map((h) => h.subjectId));

    $("todayCardTitle").textContent = `${DAY_NAMES[todayDow]}'s Schedule`;
    $("todayScheduledCount").textContent = String(todaySubjects.length);
    $("todayMarkedSummary").textContent =
      todaySubjects.length === 1 ? "class scheduled" : "classes scheduled";
    $("todayStreakNote").textContent = todaySubjects.length
      ? `${markedToday.size} marked today so far.`
      : "No fixed timetable set — mark any subject anytime.";

    // Tab counts
    $("countAll").textContent = String(state.subjects.length);
    $("countToday").textContent = String(todaySubjects.length);
    $("countRisk").textContent = String(riskCount);

    // AI mode pill
    const badge = $("aiModeBadge");
    if (state.settings.geminiApiKey) {
      badge.textContent = "Gemini AI";
      badge.classList.add("gemini");
    } else {
      badge.textContent = "Smart Offline";
      badge.classList.remove("gemini");
    }

    // Quick aim presets active highlight
    document.querySelectorAll(".aim-preset").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.aim) === globalAim);
    });

    renderWeekStrip();
    renderLiveClassBadge();
  }

  function renderWeekStrip() {
    const strip = $("weekStrip");
    if (!strip) return;
    const now = new Date();
    const todayDow = now.getDay();
    // Monday-first order: 1,2,3,4,5,6,0
    const order = [1, 2, 3, 4, 5, 6, 0];
    const mondayOffset = todayDow === 0 ? -6 : 1 - todayDow;
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + mondayOffset);

    const activeDates = new Set(state.history.map((h) => h.date));
    strip.innerHTML = order
      .map((dow, i) => {
        const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        const hasLog = activeDates.has(key);
        const isToday = dow === todayDow;
        return `
          <div class="week-day" title="${DAY_NAMES[dow]} (${key})">
            <span class="week-dot ${hasLog ? "active" : ""} ${isToday ? "today" : ""}"></span>
            <span>${DAY_NAMES[dow].slice(0, 1)}</span>
          </div>
        `;
      })
      .join("");
  }

  function renderLiveClassBadge() {
    const badge = $("liveClassBadge");
    if (!badge) return;
    const todayDow = new Date().getDay();
    const nowMin = nowMinutes();
    const todaySlots = state.schedule
      .filter((s) => s.day === todayDow)
      .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));

    if (!todaySlots.length) {
      badge.classList.add("hidden");
      return;
    }

    const current = todaySlots.find(
      (s) => timeToMinutes(s.startTime) <= nowMin && nowMin < timeToMinutes(s.endTime)
    );
    if (current) {
      const sub = state.subjects.find((x) => x.id === current.subjectId);
      badge.textContent = `In class: ${sub?.code || sub?.name || current.subjectName} · ends ${current.endTime}`;
      badge.classList.remove("hidden");
      return;
    }

    const upcoming = todaySlots.find((s) => timeToMinutes(s.startTime) > nowMin);
    if (upcoming) {
      const sub = state.subjects.find((x) => x.id === upcoming.subjectId);
      badge.textContent = `Up next: ${sub?.code || sub?.name || upcoming.subjectName} at ${upcoming.startTime}`;
      badge.classList.remove("hidden");
      return;
    }

    badge.classList.add("hidden");
  }

  function renderSubjects() {
    const grid = $("subjectsGrid");
    const empty = $("emptyState");
    const todayDow = new Date().getDay();
    const globalAim = Number(state.settings.globalAim) || 75;
    const threshold = Number(state.settings.alertThreshold) || 75;

    if (!state.subjects.length) {
      grid.innerHTML = "";
      empty.classList.remove("hidden");
      return;
    }

    empty.classList.add("hidden");

    const filtered = state.subjects.filter((s) => {
      if (searchQuery) {
        const hay = `${s.name} ${s.code || ""}`.toLowerCase();
        if (!hay.includes(searchQuery)) return false;
      }
      if (activeFilter === "today") {
        return Array.isArray(s.days) && s.days.includes(todayDow);
      }
      if (activeFilter === "risk") {
        const st = calcStats(s.attended, s.total, s.target || globalAim, threshold);
        return st.pct !== null && (st.isCritical || st.isBelowAim);
      }
      return true;
    });

    if (!filtered.length) {
      grid.innerHTML = `<div class="empty-card" style="grid-column:1/-1;"><p class="muted-text">No subjects match this filter.</p></div>`;
      return;
    }

    grid.innerHTML = filtered
      .map((s) => {
        const aim = s.target || globalAim;
        const st = calcStats(s.attended, s.total, aim, threshold);
        const barWidth = st.pct === null ? 0 : Math.min(100, Math.max(0, st.pct));
        const barColor =
          st.status === "danger"
            ? "var(--danger)"
            : st.status === "warn"
            ? "var(--warn)"
            : "var(--safe)";

        const daysLabel =
          Array.isArray(s.days) && s.days.length
            ? s.days.map((d) => DAY_NAMES[d]).join(" · ")
            : "Flexible schedule";

        return `
          <article class="subject-card ${st.isCritical ? "at-risk" : ""}" data-id="${escapeHtml(s.id)}">
            <div class="subject-head">
              <div class="subject-title-wrap">
                <span class="subject-dot" style="background:${escapeHtml(s.color || "#2563EB")}"></span>
                <div>
                  <h3 class="subject-name">${escapeHtml(s.name)}</h3>
                  <div class="subject-sub">
                    ${s.code ? `<span class="code-badge">${escapeHtml(s.code)}</span>` : ""}
                    <span>Aim ${aim}%</span>
                    <span>· ${escapeHtml(daysLabel)}</span>
                  </div>
                </div>
              </div>
              <button class="btn btn-icon btn-ghost edit-subject-btn" data-id="${escapeHtml(s.id)}" title="Edit subject" aria-label="Edit ${escapeHtml(s.name)}">
                <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 20h9"/>
                  <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
                </svg>
              </button>
            </div>

            <div class="subject-stats">
              <span class="subject-pct tabular">${st.pctText}</span>
              <span class="status-pill ${st.status === "neutral" ? "safe" : st.status}">${escapeHtml(st.statusLabel)}</span>
            </div>

            <div>
              <div class="bar-wrap" title="Current: ${st.pctText} | Aim: ${aim}%">
                <div class="bar-fill" style="width:${barWidth}%;background:${barColor}"></div>
                <div class="bar-aim-tick" style="left:${Math.min(99, Math.max(1, aim))}%" title="${aim}% aim"></div>
              </div>
              <div class="subject-sub" style="justify-content:space-between;margin-top:6px;">
                <span class="subject-counts tabular">${s.attended} attended / ${s.total} total</span>
                <span class="tabular">${s.total - s.attended} missed</span>
              </div>
            </div>

            <div class="subject-insight ${st.isCritical ? "danger" : ""}">${st.insightHtml}</div>

            <div class="whatif-row">
              <span class="whatif-chip">If attend: ${(((s.attended + 1) / (s.total + 1)) * 100).toFixed(1).replace(/\.0$/, "")}%</span>
              <span class="whatif-chip">If miss: ${(((s.attended) / (s.total + 1)) * 100).toFixed(1).replace(/\.0$/, "")}%</span>
            </div>

            <div class="subject-actions">
              <button type="button" class="act-btn present" data-action="present" data-id="${escapeHtml(s.id)}">✓ Present</button>
              <button type="button" class="act-btn absent" data-action="absent" data-id="${escapeHtml(s.id)}">✕ Absent</button>
              <button type="button" class="act-btn off" data-action="off" data-id="${escapeHtml(s.id)}" title="Class cancelled / holiday">Off</button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function renderHistory() {
    const section = $("historySection");
    if (!historyVisible) {
      section.classList.add("hidden");
      return;
    }
    section.classList.remove("hidden");

    const filterSelect = $("historySubjectFilter");
    const currentFilter = filterSelect.value || "all";
    filterSelect.innerHTML =
      `<option value="all">All subjects</option>` +
      state.subjects.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`).join("");
    filterSelect.value = state.subjects.some((s) => s.id === currentFilter) ? currentFilter : "all";

    const items = state.history.filter(
      (h) => filterSelect.value === "all" || h.subjectId === filterSelect.value
    );

    const list = $("historyList");
    if (!items.length) {
      list.innerHTML = `<li class="history-item"><span class="muted-text">No attendance logs yet.</span></li>`;
      return;
    }

    list.innerHTML = items
      .slice(0, 40)
      .map((h) => {
        const badgeClass = h.status === "present" ? "safe" : h.status === "absent" ? "danger" : "warn";
        const label = h.status === "present" ? "Present" : h.status === "absent" ? "Absent" : "Off";
        const timeStr = new Date(h.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        return `
          <li class="history-item">
            <div class="history-left">
              <span class="status-pill ${badgeClass}">${label}</span>
              <div>
                <strong>${escapeHtml(h.subjectName)}</strong>
                <div class="history-meta">${escapeHtml(h.date)} · ${escapeHtml(timeStr)}${h.source && h.source !== "manual" ? ` · via ${escapeHtml(h.source)}` : ""}</div>
              </div>
            </div>
            <button type="button" class="text-link revert-log-btn" data-log-id="${escapeHtml(h.id)}">Undo</button>
          </li>
        `;
      })
      .join("");
  }

  function render() {
    $("todayLabel").textContent = formatFriendlyDate();
    applyTheme();
    renderAlertBanner();
    renderCheckinQueue();
    renderSummary();
    renderSubjects();
    renderHistory();
    scheduleNextCheckinTimer();
  }

  // ---------- Post-Class Exact-Time Check-In Engine ----------

  function timeToMinutes(hhmm) {
    const [h, m] = String(hhmm || "00:00").split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  }

  function nowMinutes() {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  function getResolvedSetForToday() {
    const key = todayDateKey();
    const arr = Array.isArray(state.resolvedSlots?.[key]) ? state.resolvedSlots[key] : [];
    return new Set(arr);
  }

  function markSlotResolvedToday(slotId) {
    const key = todayDateKey();
    if (!state.resolvedSlots || typeof state.resolvedSlots !== "object") {
      state.resolvedSlots = {};
    }
    // Prune older date keys beyond 7 days to keep storage tiny
    const keys = Object.keys(state.resolvedSlots).sort();
    while (keys.length > 7) {
      delete state.resolvedSlots[keys.shift()];
    }
    const set = new Set(state.resolvedSlots[key] || []);
    set.add(slotId);
    state.resolvedSlots[key] = Array.from(set);
  }

  function unresolveSlotToday(slotId) {
    const key = todayDateKey();
    if (!state.resolvedSlots?.[key]) return;
    state.resolvedSlots[key] = state.resolvedSlots[key].filter((id) => id !== slotId);
  }

  function getPendingCheckinSlots() {
    if (state.settings.postClassPrompts === false) return [...testCheckinSlots];
    const todayDow = new Date().getDay();
    const currentMin = nowMinutes();
    const resolved = getResolvedSetForToday();

    const due = state.schedule
      .filter((slot) => slot.day === todayDow && !resolved.has(slot.id) && timeToMinutes(slot.endTime) <= currentMin)
      .sort((a, b) => timeToMinutes(a.endTime) - timeToMinutes(b.endTime));

    return [...due, ...testCheckinSlots];
  }

  function notifySlotEnded(slot) {
    const todayKey = todayDateKey() + ":" + slot.id;
    if (notifiedSlotsToday.has(todayKey)) return;
    notifiedSlotsToday.add(todayKey);

    if (state.settings.notifications && "Notification" in window && Notification.permission === "granted") {
      const sub = state.subjects.find((s) => s.id === slot.subjectId);
      const title = `${sub?.name || slot.subjectName} ended at ${slot.endTime}`;
      const n = new Notification(title, {
        body: "Did you attend, miss, or was the class cancelled? Click to mark."
      });
      n.onclick = () => {
        window.focus();
        n.close();
      };
    }
  }

  function scheduleNextCheckinTimer() {
    if (nextSlotTimer) {
      clearTimeout(nextSlotTimer);
      nextSlotTimer = null;
    }
    if (state.settings.postClassPrompts === false) return;

    const todayDow = new Date().getDay();
    const resolved = getResolvedSetForToday();
    const now = new Date();
    const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

    // Notify for any newly due slots
    for (const slot of getPendingCheckinSlots()) {
      if (!slot.isTest) notifySlotEnded(slot);
    }

    const upcoming = state.schedule
      .filter((slot) => slot.day === todayDow && !resolved.has(slot.id))
      .map((slot) => {
        const [h, m] = slot.endTime.split(":").map(Number);
        const targetSec = h * 3600 + m * 60;
        return { slot, diffMs: (targetSec - nowSec) * 1000 };
      })
      .filter((x) => x.diffMs > 0)
      .sort((a, b) => a.diffMs - b.diffMs);

    if (upcoming.length) {
      const next = upcoming[0];
      // Cap single timeout at 6 hours; fallback interval handles longer/sleep gaps
      const waitMs = Math.min(next.diffMs + 150, 6 * 3600 * 1000);
      nextSlotTimer = setTimeout(() => {
        notifySlotEnded(next.slot);
        renderCheckinQueue();
        scheduleNextCheckinTimer();
      }, waitMs);
    }
  }

  function renderCheckinQueue() {
    const container = $("checkinQueue");
    if (!container) return;

    const pending = getPendingCheckinSlots();
    if (!pending.length) {
      container.classList.add("hidden");
      container.innerHTML = "";
      return;
    }

    container.classList.remove("hidden");
    container.innerHTML = pending
      .map((slot) => {
        const sub = state.subjects.find((s) => s.id === slot.subjectId);
        const name = sub ? sub.name : slot.subjectName;
        const badge = slot.isTest ? "Test Prompt · " : "";
        return `
          <article class="checkin-card" data-slot-id="${escapeHtml(slot.id)}">
            <div class="checkin-meta">
              <div class="checkin-title">${escapeHtml(badge)}Class ended: ${escapeHtml(name)}</div>
              <div class="checkin-sub">${escapeHtml(slot.startTime)} – ${escapeHtml(slot.endTime)} · Did you attend?</div>
            </div>
            <div class="checkin-actions">
              <button type="button" class="act-btn present checkin-act" data-slot-id="${escapeHtml(slot.id)}" data-subject-id="${escapeHtml(slot.subjectId)}" data-status="present">✓ Attended</button>
              <button type="button" class="act-btn absent checkin-act" data-slot-id="${escapeHtml(slot.id)}" data-subject-id="${escapeHtml(slot.subjectId)}" data-status="absent">✕ Missed</button>
              <button type="button" class="act-btn off checkin-act" data-slot-id="${escapeHtml(slot.id)}" data-subject-id="${escapeHtml(slot.subjectId)}" data-status="off">⊘ Class Cancelled</button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function handleCheckinResponse(slotId, subjectId, status) {
    const isTest = testCheckinSlots.some((t) => t.id === slotId);
    if (isTest) {
      testCheckinSlots = testCheckinSlots.filter((t) => t.id !== slotId);
      renderCheckinQueue();
      const label = status === "present" ? "Attended" : status === "absent" ? "Missed" : "Class Cancelled";
      showToast(`Test check-in tested: ${label}`);
      return;
    }

    markSlotResolvedToday(slotId);
    const sub = state.subjects.find((s) => s.id === subjectId);
    const prevAttended = sub ? sub.attended : 0;
    const prevTotal = sub ? sub.total : 0;

    if (sub) {
      if (status === "present") {
        sub.attended += 1;
        sub.total += 1;
      } else if (status === "absent") {
        sub.total += 1;
      }
      const entry = {
        id: "log_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        subjectId: sub.id,
        subjectName: sub.name,
        status,
        date: todayDateKey(),
        timestamp: new Date().toISOString(),
        source: "timetable"
      };
      state.history.unshift(entry);
      saveState();

      const aim = sub.target || state.settings.globalAim;
      const stats = calcStats(sub.attended, sub.total, aim, state.settings.alertThreshold);
      maybeSendDesktopAlert(sub, stats);
      render();

      const label = status === "present" ? "Attended" : status === "absent" ? "Missed" : "Class Cancelled";
      showToast(`${sub.name}: ${label}`, "Undo", () => {
        sub.attended = prevAttended;
        sub.total = prevTotal;
        state.history = state.history.filter((h) => h.id !== entry.id);
        unresolveSlotToday(slotId);
        saveState();
        render();
      });
    } else {
      saveState();
      render();
    }
  }

  // ---------- Schedule / Timetable Management ----------

  const PALETTE = ["#2563EB", "#059669", "#D97706", "#7C3AED", "#DB2777", "#0D9488"];

  function ensureSubjectByName(nameOrCode) {
    const existing = window.PresenceAI.matchSubject(nameOrCode, state.subjects);
    if (existing) return existing;

    const clean = String(nameOrCode || "").trim();
    const isShort = clean.length <= 6 && /^[a-z0-9]+$/i.test(clean);
    const created = {
      id: uid(),
      name: clean,
      code: isShort ? clean.toUpperCase() : "",
      attended: 0,
      total: 0,
      target: null,
      days: [],
      color: PALETTE[state.subjects.length % PALETTE.length]
    };
    state.subjects.push(created);
    return created;
  }

  function addScheduleSlots(parsedSlots) {
    let added = 0;
    for (const item of parsedSlots) {
      const sub = ensureSubjectByName(item.subjectName);
      if (!Array.isArray(sub.days)) sub.days = [];
      if (!sub.days.includes(item.day)) sub.days.push(item.day);

      const duplicate = state.schedule.some(
        (s) => s.day === item.day && s.subjectId === sub.id && s.startTime === item.startTime && s.endTime === item.endTime
      );
      if (!duplicate) {
        state.schedule.push({
          id: "slot_" + Math.random().toString(36).slice(2, 9),
          day: item.day,
          subjectId: sub.id,
          subjectName: sub.name,
          startTime: item.startTime,
          endTime: item.endTime
        });
        added++;
      }
    }
    state.schedule.sort((a, b) => (a.day - b.day) || a.startTime.localeCompare(b.startTime));
    saveState();
    render();
    renderScheduleModalList();
    return added;
  }

  function renderScheduleModalList() {
    const list = $("scheduleSlotsList");
    const countEl = $("scheduleSlotCount");
    const suggestions = $("slotSubjectSuggestions");
    if (!list || !countEl) return;

    if (suggestions) {
      suggestions.innerHTML = state.subjects
        .map((s) => `<option value="${escapeHtml(s.code || s.name)}">${escapeHtml(s.name)}</option>`)
        .join("");
    }

    countEl.textContent = String(state.schedule.length);
    if (!state.schedule.length) {
      list.innerHTML = `<li class="schedule-item"><span class="muted-text">No class slots added yet. Upload CSV/JSON, paste text, or add a slot above.</span></li>`;
      return;
    }

    list.innerHTML = state.schedule
      .map((slot) => {
        const sub = state.subjects.find((s) => s.id === slot.subjectId);
        const name = sub ? sub.name : slot.subjectName;
        return `
          <li class="schedule-item">
            <div class="schedule-item-left">
              <span class="day-tag">${DAY_NAMES[slot.day]}</span>
              <strong>${escapeHtml(name)}</strong>
              <span class="muted-text tabular">${escapeHtml(slot.startTime)} – ${escapeHtml(slot.endTime)}</span>
            </div>
            <button type="button" class="text-link delete-slot-btn" data-slot-id="${escapeHtml(slot.id)}">Remove</button>
          </li>
        `;
      })
      .join("");
  }

  function openScheduleModal() {
    $("postClassPromptToggle").checked = state.settings.postClassPrompts !== false;
    $("scheduleImportFeedback").textContent = "";
    renderScheduleModalList();
    $("scheduleModal").showModal();
  }

  // ---------- Toast ----------

  function showToast(message, actionLabel, onAction) {
    const container = $("toastContainer");
    const toast = document.createElement("div");
    toast.className = "toast";

    const span = document.createElement("span");
    span.textContent = message;
    toast.appendChild(span);

    if (actionLabel && typeof onAction === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = actionLabel;
      btn.addEventListener("click", () => {
        onAction();
        toast.remove();
      });
      toast.appendChild(btn);
    }

    container.appendChild(toast);
    setTimeout(() => toast.remove(), 4800);
  }

  // ---------- AI & Natural Language Execution ----------

  function setCommandFeedback(msg, type = "") {
    const el = $("commandFeedback");
    el.textContent = msg;
    el.className = `command-feedback ${type}`;
  }

  async function executeNaturalCommand(rawText, sourceLabel = "assistant") {
    const text = String(rawText || "").trim();
    if (!text) return;

    setCommandFeedback("Processing...", "");

    let result = null;
    const apiKey = (state.settings.geminiApiKey || "").trim();

    if (apiKey && !/^attendly\s*:/i.test(text) && !/[?&]ai_action=/i.test(text)) {
      try {
        result = await window.PresenceAI.callGeminiCommandParser(
          apiKey,
          state.settings.geminiModel,
          text,
          state.subjects,
          state.settings.globalAim
        );
      } catch (err) {
        result = window.PresenceAI.parseNaturalCommand(text, state.subjects);
        result.reply = (result.reply ? result.reply + " " : "") + `(Offline fallback: ${err.message})`;
      }
    } else {
      result = window.PresenceAI.parseNaturalCommand(text, state.subjects);
    }

    const actions = Array.isArray(result?.actions) ? result.actions : [];
    const summaryParts = [];
    const unmatched = [];

    for (const act of actions) {
      if (act.type === "mark") {
        const sub =
          state.subjects.find((s) => s.id === act.subjectId) ||
          window.PresenceAI.matchSubject(act.subjectName || act.subjectQuery || "", state.subjects);
        if (sub) {
          markAttendance(sub.id, act.status, sourceLabel);
          summaryParts.push(`${sub.code || sub.name}: ${act.status}`);
        }
      } else if (act.type === "mark_today_all") {
        const count = markAllToday(act.status || "present");
        if (count > 0) summaryParts.push(`Marked ${count} subjects ${act.status}`);
      } else if (act.type === "add") {
        addOrUpdateSubject({
          name: act.name,
          code: act.code || "",
          attended: 0,
          total: 0,
          target: act.target || null,
          days: [1, 2, 3, 4, 5],
          color: "#2563EB"
        });
        summaryParts.push(`Added ${act.name}`);
      } else if (act.type === "query") {
        const reply = buildQueryReply(act.intent);
        setCommandFeedback(result.reply || reply, "ok");
        return;
      } else if (act.type === "unmatched") {
        unmatched.push(act.query);
      }
    }

    if (summaryParts.length) {
      const msg = result.reply || `Done — ${summaryParts.join(", ")}.`;
      setCommandFeedback(unmatched.length ? `${msg} (Not found: ${unmatched.join(", ")})` : msg, "ok");
    } else if (unmatched.length) {
      setCommandFeedback(`Couldn't find subject: ${unmatched.join(", ")}. Add it first!`, "err");
    } else {
      setCommandFeedback(result?.reply || "No action matched.", "err");
    }
  }

  function buildQueryReply(intent) {
    if (!state.subjects.length) return "No subjects added yet.";
    const globalAim = state.settings.globalAim;
    const threshold = state.settings.alertThreshold;

    if (intent === "skip") {
      const skippable = state.subjects
        .map((s) => {
          const aim = s.target || globalAim;
          const r = aim / 100;
          const canSkip = s.total > 0 ? Math.max(0, Math.floor((s.attended - r * s.total + 1e-9) / r)) : 0;
          return { name: s.code || s.name, canSkip };
        })
        .filter((x) => x.canSkip > 0);
      return skippable.length
        ? "Safe to skip: " + skippable.map((x) => `${x.name} (${x.canSkip})`).join(", ")
        : "No buffer right now — attend upcoming classes to stay safe.";
    }

    const atRisk = state.subjects.filter((s) => {
      const st = calcStats(s.attended, s.total, s.target || globalAim, threshold);
      return st.pct !== null && st.isCritical;
    });
    const totalA = state.subjects.reduce((a, s) => a + s.attended, 0);
    const totalT = state.subjects.reduce((a, s) => a + s.total, 0);
    const ov = totalT ? ((totalA / totalT) * 100).toFixed(1) + "%" : "—";
    return atRisk.length
      ? `Overall ${ov}. Alert (≤${threshold}%): ${atRisk.map((s) => s.code || s.name).join(", ")}.`
      : `Overall ${ov}. All subjects are above ${threshold}%.`;
  }

  // ---------- Modals ----------

  function openSubjectModal(subject = null) {
    $("subjectModalTitle").textContent = subject ? "Edit Subject" : "Add Subject";
    $("subjectIdInput").value = subject ? subject.id : "";
    $("subjectNameInput").value = subject ? subject.name : "";
    $("subjectCodeInput").value = subject ? subject.code || "" : "";
    $("subjectAttendedInput").value = subject ? subject.attended : 0;
    $("subjectTotalInput").value = subject ? subject.total : 0;
    $("subjectTargetInput").value = subject && subject.target ? subject.target : "";

    const days = subject && Array.isArray(subject.days) ? subject.days : [1, 2, 3, 4, 5];
    document.querySelectorAll("#daysPicker .day-pill").forEach((btn) => {
      btn.classList.toggle("selected", days.includes(Number(btn.dataset.day)));
    });

    const color = subject?.color || "#2563EB";
    document.querySelectorAll("#colorPicker .color-dot").forEach((dot) => {
      dot.classList.toggle("selected", dot.dataset.color === color);
    });

    $("deleteSubjectBtn").classList.toggle("hidden", !subject);
    $("subjectModal").showModal();
  }

  function openSettingsModal() {
    $("settingAimInput").value = state.settings.globalAim;
    $("settingAlertInput").value = state.settings.alertThreshold;
    $("settingNotifyToggle").checked = Boolean(state.settings.notifications);
    $("settingGeminiKeyInput").value = state.settings.geminiApiKey || "";
    $("settingGeminiModelInput").value = state.settings.geminiModel || "gemini-2.5-flash";
    updateStorageNote();
    $("settingsModal").showModal();
  }

  function openGeminiModal() {
    const appUrl = window.location.href.split("?")[0];
    $("gemPromptBox").value = window.PresenceAI.buildGeminiGemInstructions(
      state.subjects,
      state.settings.globalAim,
      appUrl
    );
    $("geminiPasteInput").value = "";
    $("geminiModal").showModal();
  }

  function loadSampleSemester() {
    state.subjects = [
      { id: uid(), name: "Database Management", code: "DBMS", attended: 19, total: 22, target: null, days: [1, 3, 5], color: "#2563EB" },
      { id: uid(), name: "Operating Systems", code: "OS", attended: 15, total: 20, target: null, days: [1, 2, 4], color: "#D97706" },
      { id: uid(), name: "Engineering Maths", code: "MATH", attended: 14, total: 21, target: null, days: [2, 3, 5], color: "#DB2777" },
      { id: uid(), name: "Computer Networks", code: "CN", attended: 17, total: 19, target: 80, days: [1, 4, 5], color: "#059669" }
    ];
    saveState();
    render();
    showToast("Sample semester loaded");
  }

  // ---------- URL Deep-Link Handler (from Jio Gemini Pro Gem) ----------

  function processUrlAction() {
    const params = new URLSearchParams(window.location.search);
    const aiAction = params.get("ai_action");
    if (!aiAction) return;

    executeNaturalCommand(aiAction, "Gemini Pro");
    // Clean URL without reloading
    const cleanUrl = window.location.pathname + window.location.hash;
    window.history.replaceState({}, "", cleanUrl);
  }

  // ---------- Event Wiring ----------

  function bindEvents() {
    $("themeToggleBtn").addEventListener("click", () => {
      state.settings.theme = state.settings.theme === "dark" ? "light" : "dark";
      saveState();
      applyTheme();
    });

    $("addSubjectBtn").addEventListener("click", () => openSubjectModal());
    $("emptyAddBtn").addEventListener("click", () => openSubjectModal());
    $("emptyScheduleBtn").addEventListener("click", openScheduleModal);
    $("loadSampleBtn").addEventListener("click", loadSampleSemester);
    $("settingsBtn").addEventListener("click", openSettingsModal);
    $("quickAimEditBtn").addEventListener("click", openSettingsModal);
    $("geminiBridgeBtn").addEventListener("click", openGeminiModal);
    $("scheduleBtn").addEventListener("click", openScheduleModal);
    $("openScheduleLink").addEventListener("click", openScheduleModal);
    $("markAllTodayBtn").addEventListener("click", () => markAllToday("present"));

    document.querySelectorAll(".aim-preset").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.settings.globalAim = Number(btn.dataset.aim) || 75;
        saveState();
        render();
        showToast(`Attendance aim set to ${state.settings.globalAim}%`);
      });
    });

    $("subjectSearchInput").addEventListener("input", (e) => {
      searchQuery = e.target.value.trim().toLowerCase();
      renderSubjects();
    });

    $("historyToggleBtn").addEventListener("click", () => {
      historyVisible = !historyVisible;
      renderHistory();
    });

    $("historySubjectFilter").addEventListener("change", renderHistory);

    document.querySelectorAll(".tab").forEach((tab) => {
      tab.addEventListener("click", () => setFilter(tab.dataset.filter));
    });

    // Delegated clicks on subject cards
    $("subjectsGrid").addEventListener("click", (e) => {
      const actBtn = e.target.closest(".act-btn");
      if (actBtn) {
        markAttendance(actBtn.dataset.id, actBtn.dataset.action);
        return;
      }
      const editBtn = e.target.closest(".edit-subject-btn");
      if (editBtn) {
        const sub = state.subjects.find((s) => s.id === editBtn.dataset.id);
        if (sub) openSubjectModal(sub);
      }
    });

    // Delegated history undo
    $("historyList").addEventListener("click", (e) => {
      const btn = e.target.closest(".revert-log-btn");
      if (btn) revertHistoryEntry(btn.dataset.logId);
    });

    // Modal close buttons
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $(btn.dataset.close)?.close();
      });
    });

    // Days picker & color picker in Subject Modal
    $("daysPicker").addEventListener("click", (e) => {
      const pill = e.target.closest(".day-pill");
      if (pill) pill.classList.toggle("selected");
    });

    $("colorPicker").addEventListener("click", (e) => {
      const dot = e.target.closest(".color-dot");
      if (!dot) return;
      document.querySelectorAll("#colorPicker .color-dot").forEach((d) => d.classList.remove("selected"));
      dot.classList.add("selected");
    });

    $("subjectForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const id = $("subjectIdInput").value || null;
      const name = $("subjectNameInput").value.trim();
      if (!name) return;

      const code = $("subjectCodeInput").value.trim().toUpperCase();
      const attended = Number($("subjectAttendedInput").value) || 0;
      const total = Number($("subjectTotalInput").value) || 0;
      const targetRaw = $("subjectTargetInput").value.trim();
      const target = targetRaw ? Math.min(100, Math.max(1, Number(targetRaw))) : null;

      const days = Array.from(document.querySelectorAll("#daysPicker .day-pill.selected")).map((el) =>
        Number(el.dataset.day)
      );
      const color = document.querySelector("#colorPicker .color-dot.selected")?.dataset.color || "#2563EB";

      addOrUpdateSubject({ id, name, code, attended, total, target, days, color });
      $("subjectModal").close();
    });

    $("deleteSubjectBtn").addEventListener("click", () => {
      const id = $("subjectIdInput").value;
      if (!id) return;
      deleteSubject(id);
      $("subjectModal").close();
      showToast("Subject removed");
    });

    // Settings Form
    $("settingNotifyToggle").addEventListener("change", async (e) => {
      if (e.target.checked && "Notification" in window && Notification.permission === "default") {
        const perm = await Notification.requestPermission();
        if (perm !== "granted") {
          e.target.checked = false;
          showToast("Notification permission was not granted.");
        }
      }
    });

    $("settingsForm").addEventListener("submit", (e) => {
      e.preventDefault();
      state.settings.globalAim = Math.min(100, Math.max(50, Number($("settingAimInput").value) || 75));
      state.settings.alertThreshold = Math.min(100, Math.max(50, Number($("settingAlertInput").value) || 75));
      state.settings.notifications = $("settingNotifyToggle").checked;
      state.settings.geminiApiKey = $("settingGeminiKeyInput").value.trim();
      state.settings.geminiModel = $("settingGeminiModelInput").value;
      saveState();
      render();
      $("settingsModal").close();
      showToast("Settings saved");
    });

    // Export / Import / Reset
    $("exportJsonBtn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `presence-backup-${todayDateKey()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    $("exportCsvBtn").addEventListener("click", () => {
      const rows = [["Date", "Subject", "Status", "Source"]];
      for (const h of state.history) {
        rows.push([h.date, `"${(h.subjectName || "").replace(/"/g, '""')}"`, h.status, h.source || "manual"]);
      }
      const csv = rows.map((r) => r.join(",")).join("\n");
      const blob = new Blob([csv], { type: "text/csv" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `attendance-log-${todayDateKey()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    });

    $("importJsonInput").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        state = mergeWithDefaults(parsed);
        saveState();
        render();
        $("settingsModal").close();
        showToast("Backup imported successfully");
      } catch (_) {
        showToast("Invalid JSON backup file");
      }
      e.target.value = "";
    });

    $("resetDataBtn").addEventListener("click", () => {
      if (!confirm("Reset all subjects, logs, and settings?")) return;
      state = defaultState();
      saveState();
      render();
      $("settingsModal").close();
      showToast("All data reset");
    });

    // Command Bar
    $("commandForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const val = $("commandInput").value.trim();
      if (!val) return;
      executeNaturalCommand(val, state.settings.geminiApiKey ? "Gemini AI" : "Smart Bar");
      $("commandInput").value = "";
    });

    document.querySelectorAll(".chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        executeNaturalCommand(chip.dataset.cmd, "Quick Chip");
      });
    });

    // Voice Input
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      $("voiceBtn").classList.add("hidden");
    } else {
      let activeRec = null;
      $("voiceBtn").addEventListener("click", () => {
        if (activeRec) {
          activeRec.stop();
          return;
        }
        const rec = new SpeechRecognition();
        activeRec = rec;
        rec.lang = "en-IN";
        rec.interimResults = false;
        $("voiceBtn").classList.add("listening");
        setCommandFeedback("Listening...", "");

        rec.onresult = (ev) => {
          const transcript = ev.results?.[0]?.[0]?.transcript || "";
          $("commandInput").value = transcript;
          executeNaturalCommand(transcript, "Voice");
        };
        rec.onerror = () => setCommandFeedback("Voice input failed or cancelled.", "err");
        rec.onend = () => {
          activeRec = null;
          $("voiceBtn").classList.remove("listening");
        };
        rec.start();
      });
    }

    // Gemini Pro Bridge Modal actions
    $("copyGemPromptBtn").addEventListener("click", async () => {
      await navigator.clipboard.writeText($("gemPromptBox").value);
      showToast("Gem instructions copied for Gemini Pro!");
    });

    $("copySnapshotBtn").addEventListener("click", async () => {
      const lines = state.subjects.map((s) => {
        const aim = s.target || state.settings.globalAim;
        const st = calcStats(s.attended, s.total, aim, state.settings.alertThreshold);
        return `- ${s.name}${s.code ? ` (${s.code})` : ""}: ${s.attended}/${s.total} (${st.pctText}, aim ${aim}%)`;
      });
      const summary = [
        `Here is my current attendance (aim ${state.settings.globalAim}%, alert ≤ ${state.settings.alertThreshold}%):`,
        ...(lines.length ? lines : ["- No subjects yet"]),
        "",
        "Which classes can I safely skip this week and which ones must I attend?"
      ].join("\n");
      await navigator.clipboard.writeText(summary);
      showToast("Attendance summary copied — paste in Gemini Pro!");
    });

    $("applyGeminiPasteBtn").addEventListener("click", () => {
      const val = $("geminiPasteInput").value.trim();
      if (!val) return;
      executeNaturalCommand(val, "Gemini Pro");
      $("geminiModal").close();
    });

    // Post-Class Check-In Queue clicks
    $("checkinQueue").addEventListener("click", (e) => {
      const btn = e.target.closest(".checkin-act");
      if (!btn) return;
      handleCheckinResponse(btn.dataset.slotId, btn.dataset.subjectId, btn.dataset.status);
    });

    // Schedule / Timetable Modal events
    $("postClassPromptToggle").addEventListener("change", async (e) => {
      state.settings.postClassPrompts = e.target.checked;
      if (e.target.checked && "Notification" in window && Notification.permission === "default") {
        const perm = await Notification.requestPermission();
        if (perm === "granted") {
          state.settings.notifications = true;
        }
      }
      saveState();
      render();
    });

    $("downloadCsvTemplateBtn").addEventListener("click", () => {
      const csv = [
        "day,subject,start_time,end_time",
        "Mon,DBMS,09:00,10:00",
        "Mon,OS,10:15,11:15",
        "Tue,Maths,11:30,12:30",
        "Wed,CN,14:00,15:00"
      ].join("\n");
      const blob = new Blob([csv], { type: "text/csv" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "timetable-template.csv";
      a.click();
      URL.revokeObjectURL(url);
    });

    $("scheduleFileInput").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const parsed = window.PresenceAI.parseScheduleText(text);
      if (!parsed.length) {
        $("scheduleImportFeedback").textContent = "Could not find valid slots in that file. Try CSV format: day,subject,start_time,end_time.";
      } else {
        const added = addScheduleSlots(parsed);
        $("scheduleImportFeedback").textContent = `Imported ${added} new class ${added === 1 ? "slot" : "slots"} from ${file.name}.`;
        showToast(`Added ${added} class slots`);
      }
      e.target.value = "";
    });

    $("scheduleImageInput").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const apiKey = (state.settings.geminiApiKey || "").trim();
      if (!apiKey) {
        $("scheduleImportFeedback").textContent =
          "No Gemini API key set in Settings. Click 'Copy Photo Prompt for Jio Gemini Pro', upload your photo in Gemini, and paste the CSV below!";
        e.target.value = "";
        return;
      }

      $("scheduleImportFeedback").textContent = "Reading timetable image with Gemini...";
      try {
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        const parsed = await window.PresenceAI.parseScheduleImageWithGemini(
          apiKey,
          state.settings.geminiModel,
          base64,
          file.type
        );
        if (!parsed.length) {
          $("scheduleImportFeedback").textContent = "Gemini could not detect class slots in that image.";
        } else {
          const added = addScheduleSlots(parsed);
          $("scheduleImportFeedback").textContent = `Extracted & added ${added} class slots from your timetable photo!`;
          showToast(`Added ${added} class slots from photo`);
        }
      } catch (err) {
        $("scheduleImportFeedback").textContent = err.message;
      }
      e.target.value = "";
    });

    $("copyScheduleGeminiPromptBtn").addEventListener("click", async () => {
      await navigator.clipboard.writeText(window.PresenceAI.buildGeminiSchedulePrompt());
      showToast("Photo extraction prompt copied — paste with your timetable image in Jio Gemini Pro!");
    });

    $("importScheduleTextBtn").addEventListener("click", () => {
      const raw = $("schedulePasteInput").value.trim();
      if (!raw) return;
      const parsed = window.PresenceAI.parseScheduleText(raw);
      if (!parsed.length) {
        $("scheduleImportFeedback").textContent = "No valid slots recognized. Example: Mon, DBMS, 09:00, 10:00";
        return;
      }
      const added = addScheduleSlots(parsed);
      $("schedulePasteInput").value = "";
      $("scheduleImportFeedback").textContent = `Imported ${added} class ${added === 1 ? "slot" : "slots"}.`;
      showToast(`Imported ${added} class slots`);
    });

    $("addSlotForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const day = Number($("slotDayInput").value);
      const subjectName = $("slotSubjectInput").value.trim();
      const startTime = $("slotStartInput").value;
      const endTime = $("slotEndInput").value;
      if (!subjectName || !startTime || !endTime) return;

      addScheduleSlots([{ day, subjectName, startTime, endTime }]);
      $("slotSubjectInput").value = "";
      $("scheduleImportFeedback").textContent = `Added ${DAY_NAMES[day]} ${subjectName} (${startTime}–${endTime}).`;
    });

    $("scheduleSlotsList").addEventListener("click", (e) => {
      const btn = e.target.closest(".delete-slot-btn");
      if (!btn) return;
      state.schedule = state.schedule.filter((s) => s.id !== btn.dataset.slotId);
      saveState();
      render();
      renderScheduleModalList();
    });

    $("clearScheduleBtn").addEventListener("click", () => {
      if (!state.schedule.length) return;
      if (!confirm("Clear all timetable slots?")) return;
      state.schedule = [];
      saveState();
      render();
      renderScheduleModalList();
    });

    $("testCheckinPromptBtn").addEventListener("click", () => {
      const sampleSub = state.subjects[0] || { id: "test_sub", name: "Sample Class (DBMS)" };
      const now = new Date();
      const endH = String(now.getHours()).padStart(2, "0");
      const endM = String(now.getMinutes()).padStart(2, "0");
      const startDate = new Date(now.getTime() - 60 * 60 * 1000);
      const startH = String(startDate.getHours()).padStart(2, "0");
      const startM = String(startDate.getMinutes()).padStart(2, "0");

      testCheckinSlots = [
        {
          id: "test_slot_" + Date.now(),
          day: now.getDay(),
          subjectId: sampleSub.id,
          subjectName: sampleSub.name,
          startTime: `${startH}:${startM}`,
          endTime: `${endH}:${endM}`,
          isTest: true
        }
      ];
      $("scheduleModal").close();
      renderCheckinQueue();
      showToast("Post-class check-in prompt triggered!");
    });
  }

  // ---------- Boot ----------

  async function boot() {
    if ("serviceWorker" in navigator && window.location.protocol.startsWith("http")) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }

    window.__presenceApplyFromNative = (slotId, subjectId, status) => {
      handleCheckinResponse(slotId, subjectId, status);
    };

    bindEvents();
    await initStorage();
    syncNativeBridge();
    consumeNativePendingActions();
    render();
    processUrlAction();

    // Heartbeat for exact post-class check-ins and wake-from-sleep catchup
    setInterval(() => {
      renderCheckinQueue();
      scheduleNextCheckinTimer();
    }, 20000);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        consumeNativePendingActions();
        renderCheckinQueue();
        scheduleNextCheckinTimer();
      }
    });
  }

  boot();
})();
