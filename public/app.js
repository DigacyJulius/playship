/**
 * PlayShip — Frontend Controller
 * Manages the 5-stage Google Play automated publishing studio.
 */

const LOCALE_OPTIONS = [
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'zh-CN', label: 'Chinese (Simplified)' },
  { code: 'zh-TW', label: 'Chinese (Traditional)' },
  { code: 'es-419', label: 'Spanish (Latin America)' },
  { code: 'ja-JP', label: 'Japanese' },
  { code: 'ko-KR', label: 'Korean' },
  { code: 'de-DE', label: 'German' },
  { code: 'fr-FR', label: 'French' },
  { code: 'pt-BR', label: 'Portuguese (Brazil)' },
];

const state = {
  stage: 'build',
  build: null,
  credentials: {
    connected: false,
    clientEmail: null,
    projectId: null,
  },
  track: 'internal',
  status: 'completed',
  rolloutPercent: 10,
  inAppUpdatePriority: 0,
  packageName: '',
  releaseName: '',
  releaseNotes: [
    {
      language: 'en-US',
      text: '• Performance improvements and bug fixes\n• Updated target SDK compliance for Android',
    },
  ],
  listing: {
    enabled: true,
    language: 'en-US',
    title: '',
    shortDescription: '',
    fullDescription: '',
  },
  assets: {
    icon: null,
    featureGraphic: null,
    phoneScreenshots: [],
  },
  cicdTab: 'gha',
  cicdData: {
    githubActionsYaml: '',
    cliScript: '',
  },
  publishing: false,
};

// ---- Helpers ----
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function showToast(message, type = 'info') {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, 3600);
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || data.message || `Request failed (${res.status})`);
  }
  return data;
}

// ---- Navigation ----
function switchStage(stage) {
  state.stage = stage;
  document.querySelectorAll('.stage-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.stage === stage);
  });
  document.querySelectorAll('.stage-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${stage}`);
  });

  if (stage === 'publish') renderPublishSummary();
  if (stage === 'history') loadReleaseHistory();
  if (stage === 'cicd') loadCicdExport();
}

function updateRailIndicators() {
  const nav1 = $('nav-stage-1');
  const nav2 = $('nav-stage-2');
  const nav3 = $('nav-stage-3');
  const nav4 = $('nav-stage-4');

  // Stage 1
  nav1.classList.remove('status-ready', 'status-warn', 'status-fail');
  if (state.build) {
    const c = state.build.compliance;
    if (c.blockers > 0) {
      nav1.classList.add('status-fail');
      $('rail-hint-build').textContent = `${c.blockers} blocker(s) found`;
    } else if (c.warnings > 0) {
      nav1.classList.add('status-warn');
      $('rail-hint-build').textContent = `${state.build.buildType.toUpperCase()} · ${c.warnings} warning(s)`;
    } else {
      nav1.classList.add('status-ready');
      $('rail-hint-build').textContent = `${state.build.buildType.toUpperCase()} · All checks pass`;
    }
    $('rail-pkg-name').textContent = state.packageName || state.build.manifest.packageName || 'Unknown package';
    $('rail-build-meta').textContent = `v${state.build.manifest.versionName || '?'} (code ${state.build.manifest.versionCode || '?'}) · ${state.build.fileSizeMB} MB`;
  } else {
    $('rail-hint-build').textContent = 'Upload .apk or .aab';
    $('rail-pkg-name').textContent = 'No build loaded';
    $('rail-build-meta').textContent = 'Drop an .apk or .aab in Stage 1';
  }

  // Stage 2
  nav2.classList.remove('status-ready', 'status-warn');
  if (state.credentials.connected) {
    nav2.classList.add('status-ready');
    $('rail-hint-auth').textContent = 'Service Account live';
  } else {
    nav2.classList.add('status-warn');
    $('rail-hint-auth').textContent = 'Sandbox mode';
  }

  // Stage 3
  const statusLabel =
    state.status === 'inProgress' ? `Rollout ${state.rolloutPercent}%` : state.status;
  $('rail-hint-release').textContent = `${state.track} · ${statusLabel}`;
  nav3.classList.toggle('status-ready', Boolean(state.packageName));

  // Stage 4
  const assetCount =
    (state.assets.icon ? 1 : 0) +
    (state.assets.featureGraphic ? 1 : 0) +
    state.assets.phoneScreenshots.length;
  $('rail-hint-listing').textContent = state.listing.enabled
    ? `Sync on · ${assetCount} asset(s)`
    : 'Sync disabled';
  nav4.classList.toggle('status-ready', state.listing.enabled && Boolean(state.listing.title));
}

// ---- Stage 1: Build Upload & Inspection ----
async function handleBuildUpload(file) {
  if (!file) return;
  const titleEl = $('dropzone-status-title');
  const subEl = $('dropzone-status-sub');
  titleEl.textContent = `Inspecting ${file.name}...`;
  subEl.textContent = 'Parsing binary AndroidManifest.xml, signing certificate, ABIs & Play compliance';

  const form = new FormData();
  form.append('build', file);

  try {
    const data = await apiJson('/api/builds/upload', { method: 'POST', body: form });
    applyInspectedBuild(data.build);
    showToast(`Inspected ${data.build.originalName}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    titleEl.textContent = 'Drop your .apk or .aab build here';
    subEl.textContent =
      'Supports signed release Android App Bundles (.aab) and Android Packages (.apk) up to 500 MB';
  }
}

async function handleLoadSample(type) {
  const btn = type === 'aab' ? $('btn-sample-aab') : $('btn-sample-apk');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Generating...';
  try {
    const data = await apiJson('/api/builds/sample', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type }),
    });
    applyInspectedBuild(data.build);
    showToast(`Generated & inspected signed sample .${type.toUpperCase()}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

function applyInspectedBuild(build) {
  state.build = build;
  const m = build.manifest;

  // Auto-populate packageName, releaseName, and default title if empty
  if (m.packageName) {
    state.packageName = m.packageName;
    $('release-package-input').value = m.packageName;
    $('verify-package-input').value = m.packageName;
  }
  state.releaseName = `${m.versionName || '1.0.0'} (${m.versionCode || 1})`;
  $('release-name-input').value = state.releaseName;

  if (!state.listing.title && m.appLabel && !m.appLabel.startsWith('@0x')) {
    state.listing.title = m.appLabel;
    $('listing-title-input').value = m.appLabel;
  }

  $('build-inspection-area').classList.remove('hidden');
  $('apk-aab-banner').classList.toggle('hidden', build.buildType !== 'apk');

  $('inspected-filename').textContent = build.originalName;
  $('inspected-subtitle').textContent = `SHA-256: ${build.sha256.slice(0, 24)}… · ${build.entryCount} archive entries`;

  const badgeWrap = $('inspected-overall-badge');
  const c = build.compliance;
  if (c.blockers > 0) {
    badgeWrap.innerHTML = `<span class="badge badge-fail">${c.blockers} Blocker(s) · ${c.warnings} Warning(s)</span>`;
  } else if (c.warnings > 0) {
    badgeWrap.innerHTML = `<span class="badge badge-warn">${c.passed}/${c.total} Passed · ${c.warnings} Warning(s)</span>`;
  } else {
    badgeWrap.innerHTML = `<span class="badge badge-pass">Play Store Ready (${c.passed}/${c.total})</span>`;
  }

  $('spec-pkg').textContent = m.packageName || 'Unknown';
  $('spec-label').textContent = m.appLabel ? `Label: ${m.appLabel}` : 'App label in resources';
  $('spec-version').textContent = `v${m.versionName || '?'} (code ${m.versionCode ?? '?'})`;
  $('spec-format').textContent = `Format: .${build.buildType.toUpperCase()}`;
  $('spec-sdk').textContent = `Target API ${m.targetSdkVersion ?? '?'}`;
  $('spec-sdk-sub').textContent = `Min API ${m.minSdkVersion ?? '?'} (${m.minSdkLabel})`;
  $('spec-size').textContent = `${build.fileSizeMB} MB`;
  $('spec-signing').textContent = build.signing.isSigned
    ? `Signed (${build.signing.schemes.join(', ')})`
    : 'Unsigned';

  $('compliance-summary-text').textContent = `${c.passed} passed, ${c.warnings} warnings, ${c.blockers} blockers across ${c.total} Google Play checks`;

  $('compliance-check-list').innerHTML = c.checks
    .map((chk) => {
      const symbol = chk.status === 'pass' ? '✓' : chk.status === 'warn' ? '!' : '✕';
      const badgeClass =
        chk.status === 'pass' ? 'badge-pass' : chk.status === 'warn' ? 'badge-warn' : 'badge-fail';
      const statusText = chk.status === 'pass' ? 'Pass' : chk.status === 'warn' ? 'Warning' : 'Blocker';
      return `
        <div class="check-row">
          <div class="check-icon ${chk.status}">${symbol}</div>
          <div>
            <div class="check-title">${escapeHtml(chk.title)}</div>
            <div class="check-detail">${escapeHtml(chk.detail)}</div>
            ${chk.remediation ? `<div class="check-fix"><strong>Fix:</strong> ${escapeHtml(chk.remediation)}</div>` : ''}
          </div>
          <span class="badge ${badgeClass}">${statusText}</span>
        </div>
      `;
    })
    .join('');

  // Deep binary inspector
  const cert = build.signing.certificate;
  $('cert-details-pre').textContent = cert
    ? [
        `File:       ${cert.certFile}`,
        `Owner:      ${cert.owner}`,
        `Issuer:     ${cert.issuer || cert.owner}`,
        `Valid From: ${cert.validFrom || 'N/A'}`,
        `Valid Until:${cert.validUntil || 'N/A'}`,
        `Algorithm:  ${cert.signatureAlgorithm || 'N/A'}`,
        `SHA-256:    ${cert.sha256 || 'N/A'}`,
      ].join('\n')
    : 'No META-INF X.509 certificate entry detected.';

  $('artifact-internals-pre').textContent = [
    `Format:          ${build.buildType.toUpperCase()}`,
    `File Size:       ${build.fileSizeBytes.toLocaleString()} bytes (${build.fileSizeMB} MB)`,
    `Archive Entries: ${build.entryCount}`,
    `DEX Files:       ${build.dexCount}`,
    `Resources:       ${build.resourceCount} files`,
    `Assets:          ${build.assetCount} files`,
    `Native ABIs:     ${build.nativeAbis.length ? build.nativeAbis.join(', ') : 'None (pure DEX)'}`,
    `Debuggable:      ${m.debuggable ? 'TRUE (blocked on Play)' : 'false'}`,
    `SHA-256:         ${build.sha256}`,
  ].join('\n');

  const flaggedSet = new Set((build.flaggedPermissions || []).map((p) => p.permission));
  $('inspector-meta-count').textContent = `${m.permissions.length} perms · ${build.nativeAbis.length} ABIs`;
  $('permissions-list').innerHTML = m.permissions.length
    ? m.permissions
        .map(
          (p) =>
            `<span class="perm-chip ${flaggedSet.has(p) ? 'sensitive' : ''}" title="${flaggedSet.has(p) ? 'Requires Play Console policy declaration' : ''}">${escapeHtml(p.replace('android.permission.', ''))}</span>`
        )
        .join('')
    : '<span class="field-help">No permissions declared in AndroidManifest.xml.</span>';

  updateStorePreview();
  updateRailIndicators();
}

// ---- Stage 2: Google Play Credentials & Prerequisites ----
async function refreshCredentialStatus() {
  try {
    const data = await apiJson('/api/credentials/status');
    state.credentials = {
      connected: Boolean(data.connected),
      clientEmail: data.clientEmail || null,
      projectId: data.projectId || null,
    };
    renderCredentialsUI();
  } catch {
    // ignore on boot
  }
}

function renderCredentialsUI() {
  const connected = state.credentials.connected;
  $('creds-disconnected-view').classList.toggle('hidden', connected);
  $('creds-connected-view').classList.toggle('hidden', !connected);

  const headerBadge = $('auth-header-badge');
  if (connected) {
    headerBadge.className = 'badge badge-pass';
    headerBadge.textContent = 'Service Account Live';
    $('sa-connected-email').textContent = state.credentials.clientEmail;
    $('sa-connected-project').textContent = state.credentials.projectId;
    if (state.packageName && !$('verify-package-input').value) {
      $('verify-package-input').value = state.packageName;
    }
  } else {
    headerBadge.className = 'badge badge-neutral';
    headerBadge.textContent = 'Sandbox Mode';
    $('verify-result-box').classList.add('hidden');
  }
  updateRailIndicators();
}

async function saveCredentials(rawJson) {
  try {
    const data = await apiJson('/api/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ json: rawJson }),
    });
    state.credentials = {
      connected: true,
      clientEmail: data.clientEmail,
      projectId: data.projectId,
    };
    $('sa-json-textarea').value = '';
    $('sa-file-input').value = '';
    renderCredentialsUI();
    showToast(`Connected ${data.clientEmail}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function verifyPlayAccess() {
  const pkg = $('verify-package-input').value.trim();
  const btn = $('btn-verify-play');
  const box = $('verify-result-box');
  btn.disabled = true;
  btn.textContent = 'Verifying with Google Play...';
  box.classList.remove('hidden');
  box.innerHTML = `<div class="callout callout-info"><div class="callout-body">Contacting Google Play Android Developer API v3 for <code>${escapeHtml(pkg)}</code>...</div></div>`;

  try {
    const data = await apiJson('/api/play/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageName: pkg }),
    });

    if (data.ok) {
      const trackSummary = (data.tracks || [])
        .map((t) => {
          const r = t.releases?.[0];
          const vc = r?.versionCodes?.join(', ') || 'empty';
          return `<div>• <strong>${escapeHtml(t.track)}</strong>: ${escapeHtml(r?.status || 'none')} (versionCodes: <code>${escapeHtml(vc)}</code>)</div>`;
        })
        .join('');

      box.innerHTML = `
        <div class="callout callout-pass">
          <div>
            <div class="callout-title">Play Console Connection Verified!</div>
            <div class="callout-body">
              <div>Highest existing versionCode on Play: <strong>${data.highestVersionCode}</strong></div>
              <div style="margin-top: 6px">${trackSummary || 'No tracks published yet.'}</div>
            </div>
          </div>
        </div>
      `;
      showToast('Google Play Console connection verified!', 'success');
    } else {
      box.innerHTML = `
        <div class="callout callout-danger">
          <div>
            <div class="callout-title">${escapeHtml(data.code || 'Verification Failed')}</div>
            <div class="callout-body">
              <div>${escapeHtml(data.message)}</div>
              ${data.hint ? `<div style="margin-top: 6px"><strong>How to fix:</strong> ${escapeHtml(data.hint)}</div>` : ''}
            </div>
          </div>
        </div>
      `;
    }
  } catch (err) {
    box.innerHTML = `<div class="callout callout-danger"><div class="callout-body">${escapeHtml(err.message)}</div></div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify Play Console Access';
  }
}

function initPrereqChecklist() {
  const saved = JSON.parse(localStorage.getItem('playship_prereqs') || '{}');
  const checkboxes = document.querySelectorAll('#play-prereq-checklist input[type="checkbox"]');

  const updateProgress = () => {
    let checked = 0;
    checkboxes.forEach((cb) => {
      const isChecked = cb.checked;
      if (isChecked) checked++;
      cb.closest('.checklist-item').classList.toggle('checked', isChecked);
    });
    $('prereq-progress-badge').textContent = `${checked} / ${checkboxes.length}`;
  };

  checkboxes.forEach((cb) => {
    cb.checked = Boolean(saved[cb.dataset.prereq]);
    cb.addEventListener('change', () => {
      saved[cb.dataset.prereq] = cb.checked;
      localStorage.setItem('playship_prereqs', JSON.stringify(saved));
      updateProgress();
    });
  });

  updateProgress();
}

// ---- Stage 3: Release Track & Release Notes ----
function renderReleaseNotes() {
  const container = $('release-notes-container');
  container.innerHTML = state.releaseNotes
    .map((note, idx) => {
      const len = (note.text || '').length;
      const options = LOCALE_OPTIONS.map(
        (loc) =>
          `<option value="${loc.code}" ${loc.code === note.language ? 'selected' : ''}>${loc.label} (${loc.code})</option>`
      ).join('');

      return `
        <div class="locale-note-card" data-note-idx="${idx}">
          <div class="locale-note-header">
            <select class="select note-locale-select" style="max-width: 240px">${options}</select>
            <div style="display: flex; align-items: center; gap: 10px">
              <span class="char-counter ${len > 500 ? 'over' : ''}" data-note-counter="${idx}">${len} / 500</span>
              ${
                state.releaseNotes.length > 1
                  ? `<button type="button" class="btn btn-ghost btn-sm note-remove-btn">Remove</button>`
                  : ''
              }
            </div>
          </div>
          <textarea class="textarea note-textarea" rows="3" maxlength="550" placeholder="Describe what changed in this release...">${escapeHtml(note.text)}</textarea>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.locale-note-card').forEach((card) => {
    const idx = Number(card.dataset.noteIdx);
    const select = card.querySelector('.note-locale-select');
    const textarea = card.querySelector('.note-textarea');
    const counter = card.querySelector(`[data-note-counter="${idx}"]`);
    const removeBtn = card.querySelector('.note-remove-btn');

    select.addEventListener('change', () => {
      state.releaseNotes[idx].language = select.value;
    });

    textarea.addEventListener('input', () => {
      state.releaseNotes[idx].text = textarea.value;
      const l = textarea.value.length;
      counter.textContent = `${l} / 500`;
      counter.classList.toggle('over', l > 500);
    });

    if (removeBtn) {
      removeBtn.addEventListener('click', () => {
        state.releaseNotes.splice(idx, 1);
        renderReleaseNotes();
      });
    }
  });
}

// ---- Stage 4: Store Listing & Graphic Assets ----
function updateStorePreview() {
  const title = state.listing.title.trim() || state.build?.manifest?.appLabel || 'Your App Name';
  const pkg = state.packageName.trim() || 'com.yourcompany.app';
  const shortDesc =
    state.listing.shortDescription.trim() ||
    'Your concise 80-character Play Store tagline appears here.';
  const fullDesc =
    state.listing.fullDescription.trim() || 'Full store description preview updates live as you type.';

  $('preview-locale-tag').textContent = state.listing.language;
  $('preview-title').textContent = title;
  $('preview-pkg').textContent = pkg;
  $('preview-short').textContent = shortDesc;
  $('preview-full').textContent = fullDesc;

  // Counters
  const tLen = state.listing.title.length;
  const sLen = state.listing.shortDescription.length;
  const fLen = state.listing.fullDescription.length;
  $('counter-title').textContent = `${tLen} / 30`;
  $('counter-title').classList.toggle('over', tLen > 30);
  $('counter-short').textContent = `${sLen} / 80`;
  $('counter-short').classList.toggle('over', sLen > 80);
  $('counter-full').textContent = `${fLen} / 4000`;
  $('counter-full').classList.toggle('over', fLen > 4000);

  // Icon
  const iconBox = $('preview-icon-box');
  if (state.assets.icon) {
    iconBox.innerHTML = `<img src="${state.assets.icon.url}" alt="App icon preview" />`;
  } else {
    iconBox.textContent = title.charAt(0).toUpperCase() || 'A';
  }

  // Feature graphic
  const fgBox = $('preview-feature-box');
  if (state.assets.featureGraphic) {
    fgBox.innerHTML = `<img src="${state.assets.featureGraphic.url}" alt="Feature graphic preview" />`;
  } else {
    fgBox.textContent = 'Feature Graphic (1024 × 500)';
  }

  // Screenshots
  const ssStrip = $('preview-screenshots-strip');
  if (state.assets.phoneScreenshots.length > 0) {
    ssStrip.classList.remove('hidden');
    ssStrip.innerHTML = state.assets.phoneScreenshots
      .map((s) => `<img src="${s.url}" alt="${escapeHtml(s.originalName)}" />`)
      .join('');
  } else {
    ssStrip.classList.add('hidden');
  }
}

async function uploadStoreAsset(imageType, file) {
  if (!file) return;
  const form = new FormData();
  form.append('imageType', imageType);
  form.append('file', file);

  try {
    const { asset } = await apiJson('/api/assets/upload', { method: 'POST', body: form });
    if (imageType === 'icon') {
      state.assets.icon = asset;
      $('asset-status-icon').innerHTML = `<span class="badge ${asset.validation.ok ? 'badge-pass' : 'badge-warn'}">${escapeHtml(asset.validation.note)}</span>`;
    } else if (imageType === 'featureGraphic') {
      state.assets.featureGraphic = asset;
      $('asset-status-feature').innerHTML = `<span class="badge ${asset.validation.ok ? 'badge-pass' : 'badge-warn'}">${escapeHtml(asset.validation.note)}</span>`;
    } else {
      state.assets.phoneScreenshots.push(asset);
      $('asset-status-screenshots').textContent = `${state.assets.phoneScreenshots.length} screenshot(s) attached (latest: ${asset.width} × ${asset.height} px)`;
    }
    updateStorePreview();
    updateRailIndicators();
    showToast(
      asset.validation.ok ? `Uploaded ${asset.originalName}` : asset.validation.note,
      asset.validation.ok ? 'success' : 'error'
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ---- Stage 5: Automate & Publish (SSE Streaming) ----
function renderPublishSummary() {
  const live = state.credentials.connected;
  const banner = $('publish-mode-banner');
  banner.className = `callout ${live ? 'callout-pass' : 'callout-info'}`;
  $('publish-mode-title').textContent = live
    ? `Live Google Play Publishing Ready (${state.credentials.clientEmail})`
    : 'Sandbox Simulation Mode Active';
  $('publish-mode-desc').textContent = live
    ? 'Your Service Account is connected. Use "Dry Run" to call Google Play edits.validate safely without publishing, or "Run Automated Publish" to commit live.'
    : 'No Service Account JSON is connected yet. Running the pipeline will simulate every Google Play API call step-by-step without touching Google servers. Connect your Service Account in Stage 2 for real Play Console publishing.';

  $('btn-run-publish').textContent = live
    ? 'Publish Live to Google Play'
    : 'Run Simulated Publish Pipeline';

  if (state.build) {
    $('sum-artifact').textContent = state.build.originalName;
    $('sum-version').textContent = `${state.build.buildType.toUpperCase()} · v${state.build.manifest.versionName || '?'} (${state.build.manifest.versionCode || '?'})`;
    $('sum-compliance').textContent =
      state.build.compliance.blockers > 0
        ? `${state.build.compliance.blockers} blocker(s) in pre-flight`
        : `${state.build.compliance.passed}/${state.build.compliance.total} checks passed`;
  } else {
    $('sum-artifact').textContent = 'No build loaded';
    $('sum-version').textContent = 'Upload an APK/AAB in Stage 1';
    $('sum-compliance').textContent = 'Pending';
  }

  $('sum-pkg').textContent = state.packageName || 'Not set';
  $('sum-track').textContent = state.track;
  $('sum-status').textContent =
    state.status === 'inProgress' ? `inProgress (${state.rolloutPercent}%)` : state.status;

  const assetCount =
    (state.assets.icon ? 1 : 0) +
    (state.assets.featureGraphic ? 1 : 0) +
    state.assets.phoneScreenshots.length;
  $('sum-listing').textContent = state.listing.enabled ? `Sync (${state.listing.language})` : 'Skip listing sync';
  $('sum-assets').textContent = `${assetCount} graphic asset(s)`;
}

function resetPipelineStepper() {
  document.querySelectorAll('#pipeline-steps .p-step').forEach((el) => {
    el.className = 'p-step';
    el.querySelector('.p-step-state').textContent = 'Waiting';
  });
}

function updatePipelineStep(stepId, stepState, detail) {
  const el = document.querySelector(`#pipeline-steps .p-step[data-step="${stepId}"]`);
  if (!el) return;
  el.className = `p-step ${stepState}`;
  el.querySelector('.p-step-state').textContent = detail || stepState;
}

function appendConsoleLog(level, message, timestamp, meta = null) {
  const box = $('publish-console');
  const timeStr = timestamp
    ? new Date(timestamp).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'LOG';

  const row = document.createElement('div');
  row.className = 'console-line';
  row.innerHTML = `
    <span class="console-time">${escapeHtml(timeStr)}</span>
    <span class="console-msg ${escapeHtml(level)}">${escapeHtml(message)}</span>
    ${meta ? `<div class="console-meta">${escapeHtml(JSON.stringify(meta, null, 2))}</div>` : ''}
  `;
  box.appendChild(row);
  box.scrollTop = box.scrollHeight;
}

async function startPublishJob({ dryRun }) {
  if (state.publishing) return;
  if (!state.build) {
    showToast('Please upload an .apk or .aab build in Stage 1 first.', 'error');
    switchStage('build');
    return;
  }

  state.publishing = true;
  $('btn-run-publish').disabled = true;
  $('btn-run-dryrun').disabled = true;
  resetPipelineStepper();
  $('publish-console').innerHTML = '';

  const pill = $('pipeline-status-pill');
  pill.className = 'badge badge-info';
  pill.textContent = dryRun ? 'Validating...' : 'Publishing...';

  const assetIds = [
    state.assets.icon?.id,
    state.assets.featureGraphic?.id,
    ...state.assets.phoneScreenshots.map((s) => s.id),
  ].filter(Boolean);

  try {
    const { jobId } = await apiJson('/api/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        buildId: state.build.id,
        packageName: state.packageName || state.build.manifest.packageName,
        track: state.track,
        status: state.status,
        rolloutFraction: state.status === 'inProgress' ? state.rolloutPercent / 100 : 1,
        releaseName: state.releaseName,
        inAppUpdatePriority: state.inAppUpdatePriority,
        releaseNotes: state.releaseNotes,
        listing: state.listing,
        assetIds,
        dryRun,
        simulate: !state.credentials.connected,
      }),
    });

    const es = new EventSource(`/api/publish/${jobId}/stream`);

    es.onmessage = (e) => {
      const ev = JSON.parse(e.data);
      if (ev.type === 'log') {
        appendConsoleLog(ev.level, ev.message, ev.timestamp, ev.meta);
      } else if (ev.type === 'step') {
        updatePipelineStep(ev.id, ev.state, ev.detail);
      } else if (ev.type === 'complete') {
        es.close();
        state.publishing = false;
        $('btn-run-publish').disabled = false;
        $('btn-run-dryrun').disabled = false;

        if (ev.result?.ok) {
          pill.className = 'badge badge-pass';
          pill.textContent = ev.result.simulated
            ? 'Simulation Complete'
            : ev.result.dryRun
              ? 'Dry Run Passed'
              : 'Published';
          showToast(
            ev.result.simulated
              ? 'Pipeline simulation completed successfully!'
              : ev.result.dryRun
                ? 'Google Play dry-run validation passed!'
                : 'Release committed to Google Play Console!',
            'success'
          );
        } else {
          pill.className = 'badge badge-fail';
          pill.textContent = 'Failed';
          showToast(ev.result?.error?.message || 'Publish failed', 'error');
        }
      }
    };

    es.onerror = () => {
      es.close();
      if (state.publishing) {
        state.publishing = false;
        $('btn-run-publish').disabled = false;
        $('btn-run-dryrun').disabled = false;
        pill.className = 'badge badge-fail';
        pill.textContent = 'Stream Closed';
      }
    };
  } catch (err) {
    state.publishing = false;
    $('btn-run-publish').disabled = false;
    $('btn-run-dryrun').disabled = false;
    pill.className = 'badge badge-fail';
    pill.textContent = 'Error';
    appendConsoleLog('error', err.message, new Date().toISOString());
    showToast(err.message, 'error');
  }
}

// ---- Release History ----
async function loadReleaseHistory() {
  const wrap = $('history-table-wrap');
  try {
    const { releases } = await apiJson('/api/releases');
    if (!releases.length) {
      wrap.innerHTML =
        '<p class="field-help">No releases recorded yet. Run a publish or dry-run in Stage 5 to record an entry.</p>';
      return;
    }

    wrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Time</th>
            <th>Package & Build</th>
            <th>Version</th>
            <th>Track</th>
            <th>Mode</th>
            <th>Outcome</th>
          </tr>
        </thead>
        <tbody>
          ${releases
            .map((r) => {
              const dt = new Date(r.timestamp).toLocaleString();
              const modeBadge =
                r.mode === 'live'
                  ? 'badge-pass'
                  : r.mode === 'dry-run'
                    ? 'badge-info'
                    : 'badge-neutral';
              return `
                <tr>
                  <td style="white-space: nowrap">${escapeHtml(dt)}</td>
                  <td>
                    <div class="mono" style="font-weight: 600; font-size: 12.5px">${escapeHtml(r.packageName)}</div>
                    <div class="field-help">${escapeHtml(r.fileName)} (.${escapeHtml(r.buildType)})</div>
                  </td>
                  <td class="mono">v${escapeHtml(r.versionName || '?')} (${escapeHtml(r.versionCode ?? '?')})</td>
                  <td><span class="badge badge-neutral">${escapeHtml(r.track)} · ${escapeHtml(r.status)}</span></td>
                  <td><span class="badge ${modeBadge}">${escapeHtml(r.mode)}</span></td>
                  <td>
                    <span class="badge ${r.ok ? 'badge-pass' : 'badge-fail'}">${r.ok ? 'Success' : 'Failed'}</span>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    `;
  } catch (err) {
    wrap.innerHTML = `<p class="field-help">${escapeHtml(err.message)}</p>`;
  }
}

// ---- CI/CD Export ----
async function loadCicdExport() {
  try {
    const data = await apiJson('/api/export/cicd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        packageName: state.packageName || 'com.yourcompany.app',
        track: state.track,
        status: state.status,
        rolloutFraction: state.rolloutPercent / 100,
        inAppUpdatePriority: state.inAppUpdatePriority,
        releaseNotes: state.releaseNotes,
      }),
    });
    state.cicdData = data;
    renderCicdTab();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderCicdTab() {
  document.querySelectorAll('[data-cicd-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cicdTab === state.cicdTab);
  });
  $('cicd-code-output').textContent =
    state.cicdTab === 'gha' ? state.cicdData.githubActionsYaml : state.cicdData.cliScript;
}

// ---- Event Wiring ----
function bindEvents() {
  // Rail navigation
  document.querySelectorAll('.stage-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchStage(btn.dataset.stage));
  });

  // Footer next/back navigation
  $('btn-next-from-build').addEventListener('click', () => switchStage('auth'));
  $('btn-back-to-build').addEventListener('click', () => switchStage('build'));
  $('btn-next-from-auth').addEventListener('click', () => switchStage('release'));
  $('btn-back-to-auth').addEventListener('click', () => switchStage('auth'));
  $('btn-next-from-release').addEventListener('click', () => switchStage('listing'));
  $('btn-back-to-release').addEventListener('click', () => switchStage('release'));
  $('btn-next-from-listing').addEventListener('click', () => switchStage('publish'));
  $('btn-back-to-listing').addEventListener('click', () => switchStage('listing'));
  $('btn-goto-cicd').addEventListener('click', () => switchStage('cicd'));

  // Stage 1: Dropzone & sample buttons
  const dropzone = $('build-dropzone');
  const fileInput = $('build-file-input');

  $('btn-browse-build').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.[0]) handleBuildUpload(fileInput.files[0]);
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evName) => {
    dropzone.addEventListener(evName, (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((evName) => {
    dropzone.addEventListener(evName, (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
    });
  });
  dropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) handleBuildUpload(file);
  });

  $('btn-sample-apk').addEventListener('click', () => handleLoadSample('apk'));
  $('btn-sample-aab').addEventListener('click', () => handleLoadSample('aab'));

  // Stage 2: Service account JSON
  $('sa-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    $('sa-json-textarea').value = text;
    await saveCredentials(text);
  });
  $('btn-save-creds').addEventListener('click', () => {
    const raw = $('sa-json-textarea').value.trim();
    if (!raw) return showToast('Upload or paste your Service Account JSON key first.', 'error');
    saveCredentials(raw);
  });
  $('btn-disconnect-creds').addEventListener('click', async () => {
    await apiJson('/api/credentials', { method: 'DELETE' });
    state.credentials = { connected: false, clientEmail: null, projectId: null };
    renderCredentialsUI();
    showToast('Service Account key removed from memory.', 'info');
  });
  $('btn-verify-play').addEventListener('click', verifyPlayAccess);

  // Stage 3: Track, status, rollout, release notes
  document.querySelectorAll('#track-selector .track-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.track = btn.dataset.track;
      document.querySelectorAll('#track-selector .track-option').forEach((b) => {
        b.classList.toggle('selected', b === btn);
      });
      updateRailIndicators();
    });
  });

  $('release-package-input').addEventListener('input', (e) => {
    state.packageName = e.target.value.trim();
    $('verify-package-input').value = state.packageName;
    updateStorePreview();
    updateRailIndicators();
  });

  $('release-name-input').addEventListener('input', (e) => {
    state.releaseName = e.target.value;
  });

  $('release-status-select').addEventListener('change', (e) => {
    state.status = e.target.value;
    const isStaged = state.status === 'inProgress';
    $('rollout-percent-slider').disabled = !isStaged;
    $('rollout-percent-label').textContent = isStaged
      ? `${state.rolloutPercent}%`
      : state.status === 'completed'
        ? '100%'
        : 'N/A';
    $('rollout-help-text').textContent = isStaged
      ? `Release will gradually roll out to ${state.rolloutPercent}% of eligible users.`
      : 'Switch Release Status to "Staged Rollout" to control gradual user fraction.';
    updateRailIndicators();
  });

  $('rollout-percent-slider').addEventListener('input', (e) => {
    state.rolloutPercent = Number(e.target.value);
    $('rollout-percent-label').textContent = `${state.rolloutPercent}%`;
    $('rollout-help-text').textContent =
      `Release will gradually roll out to ${state.rolloutPercent}% of eligible users.`;
    updateRailIndicators();
  });

  $('update-priority-select').addEventListener('change', (e) => {
    state.inAppUpdatePriority = Number(e.target.value);
  });

  $('btn-add-locale-note').addEventListener('click', () => {
    const used = new Set(state.releaseNotes.map((n) => n.language));
    const nextLocale = LOCALE_OPTIONS.find((l) => !used.has(l.code))?.code || 'es-419';
    state.releaseNotes.push({ language: nextLocale, text: '' });
    renderReleaseNotes();
  });

  // Stage 4: Store listing & graphic uploads
  $('toggle-sync-listing').addEventListener('change', (e) => {
    state.listing.enabled = e.target.checked;
    $('listing-fields-wrap').style.opacity = state.listing.enabled ? '1' : '0.45';
    updateRailIndicators();
  });
  $('listing-locale-select').addEventListener('change', (e) => {
    state.listing.language = e.target.value;
    updateStorePreview();
  });
  $('listing-title-input').addEventListener('input', (e) => {
    state.listing.title = e.target.value;
    updateStorePreview();
    updateRailIndicators();
  });
  $('listing-short-input').addEventListener('input', (e) => {
    state.listing.shortDescription = e.target.value;
    updateStorePreview();
  });
  $('listing-full-input').addEventListener('input', (e) => {
    state.listing.fullDescription = e.target.value;
    updateStorePreview();
  });

  $('btn-upload-icon').addEventListener('click', () => $('upload-icon-input').click());
  $('upload-icon-input').addEventListener('change', (e) => {
    uploadStoreAsset('icon', e.target.files?.[0]);
    e.target.value = '';
  });

  $('btn-upload-feature').addEventListener('click', () => $('upload-feature-input').click());
  $('upload-feature-input').addEventListener('change', (e) => {
    uploadStoreAsset('featureGraphic', e.target.files?.[0]);
    e.target.value = '';
  });

  $('btn-upload-screenshot').addEventListener('click', () => $('upload-screenshot-input').click());
  $('upload-screenshot-input').addEventListener('change', (e) => {
    uploadStoreAsset('phoneScreenshots', e.target.files?.[0]);
    e.target.value = '';
  });

  // Stage 5: Publish controls
  $('btn-run-publish').addEventListener('click', () => startPublishJob({ dryRun: false }));
  $('btn-run-dryrun').addEventListener('click', () => startPublishJob({ dryRun: true }));
  $('btn-clear-console').addEventListener('click', () => {
    resetPipelineStepper();
    $('publish-console').innerHTML =
      '<div class="console-line"><span class="console-time">READY</span><span class="console-msg info">Console cleared.</span></div>';
    $('pipeline-status-pill').className = 'badge badge-neutral';
    $('pipeline-status-pill').textContent = 'Idle';
  });

  // History & CI/CD
  $('btn-refresh-history').addEventListener('click', loadReleaseHistory);
  document.querySelectorAll('[data-cicd-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.cicdTab = btn.dataset.cicdTab;
      renderCicdTab();
    });
  });

  $('btn-copy-cicd').addEventListener('click', async () => {
    const code = $('cicd-code-output').textContent;
    await navigator.clipboard.writeText(code);
    showToast('Copied automation code to clipboard!', 'success');
  });

  $('btn-download-cicd').addEventListener('click', () => {
    const isGha = state.cicdTab === 'gha';
    const content = isGha ? state.cicdData.githubActionsYaml : state.cicdData.cliScript;
    const filename = isGha ? 'play-publish.yml' : 'publish-play.mjs';
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast(`Downloaded ${filename}`, 'success');
  });
}

// ---- Boot ----
bindEvents();
initPrereqChecklist();
renderReleaseNotes();
updateStorePreview();
updateRailIndicators();
refreshCredentialStatus();
