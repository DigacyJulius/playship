/**
 * Generates tailored GitHub Actions CI/CD workflow YAML and standalone CLI publish script
 * from the user's current PlayShip release configuration.
 */

export function generateCicdArtifacts(config) {
  const packageName = config.packageName || 'com.yourcompany.app';
  const track = config.track || 'internal';
  const status = config.status || 'completed';
  const rollout = status === 'inProgress' ? config.rolloutFraction || 0.1 : null;
  const inAppUpdatePriority = config.inAppUpdatePriority || 0;
  const releaseNotes = (config.releaseNotes || []).find((n) => n.text?.trim())?.text?.trim() || 'Bug fixes and performance improvements.';

  const githubActionsYaml = `name: Publish Android App to Google Play

on:
  push:
    tags:
      - 'v*'
  workflow_dispatch:
    inputs:
      track:
        description: 'Google Play release track'
        required: true
        default: '${track}'
        type: choice
        options:
          - internal
          - alpha
          - beta
          - production

jobs:
  build-and-publish:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Set up JDK 21
        uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '21'

      - name: Decode Upload Keystore
        run: |
          echo "\${{ secrets.ANDROID_KEYSTORE_BASE64 }}" | base64 --decode > app/upload-keystore.jks

      - name: Build Signed Android App Bundle (.aab)
        env:
          KEYSTORE_PASSWORD: \${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          KEY_ALIAS: \${{ secrets.ANDROID_KEY_ALIAS }}
          KEY_PASSWORD: \${{ secrets.ANDROID_KEY_PASSWORD }}
        run: |
          chmod +x ./gradlew
          ./gradlew bundleRelease

      - name: Upload to Google Play Console
        uses: r0adkll/upload-google-play@v1
        with:
          serviceAccountJsonPlainText: \${{ secrets.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON }}
          packageName: ${packageName}
          releaseFiles: app/build/outputs/bundle/release/app-release.aab
          track: \${{ github.event.inputs.track || '${track}' }}
          status: ${status}${rollout ? `\n          userFraction: ${rollout}` : ''}${inAppUpdatePriority ? `\n          inAppUpdatePriority: ${inAppUpdatePriority}` : ''}
          whatsNewDirectory: distribution/whatsnew
`;

  const cliScript = `#!/usr/bin/env node
/**
 * PlayShip Standalone Google Play Publisher CLI
 * Usage:
 *   GOOGLE_PLAY_JSON=./service-account.json node publish-play.mjs ./app-release.aab
 */

import fs from 'node:fs';
import { google } from 'googleapis';

const artifactPath = process.argv[2];
const keyPath = process.env.GOOGLE_PLAY_JSON;
const packageName = process.env.PACKAGE_NAME || '${packageName}';
const track = process.env.PLAY_TRACK || '${track}';
const status = process.env.PLAY_STATUS || '${status}';
const dryRun = process.env.DRY_RUN === 'true';

if (!artifactPath || !keyPath) {
  console.error('Usage: GOOGLE_PLAY_JSON=./service-account.json node publish-play.mjs <path-to.aab|apk>');
  process.exit(1);
}

const isAab = artifactPath.toLowerCase().endsWith('.aab');
const credentials = JSON.parse(fs.readFileSync(keyPath, 'utf8'));

const auth = new google.auth.GoogleAuth({
  credentials,
  scopes: ['https://www.googleapis.com/auth/androidpublisher'],
});
const publisher = google.androidpublisher({ version: 'v3', auth });

async function main() {
  const { data: edit } = await publisher.edits.insert({ packageName });
  const editId = edit.id;
  console.log(\`Opened edit \${editId} for \${packageName}\`);

  const upload = isAab
    ? await publisher.edits.bundles.upload({
        packageName,
        editId,
        media: { mimeType: 'application/octet-stream', body: fs.createReadStream(artifactPath) },
      })
    : await publisher.edits.apks.upload({
        packageName,
        editId,
        media: { mimeType: 'application/vnd.android.package-archive', body: fs.createReadStream(artifactPath) },
      });

  const versionCode = String(upload.data.versionCode);
  console.log(\`Uploaded \${isAab ? 'AAB' : 'APK'} -> versionCode \${versionCode}\`);

  await publisher.edits.tracks.update({
    packageName,
    editId,
    track,
    requestBody: {
      track,
      releases: [
        {
          status,
          versionCodes: [versionCode],${rollout ? `\n          userFraction: ${rollout},` : ''}
          releaseNotes: [{ language: 'en-US', text: ${JSON.stringify(releaseNotes)} }],
        },
      ],
    },
  });

  await publisher.edits.validate({ packageName, editId });
  console.log('Edit validated successfully.');

  if (dryRun) {
    await publisher.edits.delete({ packageName, editId });
    console.log('DRY_RUN=true -> temporary edit deleted without committing.');
  } else {
    await publisher.edits.commit({ packageName, editId });
    console.log(\`Committed versionCode \${versionCode} to track "\${track}"!\`);
  }
}

main().catch((err) => {
  console.error('Publish failed:', err?.response?.data?.error?.message || err.message);
  process.exit(1);
});
`;

  return { githubActionsYaml, cliScript };
}
