/**
 * Unified Android APK & AAB Inspector + Google Play Pre-Flight Compliance Engine.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import AdmZip from 'adm-zip';
import { parseAxmlManifest } from './axml.js';
import { parseAabProtoManifest } from './aabProto.js';

const execFileAsync = promisify(execFile);

const SENSITIVE_PERMISSIONS = {
  'android.permission.MANAGE_EXTERNAL_STORAGE': {
    label: 'All Files Access',
    policy: 'Requires Play Console "All files access" declaration & justification.',
  },
  'android.permission.REQUEST_INSTALL_PACKAGES': {
    label: 'Install Unknown Apps',
    policy: 'Restricted to file managers, browsers, or enterprise app stores.',
  },
  'android.permission.QUERY_ALL_PACKAGES': {
    label: 'Query All Packages',
    policy: 'Requires Play Console declaration explaining core app functionality.',
  },
  'android.permission.ACCESS_BACKGROUND_LOCATION': {
    label: 'Background Location',
    policy: 'Requires prominent in-app disclosure + Play Console video walkthrough.',
  },
  'android.permission.READ_SMS': {
    label: 'Read SMS',
    policy: 'Restricted to default SMS/Assistant apps; requires permissions declaration.',
  },
  'android.permission.SEND_SMS': {
    label: 'Send SMS',
    policy: 'Restricted permission; requires Play Console SMS/Call Log declaration.',
  },
  'android.permission.READ_CALL_LOG': {
    label: 'Call Log Access',
    policy: 'Restricted to default phone handler apps; requires declaration.',
  },
  'android.permission.USE_EXACT_ALARM': {
    label: 'Exact Alarm',
    policy: 'Allowed only for alarm clock, calendar, or timer apps.',
  },
  'android.permission.READ_MEDIA_IMAGES': {
    label: 'Read Media Images',
    policy: 'Google Play Photo & Video policy prefers Android Photo Picker for one-time access.',
  },
  'android.permission.READ_MEDIA_VIDEO': {
    label: 'Read Media Video',
    policy: 'Google Play Photo & Video policy prefers Android Photo Picker for one-time access.',
  },
  'android.permission.SYSTEM_ALERT_WINDOW': {
    label: 'Draw Over Other Apps',
    policy: 'Reviewed closely for deceptive overlays; ensure clear user benefit.',
  },
};

const ANDROID_SDK_NAMES = {
  21: 'Android 5.0 (Lollipop)',
  23: 'Android 6.0 (Marshmallow)',
  24: 'Android 7.0 (Nougat)',
  26: 'Android 8.0 (Oreo)',
  28: 'Android 9 (Pie)',
  29: 'Android 10',
  30: 'Android 11',
  31: 'Android 12',
  32: 'Android 12L',
  33: 'Android 13',
  34: 'Android 14',
  35: 'Android 15',
  36: 'Android 16',
};

// Required target SDK on Google Play (API 35 mandatory since Aug 2025, API 36 since Aug 2026)
const REQUIRED_TARGET_SDK = 35;
const RECOMMENDED_TARGET_SDK = 36;

/**
 * Checks whether an APK contains an APK Signing Block ("APK Sig Block 42") for v2/v3 signing.
 */
function detectApkSigningBlock(fileBuffer) {
  const magic = Buffer.from('APK Sig Block 42', 'ascii');
  const idx = fileBuffer.lastIndexOf(magic);
  if (idx === -1 || idx < 24) {
    return { hasV2V3Block: false, schemes: [] };
  }

  const schemes = [];
  try {
    // Size of block (uint64 LE) sits right before the 16-byte magic
    const blockSize = Number(fileBuffer.readBigUInt64LE(idx - 8));
    const blockStart = Math.max(0, idx + 16 - blockSize - 8);
    const blockSlice = fileBuffer.subarray(blockStart, idx - 8);

    // Known APK Signature Scheme IDs:
    // v2: 0x7109871a, v3: 0xf05368c0, v3.1: 0x1b93ad61
    const v2Id = Buffer.from([0x1a, 0x87, 0x09, 0x71]);
    const v3Id = Buffer.from([0xc0, 0x68, 0x53, 0xf0]);
    const v31Id = Buffer.from([0x61, 0xad, 0x93, 0x1b]);

    if (blockSlice.includes(v2Id)) schemes.push('v2');
    if (blockSlice.includes(v3Id)) schemes.push('v3');
    if (blockSlice.includes(v31Id)) schemes.push('v3.1');
    if (schemes.length === 0) schemes.push('v2/v3');
  } catch {
    schemes.push('v2/v3');
  }

  return { hasV2V3Block: true, schemes };
}

/**
 * Inspects META-INF signing certificate using OpenJDK `keytool -printcert`.
 */
async function inspectSigningCert(zip, certEntry) {
  if (!certEntry) return null;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playship-cert-'));
  const certPath = path.join(tmpDir, path.basename(certEntry.entryName));
  try {
    await fs.writeFile(certPath, certEntry.getData());
    const { stdout } = await execFileAsync('keytool', ['-printcert', '-file', certPath], {
      timeout: 5000,
    });

    const ownerMatch = stdout.match(/Owner:\s*(.+)/);
    const issuerMatch = stdout.match(/Issuer:\s*(.+)/);
    const validMatch = stdout.match(/Valid from:\s*(.+?)\s+until:\s*(.+)/);
    const sha256Match = stdout.match(/SHA256:\s*([A-F0-9:]+)/i);
    const sha1Match = stdout.match(/SHA1:\s*([A-F0-9:]+)/i);
    const sigAlgMatch = stdout.match(/Signature algorithm name:\s*(.+)/);

    const owner = ownerMatch ? ownerMatch[1].trim() : 'Unknown';
    const validUntil = validMatch ? validMatch[2].trim() : null;
    const isDebugCert =
      /CN=Android Debug/i.test(owner) || /O=Android/i.test(owner) && /Debug/i.test(owner);

    let isExpired = false;
    if (validUntil) {
      const parsedDate = Date.parse(validUntil);
      if (!Number.isNaN(parsedDate)) {
        isExpired = parsedDate < Date.now();
      }
    }

    return {
      certFile: certEntry.entryName,
      owner,
      issuer: issuerMatch ? issuerMatch[1].trim() : owner,
      validFrom: validMatch ? validMatch[1].trim() : null,
      validUntil,
      sha256: sha256Match ? sha256Match[1].trim() : null,
      sha1: sha1Match ? sha1Match[1].trim() : null,
      signatureAlgorithm: sigAlgMatch ? sigAlgMatch[1].trim() : null,
      isDebugCert,
      isExpired,
    };
  } catch (err) {
    return {
      certFile: certEntry.entryName,
      owner: 'Signed (certificate details unavailable)',
      error: err.message,
      isDebugCert: false,
      isExpired: false,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function inspectBuildFile(filePath, originalName) {
  const stat = await fs.stat(filePath);
  const fileBuffer = await fs.readFile(filePath);
  const sha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');

  let zip;
  try {
    zip = new AdmZip(fileBuffer);
  } catch {
    throw new Error('File is not a valid ZIP-based Android .apk or .aab archive.');
  }

  const entries = zip.getEntries();
  const entryMap = new Map(entries.map((e) => [e.entryName, e]));

  const hasBundleConfig = entryMap.has('BundleConfig.pb');
  const aabManifestEntry = entryMap.get('base/manifest/AndroidManifest.xml');
  const apkManifestEntry = entryMap.get('AndroidManifest.xml');

  let buildType = null;
  let manifest = null;

  if (hasBundleConfig || aabManifestEntry) {
    buildType = 'aab';
    if (!aabManifestEntry) {
      throw new Error('AAB archive is missing base/manifest/AndroidManifest.xml.');
    }
    manifest = parseAabProtoManifest(aabManifestEntry.getData());
  } else if (apkManifestEntry) {
    buildType = 'apk';
    manifest = parseAxmlManifest(apkManifestEntry.getData());
  } else {
    throw new Error(
      'Archive does not contain AndroidManifest.xml (APK) or base/manifest/AndroidManifest.xml (AAB).'
    );
  }

  // Inspect native ABIs, DEX files, assets, resources, and signing files
  const abis = new Set();
  let dexCount = 0;
  let resourceCount = 0;
  let assetCount = 0;
  let certEntry = null;
  let hasManifestMf = false;

  for (const entry of entries) {
    const name = entry.entryName;
    const libMatch = name.match(/^(?:base\/)?lib\/([^/]+)\/.+\.so$/);
    if (libMatch) {
      abis.add(libMatch[1]);
    }
    if (/^(?:base\/dex\/)?classes\d*\.dex$/.test(name)) {
      dexCount += 1;
    }
    if (/^(?:base\/)?res\//.test(name)) {
      resourceCount += 1;
    }
    if (/^(?:base\/)?assets\//.test(name)) {
      assetCount += 1;
    }
    if (name === 'META-INF/MANIFEST.MF') {
      hasManifestMf = true;
    }
    if (/^META-INF\/.+\.(RSA|DSA|EC)$/i.test(name) && !certEntry) {
      certEntry = entry;
    }
  }

  const sigBlock = buildType === 'apk' ? detectApkSigningBlock(fileBuffer) : { hasV2V3Block: false, schemes: [] };
  const certInfo = await inspectSigningCert(zip, certEntry);
  const schemes = [];
  if (certEntry && hasManifestMf) schemes.push('v1 (JAR)');
  if (sigBlock.hasV2V3Block) schemes.push(...sigBlock.schemes);

  const isSigned = schemes.length > 0;
  const nativeAbis = Array.from(abis).sort();
  const flaggedPermissions = (manifest.permissions || [])
    .filter((p) => SENSITIVE_PERMISSIONS[p])
    .map((p) => ({
      permission: p,
      ...SENSITIVE_PERMISSIONS[p],
    }));

  const buildInfo = {
    originalName: originalName || path.basename(filePath),
    storedPath: filePath,
    buildType, // 'apk' | 'aab'
    fileSizeBytes: stat.size,
    fileSizeMB: Number((stat.size / (1024 * 1024)).toFixed(2)),
    sha256,
    entryCount: entries.length,
    dexCount,
    resourceCount,
    assetCount,
    nativeAbis,
    manifest: {
      ...manifest,
      minSdkLabel: ANDROID_SDK_NAMES[manifest.minSdkVersion] || (manifest.minSdkVersion ? `API ${manifest.minSdkVersion}` : 'Unknown'),
      targetSdkLabel:
        ANDROID_SDK_NAMES[manifest.targetSdkVersion] || (manifest.targetSdkVersion ? `API ${manifest.targetSdkVersion}` : 'Unknown'),
    },
    signing: {
      isSigned,
      schemes,
      certificate: certInfo,
    },
    flaggedPermissions,
  };

  const checks = runComplianceChecks(buildInfo);

  const blockers = checks.filter((c) => c.status === 'fail').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  const passed = checks.filter((c) => c.status === 'pass').length;

  return {
    ...buildInfo,
    compliance: {
      readyForNewApp: blockers === 0 && buildType === 'aab',
      readyForLegacyUpdate: blockers === 0,
      blockers,
      warnings,
      passed,
      total: checks.length,
      checks,
    },
  };
}

function runComplianceChecks(info) {
  const checks = [];
  const m = info.manifest;

  // 1. Format Gate: AAB vs APK
  if (info.buildType === 'aab') {
    checks.push({
      id: 'format',
      title: 'Android App Bundle (.aab) format',
      status: 'pass',
      detail: 'Valid AAB format — accepted for both new Google Play apps and updates.',
    });
  } else {
    checks.push({
      id: 'format',
      title: 'APK uploaded instead of Android App Bundle (.aab)',
      status: 'warn',
      isApkWarning: true,
      detail:
        'Google Play requires .aab for all new apps (since Aug 2021). APKs can only be uploaded to legacy apps originally created before Aug 2021.',
      remediation:
        'If you have the Android source code, run `./gradlew bundleRelease` to output `app/build/outputs/bundle/release/app-release.aab`. If you only have an APK for a legacy Play app, PlayShip can still upload it via `edits.apks.upload`.',
    });
  }

  // 2. Package Name
  const pkgValid =
    typeof m.packageName === 'string' &&
    /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(m.packageName);
  const isExamplePkg = pkgValid && /(^|\.)example(\.|$)/i.test(m.packageName);
  if (!pkgValid) {
    checks.push({
      id: 'package',
      title: 'Application ID / Package name',
      status: 'fail',
      detail: 'Could not extract a valid reverse-domain package name from AndroidManifest.xml.',
      remediation: 'Set `applicationId` in `app/build.gradle` (e.g., `com.yourcompany.appname`).',
    });
  } else if (isExamplePkg) {
    checks.push({
      id: 'package',
      title: 'Placeholder package name detected',
      status: 'fail',
      detail: `Package "${m.packageName}" uses the reserved ".example." namespace, which Google Play rejects.`,
      remediation: 'Change `applicationId` to your own unique domain namespace before publishing.',
    });
  } else {
    checks.push({
      id: 'package',
      title: 'Application ID valid',
      status: 'pass',
      detail: `Detected package ID: ${m.packageName}`,
    });
  }

  // 3. Version Code & Name
  if (!m.versionCode || m.versionCode < 1) {
    checks.push({
      id: 'version',
      title: 'Missing or invalid versionCode',
      status: 'fail',
      detail: 'Google Play requires a strictly increasing positive integer `versionCode`.',
      remediation: 'Set `versionCode` >= 1 in your Gradle configuration.',
    });
  } else {
    checks.push({
      id: 'version',
      title: 'Versioning metadata',
      status: 'pass',
      detail: `versionCode ${m.versionCode}${m.versionName ? ` (v${m.versionName})` : ''}`,
    });
  }

  // 4. Target SDK Level
  if (!m.targetSdkVersion) {
    checks.push({
      id: 'target_sdk',
      title: 'targetSdkVersion not detected',
      status: 'warn',
      detail: `Manifest does not declare targetSdkVersion explicitly. Google Play requires API ${REQUIRED_TARGET_SDK}+.`,
      remediation: `Set \`targetSdk = ${RECOMMENDED_TARGET_SDK}\` in your Gradle build config.`,
    });
  } else if (m.targetSdkVersion < REQUIRED_TARGET_SDK) {
    checks.push({
      id: 'target_sdk',
      title: `Target SDK API ${m.targetSdkVersion} is below Play Store minimum`,
      status: 'fail',
      detail: `Google Play requires apps to target at least API ${REQUIRED_TARGET_SDK} (Android 15) for new releases and updates.`,
      remediation: `Update \`targetSdk\` to ${RECOMMENDED_TARGET_SDK} (or at least ${REQUIRED_TARGET_SDK}) in build.gradle and re-test.`,
    });
  } else if (m.targetSdkVersion < RECOMMENDED_TARGET_SDK) {
    checks.push({
      id: 'target_sdk',
      title: `Target SDK API ${m.targetSdkVersion} (${m.targetSdkLabel})`,
      status: 'warn',
      detail: `Meets API ${REQUIRED_TARGET_SDK}, but Google Play's annual target API deadline moves to API ${RECOMMENDED_TARGET_SDK} (Android 16).`,
      remediation: `Consider upgrading \`targetSdk\` to ${RECOMMENDED_TARGET_SDK} to stay ahead of Play Console warnings.`,
    });
  } else {
    checks.push({
      id: 'target_sdk',
      title: `Target SDK API ${m.targetSdkVersion} (${m.targetSdkLabel})`,
      status: 'pass',
      detail: 'Meets current Google Play target API level requirements.',
    });
  }

  // 5. Debuggable flag
  if (m.debuggable) {
    checks.push({
      id: 'debuggable',
      title: 'Build is marked android:debuggable="true"',
      status: 'fail',
      detail: 'Google Play strictly blocks uploading debuggable APKs/AABs.',
      remediation: 'Build using the `release` variant (`./gradlew bundleRelease`) and remove `android:debuggable="true"` from AndroidManifest.xml.',
    });
  } else {
    checks.push({
      id: 'debuggable',
      title: 'Release build (non-debuggable)',
      status: 'pass',
      detail: 'android:debuggable is false / unset.',
    });
  }

  // 6. Code Signing
  if (!info.signing.isSigned) {
    checks.push({
      id: 'signing',
      title: 'Unsigned build',
      status: 'fail',
      detail: 'No JAR (v1) or APK Signature Scheme (v2/v3) signature found.',
      remediation:
        'Sign the release build with your upload keystore (`jarsigner` for AAB or `apksigner` / Gradle `signingConfigs` for APK).',
    });
  } else if (info.signing.certificate?.isDebugCert) {
    checks.push({
      id: 'signing',
      title: 'Signed with Android Debug Keystore',
      status: 'fail',
      detail: `Certificate owner "${info.signing.certificate.owner}" is a debug key. Google Play rejects debug-signed uploads.`,
      remediation:
        'Generate a release upload keystore via `keytool -genkeypair` and sign the release build with it.',
    });
  } else if (info.signing.certificate?.isExpired) {
    checks.push({
      id: 'signing',
      title: 'Signing certificate has expired',
      status: 'fail',
      detail: `Certificate expired on ${info.signing.certificate.validUntil}.`,
      remediation: 'Renew or request an upload key reset in Play Console -> Setup -> App signing.',
    });
  } else {
    checks.push({
      id: 'signing',
      title: `Signed (${info.signing.schemes.join(', ')})`,
      status: 'pass',
      detail: info.signing.certificate?.owner
        ? `Signer: ${info.signing.certificate.owner}`
        : 'Valid signature block detected.',
    });
  }

  // 7. 64-bit native library compliance
  const has32Bit = info.nativeAbis.includes('armeabi-v7a') || info.nativeAbis.includes('x86');
  const has64Bit = info.nativeAbis.includes('arm64-v8a') || info.nativeAbis.includes('x86_64');
  if (has32Bit && !has64Bit) {
    checks.push({
      id: 'abi64',
      title: 'Missing 64-bit native libraries (arm64-v8a)',
      status: 'fail',
      detail: `Detected 32-bit ABIs (${info.nativeAbis.join(', ')}) without a 64-bit counterpart. Google Play mandates 64-bit support.`,
      remediation: 'Include `arm64-v8a` in `ndk.abiFilters` and rebuild.',
    });
  } else if (info.nativeAbis.length > 0) {
    checks.push({
      id: 'abi64',
      title: '64-bit native architecture compliance',
      status: 'pass',
      detail: `Included ABIs: ${info.nativeAbis.join(', ')}`,
    });
  } else {
    checks.push({
      id: 'abi64',
      title: 'Pure JVM / DEX build (architecture independent)',
      status: 'pass',
      detail: 'No native .so libraries — compatible with 32-bit and 64-bit devices.',
    });
  }

  // 8. Size Limit
  const maxMB = info.buildType === 'aab' ? 200 : 100;
  if (info.fileSizeMB > maxMB) {
    checks.push({
      id: 'size',
      title: `Artifact size (${info.fileSizeMB} MB) exceeds ${maxMB} MB limit`,
      status: 'warn',
      detail:
        info.buildType === 'aab'
          ? 'Compressed download size per device must stay under 200 MB (use Play Asset Delivery for larger media).'
          : 'Legacy APKs over 100 MB are rejected on Play Store; switch to AAB + Play Asset Delivery.',
      remediation: 'Enable R8 code shrinking, WebP assets, or Play Asset Delivery.',
    });
  } else {
    checks.push({
      id: 'size',
      title: `Artifact size (${info.fileSizeMB} MB)`,
      status: 'pass',
      detail: `Within Google Play ${maxMB} MB limit.`,
    });
  }

  // 9. Sensitive Permissions Audit
  if (info.flaggedPermissions.length > 0) {
    checks.push({
      id: 'permissions',
      title: `${info.flaggedPermissions.length} restricted permission(s) require Play Console declarations`,
      status: 'warn',
      detail: info.flaggedPermissions.map((p) => p.label).join(', '),
      remediation:
        'Complete the corresponding App Content declaration forms in Play Console before submitting to production.',
    });
  } else {
    checks.push({
      id: 'permissions',
      title: 'Permissions policy audit',
      status: 'pass',
      detail: `${m.permissions.length} permission(s) declared; none require special high-risk Play Console approval forms.`,
    });
  }

  return checks;
}
