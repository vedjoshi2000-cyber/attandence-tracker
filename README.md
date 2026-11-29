# Presence — Minimal Attendance Tracker (Web + Android)

**Presence** is a minimal, student-friendly attendance calculator designed for daily tracking with **75% attendance alerts**, bunk/recovery math, timetable-triggered post-class check-ins, and **Gemini Pro** integration.

## Repository Structure

- **[`web/`](web/)** — Browser & PWA version with a zero-dependency Python local server, natural-language command bar, timetable uploader, and local disk sync.
- **[`android/`](android/)** — Native Android Kotlin + WebView app wrapping the web UI with exact-time `AlarmManager` notifications, notification shade action buttons (**Attended**, **Missed**, **Cancelled**), and native `75%` drop alerts.
- **[`.github/workflows/build-apk.yml`](.github/workflows/build-apk.yml)** — Automated GitHub Actions workflow that builds the Android debug APK on push.

## Key Features

- **Subject & Daily Attendance Tracking**: Mark **Present**, **Absent**, or **Off / Cancelled** with instant **Undo**, activity log, and CSV/JSON export.
- **Attendance Aim & 75% Alert System**: Configurable target percentage (default `75%`, quick presets `75% / 80% / 85%`), live **"If attend / If miss"** previews, safe-to-skip / recovery class counts, and prominent alerts when any subject drops to or below `75%`.
- **Class Schedule & Exact-Time Check-Ins**: Upload CSV/JSON timetables, paste schedule text, or extract from a timetable photo; prompts right after each class ends with **Attended**, **Missed**, or **Cancelled**.
- **Gemini Pro Sync & AI Command Bar**: Works offline with smart natural-language parsing (or voice input), supports a custom **Gemini Gem** 1-tap sync link for Jio Gemini Pro users, and optionally connects directly to a Google AI Studio Gemini API key.

## Quick Start

### Web (`web/`)

Run using Python 3 (no extra packages required):

```powershell
cd web
python server.py
```

Or double-click `web/start_app.bat` on Windows. The app opens at `http://127.0.0.1:8765/`.

### Android (`android/`)

Build the debug APK using Gradle (requires JDK 17 and Android SDK 34):

```powershell
cd android
gradle assembleDebug
```

Or run `android/build_apk.bat` on Windows. The compiled APK is generated at `android/app/build/outputs/apk/debug/app-debug.apk`.
