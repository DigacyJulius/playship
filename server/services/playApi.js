/**
 * Google Play Android Developer API v3 (androidpublisher) integration.
 * Supports credential validation, live track/listing inspection, full automated publishing,
 * dry-run edits.validate mode, and sandbox simulation mode.
 */

import fs from 'node:fs';
import { google } from 'googleapis';

const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

export function validateServiceAccountJson(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Credentials are not valid JSON.');
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Credentials JSON must be an object.');
  }

  const required = ['type', 'project_id', 'private_key', 'client_email'];
  for (const field of required) {
    if (!parsed[field] || typeof parsed[field] !== 'string') {
      throw new Error(`Service Account JSON is missing required field "${field}".`);
    }
  }

  if (parsed.type !== 'service_account') {
    throw new Error(`Expected credentials type "service_account", received "${parsed.type}".`);
  }

  if (!parsed.private_key.includes('BEGIN PRIVATE KEY')) {
    throw new Error('Service Account "private_key" does not appear to be a valid PEM key.');
  }

  return parsed;
}

function createPublisherClient(credentials) {
  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: credentials.client_email,
      private_key: credentials.private_key,
    },
    projectId: credentials.project_id,
    scopes: [PLAY_SCOPE],
  });

  return google.androidpublisher({
    version: 'v3',
    auth,
  });
}

function explainPlayApiError(err, packageName) {
  const status = err?.code || err?.response?.status;
  const rawMessage =
    err?.response?.data?.error?.message || err?.errors?.[0]?.message || err?.message || String(err);

  if (status === 404 || /Package not found/i.test(rawMessage)) {
    return {
      status: 404,
      code: 'APP_NOT_FOUND',
      message: `Package "${packageName}" was not found in Google Play Console.`,
      hint: 'Google Play API cannot create a brand-new app. Create the app entry once in Google Play Console and upload the initial build manually first, then PlayShip can automate every subsequent release.',
    };
  }

  if (status === 403 || /permission|forbidden/i.test(rawMessage)) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'Service account does not have permission to manage this app in Google Play Console.',
      hint: 'In Google Play Console -> Users and permissions -> Invite new users, add the service account email and grant "Release apps to testing tracks", "Release to production", and "Manage store presence". (Propagation can take up to 24h; toggling an app description edit often speeds it up.)',
    };
  }

  if (status === 401 || /invalid_grant|invalid_jwt|unauthorized/i.test(rawMessage)) {
    return {
      status: 401,
      code: 'AUTH_FAILED',
      message: 'Failed to authenticate with Google OAuth using this Service Account key.',
      hint: 'Check that the Service Account key has not been revoked in Google Cloud IAM and that the system clock is accurate.',
    };
  }

  if (/Google Play Android Developer API has not been used/i.test(rawMessage)) {
    return {
      status: 403,
      code: 'API_NOT_ENABLED',
      message: 'Google Play Android Developer API is not enabled in your Google Cloud project.',
      hint: 'Open Google Cloud Console -> APIs & Services -> Enable "Google Play Android Developer API".',
    };
  }

  return {
    status: status || 500,
    code: 'PLAY_API_ERROR',
    message: rawMessage,
    hint: 'Review the Google Play API response above and verify your package name, versionCode, and Play Console permissions.',
  };
}

/**
 * Verifies live credentials against Google Play Developer API for a packageName
 * and fetches existing tracks & store listings.
 */
export async function verifyPlayConnection(credentials, packageName) {
  if (!packageName) {
    throw new Error('Package name is required to verify Google Play connection.');
  }

  const publisher = createPublisherClient(credentials);
  let editId = null;

  try {
    const editRes = await publisher.edits.insert({ packageName });
    editId = editRes.data.id;

    const [tracksRes, listingsRes] = await Promise.all([
      publisher.edits.tracks.list({ packageName, editId }),
      publisher.edits.listings.list({ packageName, editId }),
    ]);

    const tracks = (tracksRes.data.tracks || []).map((t) => ({
      track: t.track,
      releases: (t.releases || []).map((r) => ({
        name: r.name,
        status: r.status,
        versionCodes: r.versionCodes || [],
        userFraction: r.userFraction ?? null,
      })),
    }));

    const listings = (listingsRes.data.listings || []).map((l) => ({
      language: l.language,
      title: l.title || '',
      shortDescription: l.shortDescription || '',
      fullDescription: l.fullDescription || '',
    }));

    let highestVersionCode = 0;
    for (const t of tracks) {
      for (const r of t.releases) {
        for (const vc of r.versionCodes) {
          const num = Number(vc);
          if (num > highestVersionCode) highestVersionCode = num;
        }
      }
    }

    return {
      ok: true,
      packageName,
      highestVersionCode,
      tracks,
      listings,
    };
  } catch (err) {
    return {
      ok: false,
      ...explainPlayApiError(err, packageName),
    };
  } finally {
    if (editId) {
      await publisher.edits.delete({ packageName, editId }).catch(() => {});
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs the full Google Play publishing transaction (real API, Dry-Run validate, or Sandbox Simulation).
 */
export async function executePublishPipeline(options, emit) {
  const {
    credentials,
    build,
    packageName,
    track,
    status,
    rolloutFraction,
    releaseName,
    inAppUpdatePriority,
    releaseNotes,
    listing,
    graphics,
    dryRun,
    simulate,
  } = options;

  const isSim = Boolean(simulate || !credentials);
  const modeLabel = isSim ? 'SIMULATION' : dryRun ? 'DRY-RUN (VALIDATE ONLY)' : 'LIVE PUBLISH';

  const log = (level, message, meta = null) => {
    emit({
      type: 'log',
      timestamp: new Date().toISOString(),
      level,
      message,
      meta,
    });
  };

  const step = (id, state, detail = '') => {
    emit({
      type: 'step',
      id,
      state, // 'pending' | 'running' | 'done' | 'skipped' | 'error'
      detail,
    });
  };

  log('info', `Starting PlayShip automation pipeline [${modeLabel}] for ${packageName}`);
  log('info', `Artifact: ${build.originalName} (${build.buildType.toUpperCase()}, ${build.fileSizeMB} MB, versionCode ${build.manifest.versionCode})`);

  // ---- SIMULATION MODE ----
  if (isSim) {
    step('auth', 'running', 'Initializing OAuth2 sandbox session');
    log('info', '[SIMULATION] Authenticating via androidpublisher v3 scope');
    await sleep(450);
    const fakeEditId = `sim-edit-${Date.now().toString(36)}`;
    step('auth', 'done', `Edit ${fakeEditId}`);
    log('success', `[SIMULATION] POST /androidpublisher/v3/applications/${packageName}/edits -> editId=${fakeEditId}`);

    step('upload', 'running', `Uploading ${build.buildType.toUpperCase()} binary`);
    const endpoint = build.buildType === 'aab' ? 'bundles' : 'apks';
    log('info', `[SIMULATION] POST /upload/androidpublisher/v3/applications/${packageName}/edits/${fakeEditId}/${endpoint}`);
    if (build.buildType === 'apk') {
      log('warn', '[SIMULATION] Uploading APK via edits.apks.upload — note that Google Play only allows APKs on legacy apps created before Aug 2021.');
    }
    await sleep(750);
    step('upload', 'done', `versionCode ${build.manifest.versionCode}`);
    log('success', `[SIMULATION] Uploaded ${build.buildType.toUpperCase()} (sha256: ${build.sha256.slice(0, 16)}...) -> versionCode=${build.manifest.versionCode}`);

    step('track', 'running', `Updating "${track}" track`);
    const releasePayload = {
      name: releaseName || `${build.manifest.versionName || '1.0.0'} (${build.manifest.versionCode})`,
      status,
      versionCodes: [String(build.manifest.versionCode)],
      ...(status === 'inProgress' ? { userFraction: rolloutFraction } : {}),
      ...(inAppUpdatePriority > 0 ? { inAppUpdatePriority } : {}),
      releaseNotes: (releaseNotes || [])
        .filter((n) => n.text && n.text.trim())
        .map((n) => ({ language: n.language, text: n.text.trim() })),
    };
    log('info', `[SIMULATION] PUT /edits/${fakeEditId}/tracks/${track}`, releasePayload);
    await sleep(500);
    step('track', 'done', `${track} (${status}${status === 'inProgress' ? ` ${Math.round(rolloutFraction * 100)}%` : ''})`);
    log('success', `[SIMULATION] Track "${track}" staged with ${releasePayload.releaseNotes.length} localized release note(s).`);

    if (listing && listing.enabled && (listing.title || listing.shortDescription || listing.fullDescription)) {
      step('listing', 'running', `Updating store listing (${listing.language || 'en-US'})`);
      log('info', `[SIMULATION] PUT /edits/${fakeEditId}/listings/${listing.language || 'en-US'}`, {
        title: listing.title,
        shortDescription: listing.shortDescription,
        fullDescriptionChars: (listing.fullDescription || '').length,
      });
      await sleep(450);
      step('listing', 'done', listing.language || 'en-US');
      log('success', `[SIMULATION] Store listing updated for ${listing.language || 'en-US'}.`);
    } else {
      step('listing', 'skipped', 'No listing changes enabled');
      log('info', '[SIMULATION] Store listing update skipped.');
    }

    const activeGraphics = (graphics || []).filter(Boolean);
    if (activeGraphics.length > 0) {
      step('graphics', 'running', `Uploading ${activeGraphics.length} store asset(s)`);
      for (const g of activeGraphics) {
        log('info', `[SIMULATION] POST /edits/${fakeEditId}/listings/${listing?.language || 'en-US'}/${g.imageType} (${g.originalName}, ${g.width}x${g.height})`);
        await sleep(300);
      }
      step('graphics', 'done', `${activeGraphics.length} asset(s) uploaded`);
      log('success', `[SIMULATION] Uploaded ${activeGraphics.length} graphic asset(s).`);
    } else {
      step('graphics', 'skipped', 'No graphic assets attached');
    }

    step('validate', 'running', 'Calling edits.validate');
    log('info', `[SIMULATION] POST /edits/${fakeEditId}:validate`);
    await sleep(550);
    step('validate', 'done', 'Play API schema & payload valid');
    log('success', '[SIMULATION] Edit passed validation checks.');

    if (dryRun) {
      step('commit', 'skipped', 'Dry-run mode (not committed)');
      log('info', '[SIMULATION] Dry-run complete. Connect a Service Account JSON key in Stage 2 to publish live.');
    } else {
      step('commit', 'running', 'Simulating edits.commit');
      log('info', `[SIMULATION] POST /edits/${fakeEditId}:commit`);
      await sleep(450);
      step('commit', 'done', 'Simulated release complete');
      log('success', '[SIMULATION] Pipeline simulation succeeded! Connect a Google Cloud Service Account in Stage 2 to execute live against Google Play Console.');
    }

    return {
      ok: true,
      simulated: true,
      dryRun: Boolean(dryRun),
      editId: fakeEditId,
      packageName,
      versionCode: build.manifest.versionCode,
      versionName: build.manifest.versionName,
      track,
      status,
    };
  }

  // ---- REAL GOOGLE PLAY DEVELOPER API MODE ----
  const publisher = createPublisherClient(credentials);
  let editId = null;

  try {
    // Step 1: Authenticate & Insert Edit
    step('auth', 'running', 'Creating Play Console edit transaction');
    log('info', `POST /androidpublisher/v3/applications/${packageName}/edits`);
    const editRes = await publisher.edits.insert({ packageName });
    editId = editRes.data.id;
    step('auth', 'done', `Edit ${editId}`);
    log('success', `Edit transaction opened (id: ${editId})`);

    // Step 2: Upload AAB or APK
    step('upload', 'running', `Uploading ${build.originalName} (${build.fileSizeMB} MB)`);
    let uploadedVersionCode = build.manifest.versionCode;

    if (build.buildType === 'aab') {
      log('info', `Uploading Android App Bundle via edits.bundles.upload...`);
      const uploadRes = await publisher.edits.bundles.upload({
        packageName,
        editId,
        media: {
          mimeType: 'application/octet-stream',
          body: fs.createReadStream(build.storedPath),
        },
      });
      uploadedVersionCode = uploadRes.data.versionCode || uploadedVersionCode;
      log('success', `AAB uploaded -> Google Play assigned versionCode=${uploadedVersionCode} (sha256: ${uploadRes.data.sha256 || build.sha256})`);
    } else {
      log('warn', 'Uploading APK via edits.apks.upload (requires legacy pre-Aug-2021 app on Play Console)...');
      const uploadRes = await publisher.edits.apks.upload({
        packageName,
        editId,
        media: {
          mimeType: 'application/vnd.android.package-archive',
          body: fs.createReadStream(build.storedPath),
        },
      });
      uploadedVersionCode = uploadRes.data.versionCode || uploadedVersionCode;
      log('success', `APK uploaded -> Google Play assigned versionCode=${uploadedVersionCode}`);
    }
    step('upload', 'done', `versionCode ${uploadedVersionCode}`);

    // Step 3: Assign to Track
    step('track', 'running', `Updating "${track}" track`);
    const releaseObj = {
      name: releaseName || `${build.manifest.versionName || '1.0'} (${uploadedVersionCode})`,
      status,
      versionCodes: [String(uploadedVersionCode)],
      releaseNotes: (releaseNotes || [])
        .filter((n) => n.text && n.text.trim())
        .map((n) => ({ language: n.language, text: n.text.trim() })),
    };

    if (status === 'inProgress' && rolloutFraction > 0 && rolloutFraction < 1) {
      releaseObj.userFraction = Number(rolloutFraction);
    }
    if (Number(inAppUpdatePriority) > 0) {
      releaseObj.inAppUpdatePriority = Number(inAppUpdatePriority);
    }

    log('info', `PUT /edits/${editId}/tracks/${track}`, releaseObj);
    await publisher.edits.tracks.update({
      packageName,
      editId,
      track,
      requestBody: {
        track,
        releases: [releaseObj],
      },
    });
    step('track', 'done', `${track} (${status})`);
    log('success', `Assigned versionCode ${uploadedVersionCode} to "${track}" track.`);

    // Step 4: Store Listing Update (optional)
    const lang = listing?.language || 'en-US';
    if (listing && listing.enabled && (listing.title || listing.shortDescription || listing.fullDescription)) {
      step('listing', 'running', `Updating ${lang} store listing`);
      const body = {};
      if (listing.title) body.title = listing.title;
      if (listing.shortDescription) body.shortDescription = listing.shortDescription;
      if (listing.fullDescription) body.fullDescription = listing.fullDescription;
      if (listing.video) body.video = listing.video;

      log('info', `PATCH /edits/${editId}/listings/${lang}`);
      await publisher.edits.listings.patch({
        packageName,
        editId,
        language: lang,
        requestBody: body,
      });
      step('listing', 'done', lang);
      log('success', `Store listing metadata updated for ${lang}.`);
    } else {
      step('listing', 'skipped', 'Unchanged');
      log('info', 'Store listing metadata update skipped.');
    }

    // Step 5: Upload Graphics (optional)
    const activeGraphics = (graphics || []).filter((g) => g && g.storedPath && fs.existsSync(g.storedPath));
    if (activeGraphics.length > 0) {
      step('graphics', 'running', `Uploading ${activeGraphics.length} graphic asset(s)`);
      for (const g of activeGraphics) {
        log('info', `POST /edits/${editId}/listings/${lang}/${g.imageType} (${g.originalName})`);
        await publisher.edits.images.upload({
          packageName,
          editId,
          language: lang,
          imageType: g.imageType,
          media: {
            mimeType: g.mimeType || 'image/png',
            body: fs.createReadStream(g.storedPath),
          },
        });
      }
      step('graphics', 'done', `${activeGraphics.length} uploaded`);
      log('success', `Uploaded ${activeGraphics.length} graphic asset(s) to ${lang}.`);
    } else {
      step('graphics', 'skipped', 'No assets attached');
    }

    // Step 6: Validate Edit
    step('validate', 'running', 'Validating transaction with Google Play');
    log('info', `POST /edits/${editId}:validate`);
    await publisher.edits.validate({ packageName, editId });
    step('validate', 'done', 'Validated by Google Play');
    log('success', 'Google Play validated the edit with zero errors.');

    // Step 7: Commit or Clean Up Dry Run
    if (dryRun) {
      step('commit', 'skipped', 'Dry-run mode — cleaning up edit');
      await publisher.edits.delete({ packageName, editId }).catch(() => {});
      log('success', 'Dry-run passed! Temporary edit deleted cleanly without publishing.');
    } else {
      step('commit', 'running', 'Committing release to Google Play');
      log('info', `POST /edits/${editId}:commit`);
      await publisher.edits.commit({ packageName, editId });
      step('commit', 'done', 'Committed to Google Play');
      log('success', `Release committed! versionCode ${uploadedVersionCode} is now live on the "${track}" track in Google Play Console.`);
    }

    return {
      ok: true,
      simulated: false,
      dryRun: Boolean(dryRun),
      editId,
      packageName,
      versionCode: uploadedVersionCode,
      versionName: build.manifest.versionName,
      track,
      status,
    };
  } catch (err) {
    const explained = explainPlayApiError(err, packageName);
    log('error', `Google Play API Error (${explained.code}): ${explained.message}`);
    if (explained.hint) {
      log('warn', `How to fix: ${explained.hint}`);
    }
    if (editId) {
      await publisher.edits.delete({ packageName, editId }).catch(() => {});
      log('info', `Rolled back uncommitted edit ${editId}.`);
    }
    return {
      ok: false,
      simulated: false,
      dryRun: Boolean(dryRun),
      error: explained,
      packageName,
      versionCode: build.manifest.versionCode,
      versionName: build.manifest.versionName,
      track,
      status,
    };
  }
}
