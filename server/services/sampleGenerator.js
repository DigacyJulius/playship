/**
 * Generates genuine, signed sample .apk and .aab artifacts using binary AXML / Protobuf
 * and OpenJDK keytool + jarsigner so users can test PlayShip's inspector & pipeline immediately.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import AdmZip from 'adm-zip';

const execFileAsync = promisify(execFile);

// ---- Binary AXML writer (minimal valid AndroidManifest.xml for sample APK) ----
function buildSampleAxml({
  packageName,
  versionCode,
  versionName,
  minSdk,
  targetSdk,
  appLabel,
  permissions,
}) {
  const strings = [];
  const strIndex = (s) => {
    const idx = strings.indexOf(s);
    if (idx !== -1) return idx;
    strings.push(s);
    return strings.length - 1;
  };

  // Pre-populate strings
  const androidNs = 'http://schemas.android.com/apk/res/android';
  const nsIdx = strIndex(androidNs);
  const tagManifest = strIndex('manifest');
  const tagUsesSdk = strIndex('uses-sdk');
  const tagUsesPerm = strIndex('uses-permission');
  const tagApp = strIndex('application');
  const tagActivity = strIndex('activity');

  const attrPackage = strIndex('package');
  const attrVersionCode = strIndex('versionCode');
  const attrVersionName = strIndex('versionName');
  const attrMinSdk = strIndex('minSdkVersion');
  const attrTargetSdk = strIndex('targetSdkVersion');
  const attrName = strIndex('name');
  const attrLabel = strIndex('label');
  const attrDebuggable = strIndex('debuggable');

  const valPackage = strIndex(packageName);
  const valVersionName = strIndex(versionName);
  const valLabel = strIndex(appLabel);
  const valActivity = strIndex(`${packageName}.MainActivity`);
  const permIndices = permissions.map((p) => strIndex(p));

  const TYPE_STRING = 0x03;
  const TYPE_INT_DEC = 0x10;
  const TYPE_INT_BOOLEAN = 0x12;

  function makeStartElement(nameIdx, attrs) {
    const headerSize = 16;
    const bodyPrefix = 20; // ns(4), name(4), attrStart(2), attrSize(2), attrCount(2), idIdx(2), classIdx(2), styleIdx(2)
    const attrSize = 20;
    const chunkSize = headerSize + bodyPrefix + attrs.length * attrSize;
    const buf = Buffer.alloc(chunkSize);
    buf.writeUInt16LE(0x0102, 0); // CHUNK_XML_START_ELEMENT
    buf.writeUInt16LE(headerSize, 2);
    buf.writeUInt32LE(chunkSize, 4);
    buf.writeUInt32LE(1, 8); // lineNumber
    buf.writeInt32LE(-1, 12); // comment
    buf.writeInt32LE(-1, 16); // ns
    buf.writeInt32LE(nameIdx, 20); // name
    buf.writeUInt16LE(20, 24); // attributeStart (relative to headerSize)
    buf.writeUInt16LE(attrSize, 26);
    buf.writeUInt16LE(attrs.length, 28);

    let pos = headerSize + bodyPrefix;
    for (const a of attrs) {
      buf.writeInt32LE(a.ns ?? -1, pos);
      buf.writeInt32LE(a.nameIdx, pos + 4);
      buf.writeInt32LE(a.rawIdx ?? -1, pos + 8);
      buf.writeUInt16LE(8, pos + 12); // Res_value size
      buf.writeUInt8(0, pos + 14);
      buf.writeUInt8(a.type, pos + 15);
      buf.writeInt32LE(a.data, pos + 16);
      pos += attrSize;
    }
    return buf;
  }

  function makeEndElement(nameIdx) {
    const buf = Buffer.alloc(24);
    buf.writeUInt16LE(0x0103, 0);
    buf.writeUInt16LE(16, 2);
    buf.writeUInt32LE(24, 4);
    buf.writeUInt32LE(1, 8);
    buf.writeInt32LE(-1, 12);
    buf.writeInt32LE(-1, 16);
    buf.writeInt32LE(nameIdx, 20);
    return buf;
  }

  // Build UTF-8 string pool chunk
  const encodedEntries = [];
  const offsets = [];
  let cursor = 0;
  for (const s of strings) {
    offsets.push(cursor);
    const utf8Bytes = Buffer.from(s, 'utf8');
    const entry = Buffer.concat([
      Buffer.from([s.length & 0x7f, utf8Bytes.length & 0x7f]),
      utf8Bytes,
      Buffer.from([0]),
    ]);
    encodedEntries.push(entry);
    cursor += entry.length;
  }

  const rawPoolData = Buffer.concat(encodedEntries);
  const padLen = (4 - (rawPoolData.length % 4)) % 4;
  const poolData = padLen ? Buffer.concat([rawPoolData, Buffer.alloc(padLen)]) : rawPoolData;

  const spHeaderSize = 28;
  const offsetsBytes = Buffer.alloc(offsets.length * 4);
  offsets.forEach((off, i) => offsetsBytes.writeUInt32LE(off, i * 4));
  const stringsStart = spHeaderSize + offsetsBytes.length;
  const spChunkSize = stringsStart + poolData.length;

  const spHeader = Buffer.alloc(spHeaderSize);
  spHeader.writeUInt16LE(0x0001, 0); // CHUNK_STRING_POOL
  spHeader.writeUInt16LE(spHeaderSize, 2);
  spHeader.writeUInt32LE(spChunkSize, 4);
  spHeader.writeUInt32LE(strings.length, 8);
  spHeader.writeUInt32LE(0, 12); // styleCount
  spHeader.writeUInt32LE(1 << 8, 16); // UTF-8 flag
  spHeader.writeUInt32LE(stringsStart, 20);
  spHeader.writeUInt32LE(0, 24); // stylesStart

  const stringPoolChunk = Buffer.concat([spHeader, offsetsBytes, poolData]);

  const xmlChunks = [
    makeStartElement(tagManifest, [
      { ns: -1, nameIdx: attrPackage, rawIdx: valPackage, type: TYPE_STRING, data: valPackage },
      { ns: nsIdx, nameIdx: attrVersionCode, rawIdx: -1, type: TYPE_INT_DEC, data: versionCode },
      { ns: nsIdx, nameIdx: attrVersionName, rawIdx: valVersionName, type: TYPE_STRING, data: valVersionName },
    ]),
    makeStartElement(tagUsesSdk, [
      { ns: nsIdx, nameIdx: attrMinSdk, rawIdx: -1, type: TYPE_INT_DEC, data: minSdk },
      { ns: nsIdx, nameIdx: attrTargetSdk, rawIdx: -1, type: TYPE_INT_DEC, data: targetSdk },
    ]),
    makeEndElement(tagUsesSdk),
    ...permIndices.flatMap((pIdx) => [
      makeStartElement(tagUsesPerm, [
        { ns: nsIdx, nameIdx: attrName, rawIdx: pIdx, type: TYPE_STRING, data: pIdx },
      ]),
      makeEndElement(tagUsesPerm),
    ]),
    makeStartElement(tagApp, [
      { ns: nsIdx, nameIdx: attrLabel, rawIdx: valLabel, type: TYPE_STRING, data: valLabel },
      { ns: nsIdx, nameIdx: attrDebuggable, rawIdx: -1, type: TYPE_INT_BOOLEAN, data: 0 },
    ]),
    makeStartElement(tagActivity, [
      { ns: nsIdx, nameIdx: attrName, rawIdx: valActivity, type: TYPE_STRING, data: valActivity },
    ]),
    makeEndElement(tagActivity),
    makeEndElement(tagApp),
    makeEndElement(tagManifest),
  ];

  const body = Buffer.concat([stringPoolChunk, ...xmlChunks]);
  const rootHeader = Buffer.alloc(8);
  rootHeader.writeUInt16LE(0x0003, 0); // CHUNK_AXML_FILE
  rootHeader.writeUInt16LE(8, 2);
  rootHeader.writeUInt32LE(8 + body.length, 4);

  return Buffer.concat([rootHeader, body]);
}

// ---- Minimal Protobuf encoder for sample AAB base/manifest/AndroidManifest.xml ----
function encodeVarint(num) {
  let n = BigInt(num);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function pbFieldBytes(fieldNumber, payload) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function pbString(fieldNumber, str) {
  return pbFieldBytes(fieldNumber, Buffer.from(str, 'utf8'));
}

function pbXmlAttr(name, value) {
  const parts = [pbString(2, name), pbString(3, String(value))];
  return Buffer.concat(parts);
}

function pbXmlElement(tag, attrs = [], children = []) {
  const parts = [pbString(3, tag)];
  for (const [k, v] of Object.entries(attrs)) {
    parts.push(pbFieldBytes(4, pbXmlAttr(k, v)));
  }
  for (const child of children) {
    parts.push(pbFieldBytes(5, child));
  }
  return pbFieldBytes(1, Buffer.concat(parts));
}

function buildSampleAabManifest({
  packageName,
  versionCode,
  versionName,
  minSdk,
  targetSdk,
  appLabel,
  permissions,
}) {
  const children = [
    pbXmlElement('uses-sdk', {
      minSdkVersion: minSdk,
      targetSdkVersion: targetSdk,
    }),
    ...permissions.map((p) => pbXmlElement('uses-permission', { name: p })),
    pbXmlElement(
      'application',
      { label: appLabel, debuggable: 'false' },
      [pbXmlElement('activity', { name: `${packageName}.MainActivity` })]
    ),
  ];

  return pbXmlElement(
    'manifest',
    {
      package: packageName,
      versionCode,
      versionName,
    },
    children
  );
}

async function ensureSampleKeystore(dataDir) {
  const keystorePath = path.join(dataDir, 'sample-upload-key.jks');
  try {
    await fs.access(keystorePath);
    return keystorePath;
  } catch {
    await fs.mkdir(dataDir, { recursive: true });
    await execFileAsync('keytool', [
      '-genkeypair',
      '-v',
      '-keystore',
      keystorePath,
      '-alias',
      'playship-upload',
      '-keyalg',
      'RSA',
      '-keysize',
      '2048',
      '-validity',
      '10000',
      '-storepass',
      'playship123',
      '-keypass',
      'playship123',
      '-dname',
      'CN=PlayShip Studio Release, OU=Mobile Engineering, O=PlayShip Labs, L=San Francisco, ST=CA, C=US',
    ]);
    return keystorePath;
  }
}

export async function generateSampleBuild({ type = 'apk', outputDir, dataDir }) {
  await fs.mkdir(outputDir, { recursive: true });
  const keystorePath = await ensureSampleKeystore(dataDir);

  const meta =
    type === 'aab'
      ? {
          filename: 'nova-notes-v2.4.0-release.aab',
          packageName: 'io.playship.novanotes',
          versionCode: 240,
          versionName: '2.4.0',
          minSdk: 24,
          targetSdk: 36,
          appLabel: 'Nova Notes',
          permissions: [
            'android.permission.INTERNET',
            'android.permission.POST_NOTIFICATIONS',
          ],
        }
      : {
          filename: 'nova-notes-v2.4.0-release.apk',
          packageName: 'io.playship.novanotes',
          versionCode: 240,
          versionName: '2.4.0',
          minSdk: 24,
          targetSdk: 35,
          appLabel: 'Nova Notes',
          permissions: [
            'android.permission.INTERNET',
            'android.permission.POST_NOTIFICATIONS',
            'android.permission.ACCESS_NETWORK_STATE',
          ],
        };

  const zip = new AdmZip();
  const dexStub = Buffer.concat([Buffer.from('dex\n039\0', 'ascii'), Buffer.alloc(1024, 0x01)]);
  const soStub = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(2048, 0x02)]);

  if (type === 'aab') {
    const manifestBuf = buildSampleAabManifest(meta);
    zip.addFile('BundleConfig.pb', Buffer.from([0x0a, 0x05, 0x31, 0x2e, 0x31, 0x37, 0x2e, 0x30]));
    zip.addFile('base/manifest/AndroidManifest.xml', manifestBuf);
    zip.addFile('base/dex/classes.dex', dexStub);
    zip.addFile('base/lib/arm64-v8a/libnovacore.so', soStub);
    zip.addFile('base/lib/armeabi-v7a/libnovacore.so', soStub);
    zip.addFile('base/res/drawable-xxhdpi/ic_launcher.png', Buffer.alloc(512, 0x89));
  } else {
    const manifestBuf = buildSampleAxml(meta);
    zip.addFile('AndroidManifest.xml', manifestBuf);
    zip.addFile('classes.dex', dexStub);
    zip.addFile('lib/arm64-v8a/libnovacore.so', soStub);
    zip.addFile('lib/armeabi-v7a/libnovacore.so', soStub);
    zip.addFile('res/drawable-xxhdpi/ic_launcher.png', Buffer.alloc(512, 0x89));
  }

  const outPath = path.join(outputDir, `${Date.now()}-${meta.filename}`);
  zip.writeZip(outPath);

  // Sign with real jarsigner so keytool inspects a genuine X.509 certificate
  await execFileAsync('jarsigner', [
    '-keystore',
    keystorePath,
    '-storepass',
    'playship123',
    '-keypass',
    'playship123',
    '-sigalg',
    'SHA256withRSA',
    '-digestalg',
    'SHA-256',
    outPath,
    'playship-upload',
  ]);

  return { filePath: outPath, originalName: meta.filename };
}
