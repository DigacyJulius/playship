# PlayShip — Google Play Release Studio

A local web application for inspecting Android `.apk` and `.aab` builds, running Google Play Store pre-flight compliance checks, editing release tracks and store listings, and automating releases via the official Google Play Android Developer API v3 (`androidpublisher`).

## Features

- **Stage 1 — Build Inspection & Play Store Pre-Flight**: Parses binary `AndroidManifest.xml` (AXML for `.apk`, Protobuf for `.aab`), verifies signing certificates (`v1`/`v2`/`v3`), 64-bit native ABIs (`arm64-v8a`), target SDK levels, debuggable flags, size limits, and sensitive Play Store permissions.
- **Stage 2 — Play Console Auth**: Connects a Google Cloud Service Account JSON key in server memory (never echoed back to the browser) with live Play Console access verification and a one-time setup checklist.
- **Stage 3 — Release & Track**: Configures release tracks (`internal`, `alpha`, `beta`, `production`), release status (`completed`, `draft`, `inProgress`, `halted`), staged rollout percentages, in-app update priority, and localized release notes.
- **Stage 4 — Store Listing & Assets**: Edits localized title, short/full descriptions with live Play Store preview, and validates graphic dimensions (`512×512` icon, `1024×500` feature graphic, and phone screenshots).
- **Stage 5 — Automate & Publish**: Executes or simulates the full 7-step Play API transaction (`edits.insert` → upload → `tracks.update` → `listings.patch` → `images.upload` → `edits.validate` → `edits.commit`) with real-time SSE log streaming, dry-run validation, release history, and GitHub Actions / CLI export.

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:3456` in your browser.
