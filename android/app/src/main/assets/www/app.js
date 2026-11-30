(() => {
  "use strict";

  const STORAGE_KEY = "presence_mobile_v2";
  const RING_C = 2 * Math.PI * 36;
  const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const PALETTE = ["#2563EB", "#10B981", "#F59E0B", "#8B5CF6", "#EC4899", "#06B6D4"];
  const DAY_MAP = {
    sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
    wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
    fri: 5, friday: 5, sat: 6, saturday: 6
  };

  const defaultState = () => ({
    settings: {
      globalAim: 75,
      alertThreshold: 75,
      postClassPrompts: true,
      theme: "light"
    },
    subjects: [],
    schedule: [],
    resolvedSlots: {},
    history: []
  });

  let state = defaultState();
  let activeTab = "home";
  let homeFilter = "all";
  let selectedDay = new Date().getDay();
  let lastNotifiedIds = new Set();
  let nextTimer = null;

  const $ = (id) => document.getElementById(id);

  function haptic() {
    try { window.AndroidBridge?.hapticTap?.(); } catch (_) {}
  }

  function uid(prefix = "sub_") {
    return prefix + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
  }

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function nowMin() {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  function toMin(hhmm) {
    const [h, m] = String(hhmm || "00:00").split(":").map(Number);
    return (h || 0) * 60 + (m || 0);
  }

  // ---------- Storage & Native Bridge ----------

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem("presence_attendance_v1");
      if (!raw) return;
      const p = JSON.parse(raw);
      const base = defaultState();
      state = {
        settings: { ...base.settings, ...(p.settings || {}) },
        subjects: Array.isArray(p.subjects) ? p.subjects : [],
        schedule: Array.isArray(p.schedule) ? p.schedule : [],
        resolvedSlots: p.resolvedSlots && typeof p.resolvedSlots === "object" ? p.resolvedSlots : {},
        history: Array.isArray(p.history) ? p.history : []
      };
    } catch (_) {}
  }

  function syncNative() {
    const b = window.AndroidBridge;
    if (!b) return;
    try {
      b.syncSchedule?.(JSON.stringify({
        enabled: state.settings.postClassPrompts !== false,
        slots: state.schedule
      }));
    } catch (_) {}
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    syncNative();
  }

  function consumeNativeActions() {
    const b = window.AndroidBridge;
    if (!b?.consumePendingActions) return;
    try {
      const list = JSON.parse(b.consumePendingActions() || "[]");
      if (!Array.isArray(list)) return;
      for (const act of list) {
        if (act?.subjectId && act?.status) {
          applyCheckin(act.slotId || "", act.subjectId, act.status);
        }
      }
    } catch (_) {}
  }

  // ---------- Math ----------

  function calcStats(attended, total, aim, threshold) {
    if (!total || total <= 0) {
      return {
        pct: null, pctText: "—", status: "safe", statusLabel: "New",
        insightHtml: "Tap Present or Absent to start tracking.", isCritical: false, isBelowAim: false
      };
    }
    const pct = (attended / total) * 100;
    const pctText = pct.toFixed(1).replace(/\.0$/, "") + "%";
    const r = aim / 100;
    const isCritical = pct <= threshold + 1e-9;
    const isBelowAim = pct < aim - 1e-9;

    let status = "safe";
    let statusLabel = "Safe";
    if (isCritical) {
      status = "danger";
      statusLabel = pct < threshold ? `Below ${threshold}%` : `At ${threshold}%`;
    } else if (isBelowAim) {
      status = "warn";
      statusLabel = `Below ${aim}%`;
    } else if (pct - aim <= 3) {
      status = "warn";
      statusLabel = "Close";
    }

    let insightHtml = "";
    if (pct >= aim - 1e-9) {
      const skip = Math.max(0, Math.floor((attended - r * total + 1e-9) / r));
      insightHtml = skip > 0
        ? `Can miss <strong>${skip}</strong> ${skip === 1 ? "class" : "classes"} safely`
        : `On the edge — attend next class`;
    } else if (aim >= 100) {
      insightHtml = "Cannot reach 100% after an absence";
    } else {
      const need = Math.max(1, Math.ceil((r * total - attended - 1e-9) / (1 - r)));
      insightHtml = `Attend next <strong>${need}</strong> in a row for ${aim}%`;
    }

    return { pct, pctText, status, statusLabel, insightHtml, isCritical, isBelowAim };
  }

  // ---------- Actions ----------

  function maybeNotifyThreshold(sub, st) {
    if (st.isCritical && !lastNotifiedIds.has(sub.id)) {
      lastNotifiedIds.add(sub.id);
      window.AndroidBridge?.showAlertNotification?.(
        `Attendance Alert: ${sub.name}`,
        `${sub.name} dropped to ${st.pctText} (alert limit ${state.settings.alertThreshold}%).`
      );
    } else if (!st.isCritical) {
      lastNotifiedIds.delete(sub.id);
    }
  }

  function markSubject(subjectId, status, source = "tap") {
    const sub = state.subjects.find((s) => s.id === subjectId);
    if (!sub) return null;
    haptic();

    const prevA = sub.attended;
    const prevT = sub.total;
    if (status === "present") { sub.attended += 1; sub.total += 1; }
    else if (status === "absent") { sub.total += 1; }
    else if (status !== "off") return null;

    const entry = {
      id: uid("log_"),
      subjectId: sub.id,
      subjectName: sub.name,
      status,
      date: todayKey(),
      timestamp: new Date().toISOString(),
      source
    };
    state.history.unshift(entry);
    if (state.history.length > 400) state.history.length = 400;

    saveState();
    const st = calcStats(sub.attended, sub.total, sub.target || state.settings.globalAim, state.settings.alertThreshold);
    maybeNotifyThreshold(sub, st);
    render();

    const label = status === "present" ? "Present" : status === "absent" ? "Absent" : "Cancelled / Off";
    showToast(`${sub.name}: ${label}`, "Undo", () => {
      sub.attended = prevA;
      sub.total = prevT;
      state.history = state.history.filter((h) => h.id !== entry.id);
      saveState();
      render();
    });
    return entry;
  }

  function markSlotResolvedToday(slotId) {
    if (!slotId) return;
    const key = todayKey();
    if (!state.resolvedSlots) state.resolvedSlots = {};
    const keys = Object.keys(state.resolvedSlots).sort();
    while (keys.length > 7) delete state.resolvedSlots[keys.shift()];
    const set = new Set(state.resolvedSlots[key] || []);
    set.add(slotId);
    state.resolvedSlots[key] = Array.from(set);
  }

  function applyCheckin(slotId, subjectId, status) {
    markSlotResolvedToday(slotId);
    const entry = markSubject(subjectId, status, "timetable");
    if (!entry) {
      saveState();
      render();
    }
  }

  function markAllTodayPresent() {
    const dow = new Date().getDay();
    let targets = state.subjects.filter((s) => Array.isArray(s.days) && s.days.includes(dow));
    if (!targets.length) targets = state.subjects;
    if (!targets.length) return showToast("Add a subject first");
    haptic();

    const snaps = targets.map((s) => ({ id: s.id, a: s.attended, t: s.total }));
    const ids = [];
    for (const s of targets) {
      s.attended += 1;
      s.total += 1;
      const entry = {
        id: uid("log_"), subjectId: s.id, subjectName: s.name,
        status: "present", date: todayKey(), timestamp: new Date().toISOString(), source: "today"
      };
      state.history.unshift(entry);
      ids.push(entry.id);
    }
    saveState();
    render();
    showToast(`Marked ${targets.length} present`, "Undo", () => {
      for (const sn of snaps) {
        const s = state.subjects.find((x) => x.id === sn.id);
        if (s) { s.attended = sn.a; s.total = sn.t; }
      }
      state.history = state.history.filter((h) => !ids.includes(h.id));
      saveState();
      render();
    });
  }

  // ---------- Timetable Parsing ----------

  function to24Time(str) {
    const m = String(str || "").trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2] || 0);
    const mer = m[3]?.toLowerCase();
    if (mer === "pm" && h < 12) h += 12;
    if (mer === "am" && h === 12) h = 0;
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }

  function parseDay(tok) {
    const c = String(tok || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (c in DAY_MAP) return DAY_MAP[c];
    return /^[0-6]$/.test(c) ? Number(c) : null;
  }

  function parseScheduleText(raw) {
    const text = String(raw || "").trim();
    if (!text) return [];
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const obj = JSON.parse(text);
        const arr = Array.isArray(obj) ? obj : obj.schedule || [];
        return arr.map((x) => ({
          day: typeof x.day === "number" ? x.day : parseDay(x.day),
          subjectName: String(x.subjectName || x.subject || "").trim(),
          startTime: to24Time(x.startTime || x.start),
          endTime: to24Time(x.endTime || x.end)
        })).filter((x) => x.day !== null && x.subjectName && x.startTime && x.endTime);
      } catch (_) {}
    }

    const out = [];
    for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (/^day\s*,/i.test(line)) continue;
      const csv = line.split(",").map((p) => p.trim());
      if (csv.length >= 4) {
        const day = parseDay(csv[0]);
        const s = to24Time(csv[2]);
        const e = to24Time(csv[3]);
        if (day !== null && csv[1] && s && e) {
          out.push({ day, subjectName: csv[1], startTime: s, endTime: e });
          continue;
        }
      }
      const dm = line.match(/^(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b\s*[:\-|,]?\s*(.+)$/i);
      if (!dm) continue;
      const day = parseDay(dm[1]);
      const tm = dm[2].match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|–)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
      if (day !== null && tm) {
        const s = to24Time(tm[1]);
        const e = to24Time(tm[2]);
        const subj = dm[2].replace(tm[0], "").replace(/^[\s:\-|]+|[\s:\-|]+$/g, "").trim();
        if (s && e && subj) out.push({ day, subjectName: subj, startTime: s, endTime: e });
      }
    }
    return out;
  }

  function addSlots(parsed) {
    let added = 0;
    for (const item of parsed) {
      let sub = state.subjects.find(
        (s) => (s.code && s.code.toLowerCase() === item.subjectName.toLowerCase()) ||
               s.name.toLowerCase() === item.subjectName.toLowerCase()
      );
      if (!sub) {
        const short = item.subjectName.length <= 6 && /^[a-z0-9]+$/i.test(item.subjectName);
        sub = {
          id: uid(), name: item.subjectName, code: short ? item.subjectName.toUpperCase() : "",
          attended: 0, total: 0, target: null, days: [], color: PALETTE[state.subjects.length % PALETTE.length]
        };
        state.subjects.push(sub);
      }
      if (!Array.isArray(sub.days)) sub.days = [];
      if (!sub.days.includes(item.day)) sub.days.push(item.day);

      const dup = state.schedule.some(
        (x) => x.day === item.day && x.subjectId === sub.id && x.startTime === item.startTime && x.endTime === item.endTime
      );
      if (!dup) {
        state.schedule.push({
          id: uid("slot_"), day: item.day, subjectId: sub.id, subjectName: sub.name,
          startTime: item.startTime, endTime: item.endTime
        });
        added++;
      }
    }
    state.schedule.sort((a, b) => (a.day - b.day) || a.startTime.localeCompare(b.startTime));
    saveState();
    render();
    return added;
  }

  // ---------- Rendering ----------

  function applyTheme() {
    const isDark = state.settings.theme === "dark";
    document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
    window.AndroidBridge?.setTheme?.(isDark);
  }

  function renderHeader() {
    $("headerSub").textContent = new Date().toLocaleDateString(undefined, {
      weekday: "short", month: "short", day: "numeric"
    });
    const pill = $("liveClassBadge");
    const dow = new Date().getDay();
    const min = nowMin();
    const todaySlots = state.schedule.filter((s) => s.day === dow).sort((a, b) => toMin(a.startTime) - toMin(b.startTime));
    const current = todaySlots.find((s) => toMin(s.startTime) <= min && min < toMin(s.endTime));
    if (current) {
      pill.textContent = `In ${current.subjectName} · ends ${current.endTime}`;
      pill.classList.remove("hidden");
      return;
    }
    const next = todaySlots.find((s) => toMin(s.startTime) > min);
    if (next) {
      pill.textContent = `Next: ${next.subjectName} ${next.startTime}`;
      pill.classList.remove("hidden");
      return;
    }
    pill.classList.add("hidden");
  }

  function renderCheckinQueue() {
    const box = $("checkinQueue");
    if (state.settings.postClassPrompts === false) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    const dow = new Date().getDay();
    const min = nowMin();
    const resolved = new Set(state.resolvedSlots?.[todayKey()] || []);
    const due = state.schedule
      .filter((s) => s.day === dow && !resolved.has(s.id) && toMin(s.endTime) <= min)
      .sort((a, b) => toMin(a.endTime) - toMin(b.endTime));

    if (!due.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }

    box.classList.remove("hidden");
    box.innerHTML = due.map((slot) => {
      const sub = state.subjects.find((x) => x.id === slot.subjectId);
      const name = sub ? sub.name : slot.subjectName;
      return `
        <article class="checkin-card">
          <div>
            <div class="checkin-title">Class ended: ${esc(name)}</div>
            <div class="checkin-sub">${esc(slot.startTime)} – ${esc(slot.endTime)} · Did you attend?</div>
          </div>
          <div class="checkin-btns">
            <button type="button" class="tap-btn present checkin-btn" data-slot="${esc(slot.id)}" data-sub="${esc(slot.subjectId)}" data-status="present">✓ Attended</button>
            <button type="button" class="tap-btn absent checkin-btn" data-slot="${esc(slot.id)}" data-sub="${esc(slot.subjectId)}" data-status="absent">✕ Missed</button>
            <button type="button" class="tap-btn off checkin-btn" data-slot="${esc(slot.id)}" data-sub="${esc(slot.subjectId)}" data-status="off">⊘ Cancelled</button>
          </div>
        </article>
      `;
    }).join("");
  }

  function renderHome() {
    const aim = Number(state.settings.globalAim) || 75;
    const thresh = Number(state.settings.alertThreshold) || 75;
    const dow = new Date().getDay();

    const totalA = state.subjects.reduce((s, x) => s + x.attended, 0);
    const totalT = state.subjects.reduce((s, x) => s + x.total, 0);
    const ov = calcStats(totalA, totalT, aim, thresh);

    $("overallPct").textContent = ov.pctText;
    $("overallCounts").textContent = `${totalA} / ${totalT} classes`;
    $("overallAdvice").innerHTML = ov.insightHtml;
    $("overallAimChip").textContent = `Aim ${aim}%`;

    const ring = $("overallRing");
    const p = ov.pct === null ? 0 : Math.min(100, Math.max(0, ov.pct));
    ring.style.strokeDashoffset = String(RING_C * (1 - p / 100));
    ring.style.stroke = ov.status === "danger" ? "var(--danger)" : ov.status === "warn" ? "var(--warn)" : "var(--safe)";

    // Alert Banner
    const critical = [];
    const warn = [];
    for (const s of state.subjects) {
      const st = calcStats(s.attended, s.total, s.target || aim, thresh);
      if (st.pct === null) continue;
      if (st.isCritical) critical.push(`${s.code || s.name} (${st.pctText})`);
      else if (st.isBelowAim) warn.push(`${s.code || s.name} (${st.pctText})`);
    }

    const banner = $("alertBanner");
    if (critical.length || warn.length) {
      const isCrit = critical.length > 0;
      banner.className = `alert-card ${isCrit ? "" : "warn"}`;
      banner.innerHTML = `
        <div>
          <strong>${isCrit ? `Below ${thresh}% Alert` : `Below ${aim}% Aim`}</strong>
          <span>${esc((isCrit ? critical : warn).join(" · "))}</span>
        </div>
        <button type="button" class="text-action" id="jumpRiskBtn">View</button>
      `;
      $("jumpRiskBtn")?.addEventListener("click", () => {
        homeFilter = "risk";
        renderHome();
      });
    } else {
      banner.className = "alert-card hidden";
      banner.innerHTML = "";
    }

    // Counts
    const todaySubs = state.subjects.filter((s) => Array.isArray(s.days) && s.days.includes(dow));
    const riskSubs = state.subjects.filter((s) => {
      const st = calcStats(s.attended, s.total, s.target || aim, thresh);
      return st.pct !== null && (st.isCritical || st.isBelowAim);
    });

    $("countAll").textContent = String(state.subjects.length);
    $("countToday").textContent = String(todaySubs.length);
    $("countRisk").textContent = String(riskSubs.length);

    document.querySelectorAll(".seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.filter === homeFilter);
    });

    const listEl = $("subjectsList");
    const emptyEl = $("emptyState");
    if (!state.subjects.length) {
      listEl.innerHTML = "";
      emptyEl.classList.remove("hidden");
      return;
    }
    emptyEl.classList.add("hidden");

    const shown = homeFilter === "today" ? todaySubs : homeFilter === "risk" ? riskSubs : state.subjects;
    if (!shown.length) {
      listEl.innerHTML = `<div class="empty-box"><p>No subjects match this filter.</p></div>`;
      return;
    }

    listEl.innerHTML = shown.map((s) => {
      const sAim = s.target || aim;
      const st = calcStats(s.attended, s.total, sAim, thresh);
      const w = st.pct === null ? 0 : Math.min(100, Math.max(0, st.pct));
      const color = st.status === "danger" ? "var(--danger)" : st.status === "warn" ? "var(--warn)" : "var(--safe)";
      const nextP = (((s.attended + 1) / (s.total + 1)) * 100).toFixed(0);
      const nextA = ((s.attended / (s.total + 1)) * 100).toFixed(0);

      return `
        <article class="subject-card ${st.isCritical ? "at-risk" : ""}">
          <div class="sub-head" data-edit-id="${esc(s.id)}">
            <div class="sub-left">
              <span class="sub-dot" style="background:${esc(s.color || "#2563EB")}"></span>
              <div>
                <h3 class="sub-name">${esc(s.name)}</h3>
                <div class="sub-meta">${s.code ? esc(s.code) + " · " : ""}Aim ${sAim}% · Tap to edit</div>
              </div>
            </div>
            <div class="sub-pct-col">
              <div class="sub-pct tabular">${st.pctText}</div>
              <span class="status-tag ${st.status}">${esc(st.statusLabel)}</span>
            </div>
          </div>

          <div>
            <div class="bar-track">
              <div class="bar-fill" style="width:${w}%;background:${color}"></div>
              <div class="bar-tick" style="left:${Math.min(98, Math.max(2, sAim))}%"></div>
            </div>
            <div class="sub-counts-row">
              <span class="tabular">${s.attended}/${s.total} attended</span>
              <span class="tabular">If +1: ${nextP}% · If miss: ${nextA}%</span>
            </div>
          </div>

          <div class="sub-insight ${st.isCritical ? "danger" : ""}">${st.insightHtml}</div>

          <div class="sub-actions">
            <button type="button" class="tap-btn present sub-act" data-id="${esc(s.id)}" data-status="present">✓ Present</button>
            <button type="button" class="tap-btn absent sub-act" data-id="${esc(s.id)}" data-status="absent">✕ Absent</button>
            <button type="button" class="tap-btn off sub-act" data-id="${esc(s.id)}" data-status="off">Off</button>
          </div>
        </article>
      `;
    }).join("");
  }

  function renderTimetable() {
    $("postClassPromptToggle").checked = state.settings.postClassPrompts !== false;
    document.querySelectorAll("#timetableDayStrip .day-chip").forEach((c) => {
      c.classList.toggle("active", Number(c.dataset.day) === selectedDay);
    });

    const slots = state.schedule.filter((s) => s.day === selectedDay);
    const list = $("dayScheduleList");
    if (!slots.length) {
      list.innerHTML = `<div class="empty-box"><p>No classes scheduled for ${DAY_NAMES[selectedDay]}.</p></div>`;
    } else {
      list.innerHTML = slots.map((slot) => {
        const sub = state.subjects.find((x) => x.id === slot.subjectId);
        return `
          <div class="slot-card">
            <div>
              <strong>${esc(sub ? sub.name : slot.subjectName)}</strong>
              <div class="card-sub tabular">${esc(slot.startTime)} – ${esc(slot.endTime)}</div>
            </div>
            <button type="button" class="text-action del-slot-btn" data-id="${esc(slot.id)}">Remove</button>
          </div>
        `;
      }).join("");
    }

    const sug = $("slotSubjectSuggestions");
    if (sug) {
      sug.innerHTML = state.subjects.map((s) => `<option value="${esc(s.code || s.name)}">`).join("");
    }
  }

  function renderSettings() {
    const aim = Number(state.settings.globalAim) || 75;
    $("settingsAimVal").textContent = `${aim}%`;
    $("aimSlider").value = String(aim);
    $("alertThresholdInput").value = String(state.settings.alertThreshold || 75);

    document.querySelectorAll(".preset-pill").forEach((p) => {
      p.classList.toggle("active", Number(p.dataset.aim) === aim);
    });

    const permEl = $("permStatusText");
    if (window.AndroidBridge?.getPermissionStatus) {
      try {
        const p = JSON.parse(window.AndroidBridge.getPermissionStatus());
        permEl.textContent = `Notifications: ${p.notifications ? "Allowed" : "Off"} · Exact Class Alarms: ${p.exactAlarms ? "Allowed" : "Needs access"}`;
      } catch (_) {}
    } else {
      permEl.textContent = "Native Android notification bridge active in APK.";
    }

    const list = $("historyList");
    if (!state.history.length) {
      list.innerHTML = `<li class="history-item"><span class="card-sub">No activity yet.</span></li>`;
    } else {
      list.innerHTML = state.history.slice(0, 25).map((h) => {
        const label = h.status === "present" ? "Present" : h.status === "absent" ? "Absent" : "Cancelled";
        return `
          <li class="history-item">
            <div>
              <strong>${esc(h.subjectName)}</strong>
              <div class="card-sub">${esc(h.date)} · ${label}</div>
            </div>
            <button type="button" class="text-action undo-log-btn" data-id="${esc(h.id)}">Undo</button>
          </li>
        `;
      }).join("");
    }
  }

  function render() {
    applyTheme();
    renderHeader();
    renderCheckinQueue();
    renderHome();
    renderTimetable();
    renderSettings();
    scheduleTimer();
  }

  function scheduleTimer() {
    if (nextTimer) clearTimeout(nextTimer);
    if (state.settings.postClassPrompts === false) return;
    const dow = new Date().getDay();
    const resolved = new Set(state.resolvedSlots?.[todayKey()] || []);
    const now = new Date();
    const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();

    const next = state.schedule
      .filter((s) => s.day === dow && !resolved.has(s.id))
      .map((s) => {
        const [h, m] = s.endTime.split(":").map(Number);
        return (h * 3600 + m * 60 - nowSec) * 1000;
      })
      .filter((ms) => ms > 0)
      .sort((a, b) => a - b)[0];

    if (next) {
      nextTimer = setTimeout(() => { renderCheckinQueue(); renderHeader(); scheduleTimer(); }, Math.min(next + 200, 3600000));
    }
  }

  // ---------- Toast ----------

  function showToast(msg, actionText, onAction) {
    const stack = $("toastContainer");
    const el = document.createElement("div");
    el.className = "toast";
    const span = document.createElement("span");
    span.textContent = msg;
    el.appendChild(span);

    if (actionText && onAction) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action";
      btn.textContent = actionText;
      btn.onclick = () => { onAction(); el.remove(); };
      el.appendChild(btn);
    }
    stack.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  // ---------- Sheets & Navigation ----------

  function switchTab(tab) {
    activeTab = tab;
    haptic();
    document.querySelectorAll(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.tab === tab));
    $("viewHome").classList.toggle("active", tab === "home");
    $("viewTimetable").classList.toggle("active", tab === "timetable");
    $("viewSettings").classList.toggle("active", tab === "settings");
    $("fabAddBtn").classList.toggle("hidden", tab === "settings");
  }

  function openSubjectSheet(sub = null) {
    $("subjectSheetTitle").textContent = sub ? "Edit Subject" : "Add Subject";
    $("subjectIdInput").value = sub ? sub.id : "";
    $("subjectNameInput").value = sub ? sub.name : "";
    $("subjectCodeInput").value = sub ? sub.code || "" : "";
    $("subjectTargetInput").value = sub && sub.target ? sub.target : "";
    $("subjectAttendedInput").value = sub ? sub.attended : 0;
    $("subjectTotalInput").value = sub ? sub.total : 0;

    const days = sub && Array.isArray(sub.days) ? sub.days : [1, 2, 3, 4, 5];
    document.querySelectorAll("#daysPicker .day-pill").forEach((p) => {
      p.classList.toggle("selected", days.includes(Number(p.dataset.day)));
    });
    const col = sub?.color || PALETTE[0];
    document.querySelectorAll("#colorPicker .color-dot").forEach((d) => {
      d.classList.toggle("selected", d.dataset.color === col);
    });
    $("deleteSubjectBtn").classList.toggle("hidden", !sub);
    $("subjectSheet").showModal();
  }

  function openSlotSheet() {
    $("slotDayInput").value = String(selectedDay);
    $("slotSubjectInput").value = "";
    $("slotSheet").showModal();
  }

  // ---------- Events ----------

  function bindEvents() {
    $("themeToggleBtn").addEventListener("click", () => {
      haptic();
      state.settings.theme = state.settings.theme === "dark" ? "light" : "dark";
      saveState();
      applyTheme();
    });

    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    $("fabAddBtn").addEventListener("click", () => {
      haptic();
      if (activeTab === "timetable") openSlotSheet();
      else openSubjectSheet();
    });

    $("emptyAddBtn").addEventListener("click", () => openSubjectSheet());
    $("openAddSlotBtn").addEventListener("click", openSlotSheet);
    $("markAllTodayBtn").addEventListener("click", markAllTodayPresent);

    document.querySelectorAll(".seg-btn").forEach((b) => {
      b.addEventListener("click", () => {
        haptic();
        homeFilter = b.dataset.filter;
        renderHome();
      });
    });

    $("checkinQueue").addEventListener("click", (e) => {
      const btn = e.target.closest(".checkin-btn");
      if (!btn) return;
      applyCheckin(btn.dataset.slot, btn.dataset.sub, btn.dataset.status);
    });

    $("subjectsList").addEventListener("click", (e) => {
      const act = e.target.closest(".sub-act");
      if (act) {
        markSubject(act.dataset.id, act.dataset.status);
        return;
      }
      const head = e.target.closest("[data-edit-id]");
      if (head) {
        const sub = state.subjects.find((s) => s.id === head.dataset.editId);
        if (sub) openSubjectSheet(sub);
      }
    });

    // Sheets close
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => $(btn.dataset.close)?.close());
    });

    $("daysPicker").addEventListener("click", (e) => {
      const p = e.target.closest(".day-pill");
      if (p) p.classList.toggle("selected");
    });

    $("colorPicker").addEventListener("click", (e) => {
      const d = e.target.closest(".color-dot");
      if (!d) return;
      document.querySelectorAll("#colorPicker .color-dot").forEach((x) => x.classList.remove("selected"));
      d.classList.add("selected");
    });

    $("subjectForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const id = $("subjectIdInput").value || null;
      const name = $("subjectNameInput").value.trim();
      if (!name) return;
      const code = $("subjectCodeInput").value.trim().toUpperCase();
      const total = Math.max(0, Number($("subjectTotalInput").value) || 0);
      const attended = Math.min(total, Math.max(0, Number($("subjectAttendedInput").value) || 0));
      const tRaw = $("subjectTargetInput").value.trim();
      const target = tRaw ? Math.min(100, Math.max(1, Number(tRaw))) : null;
      const days = Array.from(document.querySelectorAll("#daysPicker .day-pill.selected")).map((x) => Number(x.dataset.day));
      const color = document.querySelector("#colorPicker .color-dot.selected")?.dataset.color || PALETTE[0];

      if (id) {
        const s = state.subjects.find((x) => x.id === id);
        if (s) Object.assign(s, { name, code, attended, total, target, days, color });
      } else {
        state.subjects.push({ id: uid(), name, code, attended, total, target, days, color });
      }
      saveState();
      render();
      $("subjectSheet").close();
    });

    $("deleteSubjectBtn").addEventListener("click", () => {
      const id = $("subjectIdInput").value;
      if (!id) return;
      state.subjects = state.subjects.filter((s) => s.id !== id);
      state.schedule = state.schedule.filter((x) => x.subjectId !== id);
      state.history = state.history.filter((h) => h.subjectId !== id);
      saveState();
      render();
      $("subjectSheet").close();
      showToast("Subject deleted");
    });

    // Timetable events
    $("timetableDayStrip").addEventListener("click", (e) => {
      const chip = e.target.closest(".day-chip");
      if (!chip) return;
      haptic();
      selectedDay = Number(chip.dataset.day);
      renderTimetable();
    });

    $("addSlotForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const day = Number($("slotDayInput").value);
      const subjectName = $("slotSubjectInput").value.trim();
      const startTime = $("slotStartInput").value;
      const endTime = $("slotEndInput").value;
      if (!subjectName || !startTime || !endTime) return;
      selectedDay = day;
      addSlots([{ day, subjectName, startTime, endTime }]);
      $("slotSheet").close();
      showToast("Class added to timetable");
    });

    $("dayScheduleList").addEventListener("click", (e) => {
      const btn = e.target.closest(".del-slot-btn");
      if (!btn) return;
      state.schedule = state.schedule.filter((s) => s.id !== btn.dataset.id);
      saveState();
      render();
    });

    $("postClassPromptToggle").addEventListener("change", (e) => {
      state.settings.postClassPrompts = e.target.checked;
      saveState();
      render();
    });

    $("testNativeNotifBtn").addEventListener("click", () => {
      haptic();
      const sub = state.subjects[0] || { id: "demo", name: "Sample Class (DBMS)" };
      if (window.AndroidBridge?.showTestClassNotification) {
        window.AndroidBridge.showTestClassNotification(sub.id, sub.name, "09:00", "10:00");
        showToast("Check your Android notification shade!");
      } else {
        showToast("Test notification works inside the Android APK.");
      }
    });

    $("scheduleFileInput").addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const parsed = parseScheduleText(await f.text());
      const added = addSlots(parsed);
      $("scheduleImportFeedback").textContent = added ? `Imported ${added} class slots.` : "No valid slots found in file.";
      e.target.value = "";
    });

    $("importScheduleTextBtn").addEventListener("click", () => {
      const parsed = parseScheduleText($("schedulePasteInput").value);
      const added = addSlots(parsed);
      if (added) $("schedulePasteInput").value = "";
      $("scheduleImportFeedback").textContent = added ? `Imported ${added} class slots.` : "Use format: Mon, DBMS, 09:00, 10:00";
    });

    // Settings events
    document.querySelectorAll(".preset-pill").forEach((p) => {
      p.addEventListener("click", () => {
        haptic();
        state.settings.globalAim = Number(p.dataset.aim);
        saveState();
        render();
      });
    });

    $("aimSlider").addEventListener("input", (e) => {
      state.settings.globalAim = Number(e.target.value);
      saveState();
      render();
    });

    $("alertThresholdInput").addEventListener("change", (e) => {
      state.settings.alertThreshold = Math.min(95, Math.max(50, Number(e.target.value) || 75));
      saveState();
      render();
    });

    $("openNotifSettingsBtn").addEventListener("click", () => window.AndroidBridge?.openNotificationSettings?.());
    $("openAlarmSettingsBtn").addEventListener("click", () => window.AndroidBridge?.openExactAlarmSettings?.());

    $("historyList").addEventListener("click", (e) => {
      const btn = e.target.closest(".undo-log-btn");
      if (!btn) return;
      const idx = state.history.findIndex((h) => h.id === btn.dataset.id);
      if (idx === -1) return;
      const entry = state.history[idx];
      const sub = state.subjects.find((s) => s.id === entry.subjectId);
      if (sub) {
        if (entry.status === "present") { sub.attended = Math.max(0, sub.attended - 1); sub.total = Math.max(0, sub.total - 1); }
        else if (entry.status === "absent") { sub.total = Math.max(0, sub.total - 1); }
      }
      state.history.splice(idx, 1);
      saveState();
      render();
    });

    $("exportCsvBtn").addEventListener("click", () => {
      const rows = [["Date", "Subject", "Status"]].concat(state.history.map((h) => [h.date, h.subjectName, h.status]));
      const blob = new Blob([rows.map((r) => r.join(",")).join("\n")], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `attendance-${todayKey()}.csv`;
      a.click();
    });

    $("exportJsonBtn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `presence-backup-${todayKey()}.json`;
      a.click();
    });

    $("importJsonInput").addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const p = JSON.parse(await f.text());
        const base = defaultState();
        state = {
          settings: { ...base.settings, ...(p.settings || {}) },
          subjects: Array.isArray(p.subjects) ? p.subjects : [],
          schedule: Array.isArray(p.schedule) ? p.schedule : [],
          resolvedSlots: p.resolvedSlots || {},
          history: Array.isArray(p.history) ? p.history : []
        };
        saveState();
        render();
        showToast("Backup restored");
      } catch (_) {
        showToast("Invalid backup file");
      }
      e.target.value = "";
    });

    $("resetDataBtn").addEventListener("click", () => {
      if (!confirm("Reset all subjects, timetable, and logs?")) return;
      state = defaultState();
      saveState();
      render();
      showToast("All data reset");
    });
  }

  // ---------- Boot ----------

  function boot() {
    window.__presenceApplyFromNative = (slotId, subjectId, status) => {
      applyCheckin(slotId, subjectId, status);
    };
    loadState();
    bindEvents();
    consumeNativeActions();
    render();
    syncNative();

    setInterval(() => { renderHeader(); renderCheckinQueue(); scheduleTimer(); }, 20000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        consumeNativeActions();
        render();
      }
    });
  }

  boot();
})();
