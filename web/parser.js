/**
 * Natural language attendance parser, Gemini API client, and Jio Gemini Pro Gem bridge helpers.
 * Designed to work both in browser (window.PresenceAI) and Node/test contexts if needed.
 */
(function (root) {
  "use strict";

  const PRESENT_WORDS = /\b(present|attended|went|p|yes|in|here)\b/i;
  const ABSENT_WORDS = /\b(absent|missed|bunked|bunk|skipped|skip|a|no)\b/i;
  const OFF_WORDS = /\b(off|cancelled|canceled|holiday|no\s*class)\b/i;

  function normalize(str) {
    return String(str || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Match a user-supplied subject fragment against existing subjects by code, exact name, or fuzzy substring.
   */
  function matchSubject(query, subjects) {
    const q = normalize(query);
    if (!q || !subjects || !subjects.length) return null;

    // 1. Exact code match
    let found = subjects.find((s) => s.code && normalize(s.code) === q);
    if (found) return found;

    // 2. Exact name match
    found = subjects.find((s) => normalize(s.name) === q);
    if (found) return found;

    // 3. Word-level or prefix/substring match (prefer longest matching name/code)
    const scored = subjects
      .map((s) => {
        const name = normalize(s.name);
        const code = normalize(s.code || "");
        let score = 0;
        if (code && (q.includes(code) || code.includes(q))) score = Math.max(score, code.length + 10);
        if (name.includes(q)) score = Math.max(score, q.length + 5);
        if (q.includes(name)) score = Math.max(score, name.length + 5);
        const qWords = q.split(" ").filter((w) => w.length >= 2);
        const nameWords = name.split(" ");
        const overlap = qWords.filter((w) => nameWords.some((nw) => nw.startsWith(w))).length;
        if (overlap > 0) score = Math.max(score, overlap * 6);
        return { s, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    return scored.length ? scored[0].s : null;
  }

  /**
   * Parse structured deep-link / Gemini sync actions like:
   *   "present:DBMS;absent:OS" or "ATTENDLY: present DBMS, absent OS"
   */
  function parseStructuredActionString(raw, subjects) {
    let text = String(raw || "").trim();
    if (!text) return null;

    // Extract ai_action query param if user pasted a full URL from Gemini
    const urlMatch = text.match(/[?&]ai_action=([^&\s]+)/i);
    if (urlMatch) {
      try {
        text = decodeURIComponent(urlMatch[1].replace(/\+/g, " "));
      } catch (_) {
        text = urlMatch[1];
      }
    }

    text = text.replace(/^attendly\s*:\s*/i, "").trim();

    // Check key:value pair syntax (present:DBMS;absent:OS)
    if (/^(present|absent|off)\s*:/i.test(text)) {
      const parts = text.split(/[;|]+/).map((p) => p.trim()).filter(Boolean);
      const actions = [];
      for (const part of parts) {
        const m = part.match(/^(present|absent|off)\s*:\s*(.+)$/i);
        if (!m) continue;
        const status = m[1].toLowerCase();
        const targets = m[2].split(/,|\band\b/i).map((t) => t.trim()).filter(Boolean);
        for (const t of targets) {
          if (/^all(\s+today)?$/i.test(t)) {
            actions.push({ type: "mark_today_all", status });
          } else {
            const sub = matchSubject(t, subjects);
            if (sub) {
              actions.push({ type: "mark", subjectId: sub.id, subjectName: sub.name, status });
            } else {
              actions.push({ type: "unmatched", query: t, status });
            }
          }
        }
      }
      if (actions.length) return { actions };
    }

    return null;
  }

  /**
   * Offline natural language command parser.
   */
  function parseNaturalCommand(input, subjects) {
    const raw = String(input || "").trim();
    if (!raw) return { actions: [], reply: "Type a command like 'Present in DBMS'." };

    // 1. Try structured sync / URL syntax first
    const structured = parseStructuredActionString(raw, subjects);
    if (structured) return structured;

    const lower = raw.toLowerCase();

    // 2. Queries ("status check", "what can I skip?", "how is my attendance")
    if (/\b(what can i (skip|bunk)|bunk|skip\s*check|how many.*skip|safe to miss)\b/i.test(lower)) {
      return { actions: [{ type: "query", intent: "skip" }] };
    }
    if (/\b(status|summary|how is my attendance|overview|report|alert|risk)\b/i.test(lower)) {
      return { actions: [{ type: "query", intent: "status" }] };
    }

    // 3. Add subject commands: "add subject DBMS", "add DBMS, OS, Maths", "add CN target 80"
    if (/^\s*(add|create|new)\b/i.test(lower)) {
      const targetMatch = raw.match(/\b(?:target|aim|goal)\s*(\d{2,3})%?/i);
      const target = targetMatch ? Math.min(100, Math.max(1, Number(targetMatch[1]))) : null;
      let cleaned = raw
        .replace(/^\s*(add|create|new)\s*(subjects?|courses?|class(?:es)?)?\s*/i, "")
        .replace(/\b(?:with\s*)?(?:target|aim|goal)\s*\d{2,3}%?/i, "")
        .trim();

      const names = cleaned
        .split(/,|\band\b/i)
        .map((s) => s.trim())
        .filter(Boolean);

      if (names.length) {
        const actions = names.map((entry) => {
          const codeMatch = entry.match(/^(.+?)\s*\(([^)]+)\)$/);
          if (codeMatch) {
            return { type: "add", name: codeMatch[1].trim(), code: codeMatch[2].trim(), target };
          }
          return { type: "add", name: entry, code: entry.length <= 6 ? entry.toUpperCase() : "", target };
        });
        return { actions };
      }
    }

    // 4. Bulk today commands: "attended all today", "all present", "missed all today"
    if (/\b(all|everything|every\s*class)\b/i.test(lower) && (PRESENT_WORDS.test(lower) || ABSENT_WORDS.test(lower) || OFF_WORDS.test(lower))) {
      let status = "present";
      if (OFF_WORDS.test(lower)) status = "off";
      else if (ABSENT_WORDS.test(lower)) status = "absent";
      return { actions: [{ type: "mark_today_all", status }] };
    }

    // 5. Clause-by-clause subject marking:
    //    e.g., "Present in DBMS and OS, absent in Maths" or "DBMS present, OS absent"
    const clauses = raw
      .split(/[,;]+|\bthen\b/i)
      .map((c) => c.trim())
      .filter(Boolean);

    const actions = [];
    let lastStatus = null;

    for (const clause of clauses) {
      let status = null;
      if (OFF_WORDS.test(clause)) status = "off";
      else if (ABSENT_WORDS.test(clause)) status = "absent";
      else if (PRESENT_WORDS.test(clause)) status = "present";
      else status = lastStatus;

      if (!status) continue;
      lastStatus = status;

      // Strip status keywords & filler words to isolate subject names
      const stripped = clause
        .replace(/\b(mark|marked|set|i|was|am|today|yesterday|for|in|class|classes|lecture|lectures|please|hey|gemini)\b/gi, " ")
        .replace(PRESENT_WORDS, " ")
        .replace(ABSENT_WORDS, " ")
        .replace(OFF_WORDS, " ")
        .replace(/\s+/g, " ")
        .trim();

      const candidateParts = stripped
        .split(/\band\b|&|\+/i)
        .map((p) => p.trim())
        .filter(Boolean);

      for (const part of candidateParts) {
        const sub = matchSubject(part, subjects);
        if (sub) {
          actions.push({ type: "mark", subjectId: sub.id, subjectName: sub.name, status });
        } else {
          actions.push({ type: "unmatched", query: part, status });
        }
      }
    }

    if (actions.length) return { actions };

    // 6. Fallback: see if a single subject was mentioned alongside a status anywhere
    const fallbackSub = subjects.find((s) => {
      const n = normalize(s.name);
      const c = normalize(s.code);
      const l = normalize(raw);
      return (c && l.includes(c)) || (n && l.includes(n));
    });
    if (fallbackSub) {
      const status = OFF_WORDS.test(lower) ? "off" : ABSENT_WORDS.test(lower) ? "absent" : "present";
      return { actions: [{ type: "mark", subjectId: fallbackSub.id, subjectName: fallbackSub.name, status }] };
    }

    return {
      actions: [],
      reply: 'Could not match that. Try "Present in DBMS, absent in OS" or "Attended all today".'
    };
  }

  /**
   * Call Gemini API directly when user provides a Google AI Studio API key.
   */
  async function callGeminiCommandParser(apiKey, model, userText, subjects, globalAim) {
    const subjectCatalog = subjects.map((s) => ({
      id: s.id,
      name: s.name,
      code: s.code || "",
      attended: s.attended,
      total: s.total,
      target: s.target || globalAim
    }));

    const systemPrompt = [
      "You are the built-in assistant for Presence, a student attendance tracker.",
      "Interpret the user's message and return ONLY valid JSON matching this schema:",
      "{",
      '  "actions": [',
      '    { "type": "mark", "subjectId": "<id>", "status": "present" | "absent" | "off" },',
      '    { "type": "mark_today_all", "status": "present" | "absent" | "off" },',
      '    { "type": "add", "name": "<name>", "code": "<optional short code>", "target": <number or null> },',
      '    { "type": "query", "intent": "status" | "skip" }',
      "  ],",
      '  "reply": "<concise helpful 1-sentence confirmation or answer>"',
      "}",
      `Global aim: ${globalAim}%. Current subjects: ${JSON.stringify(subjectCatalog)}.`,
      "Match subjects flexibly by name, abbreviation, or typo. If the user asks a question about skipping or status, include a query action and answer concisely in reply."
    ].join("\n");

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || "gemini-2.5-flash")}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: systemPrompt + "\n\nUser message: " + userText }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json"
        }
      })
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 140)}`);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("Empty response from Gemini API.");
    return JSON.parse(text);
  }

  /**
   * Build custom Gem instructions tailored to the user's Jio Gemini Pro app.
   */
  function buildGeminiGemInstructions(subjects, globalAim, appUrl) {
    const cleanUrl = (appUrl || "http://localhost:8765/").split("?")[0];
    const list = subjects.length
      ? subjects.map((s) => `- ${s.name}${s.code ? ` (${s.code})` : ""}: ${s.attended}/${s.total}`).join("\n")
      : "- (No subjects added yet)";

    return [
      "You are my personal Attendance Assistant connected to my Presence web app.",
      `My attendance aim is ${globalAim}% (alert threshold: 75%).`,
      "My subjects:",
      list,
      "",
      "Whenever I ask you to mark attendance (e.g. 'Mark DBMS present and OS absent' or 'Attended all today'):",
      "1. Confirm the classes briefly.",
      "2. Output a clickable 1-tap sync link formatted EXACTLY like:",
      `   ${cleanUrl}?ai_action=present:DBMS;absent:OS`,
      "   (Use status keys: present, absent, or off; separate multiple entries with ';'; use 'all' if I attended/missed all today.)",
      "3. Also output a copyable line starting with ATTENDLY:, e.g.:",
      "   ATTENDLY: present:DBMS;absent:OS"
    ].join("\n");
  }

  const DAY_MAP = {
    sun: 0, sunday: 0,
    mon: 1, monday: 1,
    tue: 2, tues: 2, tuesday: 2,
    wed: 3, wednesday: 3,
    thu: 4, thur: 4, thurs: 4, thursday: 4,
    fri: 5, friday: 5,
    sat: 6, saturday: 6
  };

  function to24HourTime(str) {
    const m = String(str || "").trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2] || 0);
    const meridiem = m[3] ? m[3].toLowerCase() : null;
    if (meridiem === "pm" && h < 12) h += 12;
    if (meridiem === "am" && h === 12) h = 0;
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }

  function parseDayToken(token) {
    const clean = String(token || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (clean in DAY_MAP) return DAY_MAP[clean];
    if (/^[0-6]$/.test(clean)) return Number(clean);
    return null;
  }

  /**
   * Parse CSV, JSON, or natural text schedule entries into normalized slot objects:
   * [{ day: 0..6, subjectName: string, startTime: "HH:MM", endTime: "HH:MM" }]
   */
  function parseScheduleText(raw) {
    const text = String(raw || "").trim();
    if (!text) return [];

    // 1. JSON array or { schedule: [...] }
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.schedule) ? parsed.schedule : [];
        const slots = [];
        for (const item of list) {
          const day = typeof item.day === "number" ? item.day : parseDayToken(item.day);
          const startTime = to24HourTime(item.startTime || item.start);
          const endTime = to24HourTime(item.endTime || item.end);
          const subjectName = String(item.subjectName || item.subject || "").trim();
          if (day !== null && startTime && endTime && subjectName) {
            slots.push({ day, subjectName, startTime, endTime });
          }
        }
        if (slots.length) return slots;
      } catch (_) {
        // fall through to CSV / text
      }
    }

    const slots = [];
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let currentDay = null;

    for (const line of lines) {
      // Skip CSV header
      if (/^day\s*,/i.test(line)) continue;

      // 2. CSV format: Day, Subject, Start, End
      const csvParts = line.split(",").map((p) => p.trim());
      if (csvParts.length >= 4) {
        const day = parseDayToken(csvParts[0]);
        const startTime = to24HourTime(csvParts[2]);
        const endTime = to24HourTime(csvParts[3]);
        const subjectName = csvParts[1];
        if (day !== null && startTime && endTime && subjectName) {
          slots.push({ day, subjectName, startTime, endTime });
          continue;
        }
      }

      // 3. Natural line format: "Mon: DBMS 09:00-10:00, OS 10:15-11:15" or "Tue Math 11:30 AM - 12:30 PM"
      let working = line;
      const dayMatch = working.match(/^\s*(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b\s*[:\-|,]?\s*/i);
      if (dayMatch) {
        currentDay = parseDayToken(dayMatch[1]);
        working = working.slice(dayMatch[0].length);
      }
      if (currentDay === null) continue;

      // Split multiple entries on the same line separated by comma or semicolon
      const segments = working.split(/[;,]+/).map((s) => s.trim()).filter(Boolean);
      for (const seg of segments) {
        const timeMatch = seg.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|–|—)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
        if (!timeMatch) continue;
        const startTime = to24HourTime(timeMatch[1]);
        const endTime = to24HourTime(timeMatch[2]);
        const subjectName = seg.replace(timeMatch[0], "").replace(/^[\s:\-|]+|[\s:\-|]+$/g, "").trim();
        if (startTime && endTime && subjectName) {
          slots.push({ day: currentDay, subjectName, startTime, endTime });
        }
      }
    }

    return slots;
  }

  /**
   * Extract timetable slots from a timetable screenshot/photo via Gemini Vision API.
   */
  async function parseScheduleImageWithGemini(apiKey, model, base64Data, mimeType) {
    const prompt = [
      "Extract all weekly classes from this timetable image.",
      "Return ONLY valid JSON matching:",
      '{ "slots": [ { "day": "Mon"|"Tue"|"Wed"|"Thu"|"Fri"|"Sat"|"Sun", "subject": "<subject name or code>", "startTime": "HH:MM", "endTime": "HH:MM" } ] }',
      "Use 24-hour HH:MM format for startTime and endTime."
    ].join("\n");

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model || "gemini-2.5-flash")}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mimeType || "image/png", data: base64Data } }
            ]
          }
        ],
        generationConfig: { temperature: 0.1, responseMimeType: "application/json" }
      })
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini Vision error (${res.status}): ${errText.slice(0, 120)}`);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("Empty response from Gemini Vision.");
    const parsed = JSON.parse(text);
    return parseScheduleText(JSON.stringify(parsed.slots || []));
  }

  function buildGeminiSchedulePrompt() {
    return [
      "Look at my uploaded timetable image/PDF and convert every weekly class into CSV lines with EXACT columns:",
      "day,subject,start_time,end_time",
      "Use 3-letter days (Mon, Tue, Wed, Thu, Fri, Sat, Sun) and 24-hour HH:MM times.",
      "Example:",
      "Mon,DBMS,09:00,10:00",
      "Mon,OS,10:15,11:15",
      "Output ONLY the CSV block so I can paste it directly into my Presence app."
    ].join("\n");
  }

  root.PresenceAI = {
    matchSubject,
    parseNaturalCommand,
    callGeminiCommandParser,
    buildGeminiGemInstructions,
    parseScheduleText,
    parseScheduleImageWithGemini,
    buildGeminiSchedulePrompt
  };
})(typeof window !== "undefined" ? window : globalThis);
