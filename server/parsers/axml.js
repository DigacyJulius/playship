/**
 * Pure Node.js Android Binary XML (AXML) parser for APK AndroidManifest.xml.
 * Supports UTF-8 and UTF-16 string pools, resource ID tables, and typed attributes.
 */

const CHUNK_AXML_FILE = 0x0003;
const CHUNK_STRING_POOL = 0x0001;
const CHUNK_RESOURCE_MAP = 0x0180;
const CHUNK_XML_START_ELEMENT = 0x0102;
const CHUNK_XML_END_ELEMENT = 0x0103;

const FLAG_UTF8 = 1 << 8;

const TYPE_NULL = 0x00;
const TYPE_REFERENCE = 0x01;
const TYPE_STRING = 0x03;
const TYPE_FLOAT = 0x04;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const TYPE_INT_BOOLEAN = 0x12;

// Well-known Android framework attribute resource IDs (fallback when string name is empty)
const ANDROID_ATTR_RES_IDS = {
  0x01010003: 'name',
  0x01010001: 'label',
  0x01010002: 'icon',
  0x0101000f: 'debuggable',
  0x0101020c: 'minSdkVersion',
  0x01010270: 'targetSdkVersion',
  0x01010271: 'maxSdkVersion',
  0x0101021b: 'versionCode',
  0x0101021c: 'versionName',
  0x01010280: 'allowBackup',
  0x010104ec: 'usesCleartextTraffic',
  0x01010572: 'compileSdkVersion',
  0x01010573: 'compileSdkVersionCodename',
  0x0101028e: 'required',
};

function readUtf8Length(buf, offset) {
  let len = buf.readUInt8(offset);
  offset += 1;
  if (len & 0x80) {
    len = ((len & 0x7f) << 8) | buf.readUInt8(offset);
    offset += 1;
  }
  return { len, offset };
}

function readUtf16Length(buf, offset) {
  let len = buf.readUInt16LE(offset);
  offset += 2;
  if (len & 0x8000) {
    len = ((len & 0x7fff) << 16) | buf.readUInt16LE(offset);
    offset += 2;
  }
  return { len, offset };
}

function parseStringPool(buf, chunkStart) {
  const stringCount = buf.readUInt32LE(chunkStart + 8);
  const flags = buf.readUInt32LE(chunkStart + 16);
  const stringsStart = buf.readUInt32LE(chunkStart + 20);
  const isUtf8 = Boolean(flags & FLAG_UTF8);

  const offsetsStart = chunkStart + 28;
  const dataStart = chunkStart + stringsStart;
  const strings = new Array(stringCount);

  for (let i = 0; i < stringCount; i++) {
    const relOffset = buf.readUInt32LE(offsetsStart + i * 4);
    let pos = dataStart + relOffset;
    if (pos >= buf.length) {
      strings[i] = '';
      continue;
    }

    if (isUtf8) {
      // UTF-8 format: utf16 char count, then utf8 byte count, then bytes + null terminator
      const first = readUtf8Length(buf, pos);
      const second = readUtf8Length(buf, first.offset);
      const byteLen = second.len;
      const start = second.offset;
      const end = Math.min(start + byteLen, buf.length);
      strings[i] = buf.toString('utf8', start, end);
    } else {
      // UTF-16LE format: char count, then UTF-16LE bytes
      const lenInfo = readUtf16Length(buf, pos);
      const start = lenInfo.offset;
      const end = Math.min(start + lenInfo.len * 2, buf.length);
      strings[i] = buf.toString('utf16le', start, end);
    }
  }

  return strings;
}

function decodeAttrValue(type, data, rawValueIdx, strings) {
  if (rawValueIdx >= 0 && rawValueIdx < strings.length && type === TYPE_STRING) {
    return strings[rawValueIdx];
  }

  switch (type) {
    case TYPE_STRING:
      return data >= 0 && data < strings.length ? strings[data] : '';
    case TYPE_INT_BOOLEAN:
      return data !== 0;
    case TYPE_INT_DEC:
      return data | 0; // signed 32-bit int
    case TYPE_INT_HEX:
      return '0x' + (data >>> 0).toString(16);
    case TYPE_REFERENCE:
      return `@0x${(data >>> 0).toString(16).padStart(8, '0')}`;
    case TYPE_FLOAT: {
      const tmp = Buffer.allocUnsafe(4);
      tmp.writeUInt32LE(data >>> 0, 0);
      return tmp.readFloatLE(0);
    }
    case TYPE_NULL:
      return null;
    default:
      if (rawValueIdx >= 0 && rawValueIdx < strings.length) {
        return strings[rawValueIdx];
      }
      return data | 0;
  }
}

export function parseAxmlManifest(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    throw new Error('Invalid AXML buffer');
  }

  const rootType = buffer.readUInt16LE(0);
  if (rootType !== CHUNK_AXML_FILE) {
    throw new Error(`Unexpected AXML root chunk type: 0x${rootType.toString(16)}`);
  }

  const headerSize = buffer.readUInt16LE(2);
  const fileSize = Math.min(buffer.readUInt32LE(4), buffer.length);

  let strings = [];
  let resourceIds = [];
  const elements = [];
  const stack = [];

  let offset = headerSize;
  while (offset + 8 <= fileSize) {
    const chunkType = buffer.readUInt16LE(offset);
    const chunkHeaderSize = buffer.readUInt16LE(offset + 2);
    const chunkSize = buffer.readUInt32LE(offset + 4);

    if (chunkSize < 8 || offset + chunkSize > buffer.length) {
      break;
    }

    if (chunkType === CHUNK_STRING_POOL) {
      strings = parseStringPool(buffer, offset);
    } else if (chunkType === CHUNK_RESOURCE_MAP) {
      const count = Math.floor((chunkSize - chunkHeaderSize) / 4);
      resourceIds = new Array(count);
      for (let i = 0; i < count; i++) {
        resourceIds[i] = buffer.readUInt32LE(offset + chunkHeaderSize + i * 4);
      }
    } else if (chunkType === CHUNK_XML_START_ELEMENT) {
      const nameIdx = buffer.readInt32LE(offset + 20);
      const attrStart = buffer.readUInt16LE(offset + 24);
      const attrSize = buffer.readUInt16LE(offset + 26);
      const attrCount = buffer.readUInt16LE(offset + 28);

      const tagName = nameIdx >= 0 && nameIdx < strings.length ? strings[nameIdx] : '';
      const attrs = {};
      const attrBase = offset + chunkHeaderSize + attrStart;

      for (let i = 0; i < attrCount; i++) {
        const pos = attrBase + i * attrSize;
        if (pos + 20 > offset + chunkSize) break;

        const attrNameIdx = buffer.readInt32LE(pos + 4);
        const rawValueIdx = buffer.readInt32LE(pos + 8);
        const valueType = buffer.readUInt8(pos + 15);
        const valueData = buffer.readInt32LE(pos + 16);

        let attrName =
          attrNameIdx >= 0 && attrNameIdx < strings.length ? strings[attrNameIdx] : '';
        if (!attrName && attrNameIdx >= 0 && attrNameIdx < resourceIds.length) {
          attrName = ANDROID_ATTR_RES_IDS[resourceIds[attrNameIdx]] || `attr_${attrNameIdx}`;
        }

        if (attrName) {
          attrs[attrName] = decodeAttrValue(valueType, valueData, rawValueIdx, strings);
        }
      }

      const node = {
        tag: tagName,
        parent: stack.length > 0 ? stack[stack.length - 1].tag : null,
        attrs,
      };
      elements.push(node);
      stack.push(node);
    } else if (chunkType === CHUNK_XML_END_ELEMENT) {
      stack.pop();
    }

    offset += chunkSize;
  }

  return extractManifestFields(elements);
}

export function extractManifestFields(elements) {
  const result = {
    packageName: null,
    versionCode: null,
    versionName: null,
    compileSdkVersion: null,
    minSdkVersion: null,
    targetSdkVersion: null,
    appLabel: null,
    debuggable: false,
    allowBackup: null,
    usesCleartextTraffic: null,
    permissions: [],
    features: [],
    activities: [],
  };

  const permSet = new Set();
  const featureSet = new Set();

  for (const el of elements) {
    const a = el.attrs || {};
    if (el.tag === 'manifest') {
      if (a.package) result.packageName = String(a.package);
      if (a.versionCode !== undefined && a.versionCode !== null) {
        result.versionCode = Number(a.versionCode);
      }
      if (a.versionName !== undefined && a.versionName !== null) {
        result.versionName = String(a.versionName);
      }
      if (a.compileSdkVersion !== undefined && a.compileSdkVersion !== null) {
        result.compileSdkVersion = Number(a.compileSdkVersion);
      }
    } else if (el.tag === 'uses-sdk') {
      if (a.minSdkVersion !== undefined && a.minSdkVersion !== null) {
        result.minSdkVersion = Number(a.minSdkVersion);
      }
      if (a.targetSdkVersion !== undefined && a.targetSdkVersion !== null) {
        result.targetSdkVersion = Number(a.targetSdkVersion);
      }
    } else if (el.tag === 'application') {
      if (a.label !== undefined && a.label !== null) {
        result.appLabel = String(a.label);
      }
      if (a.debuggable !== undefined) {
        result.debuggable = a.debuggable === true || a.debuggable === 'true' || a.debuggable === 1;
      }
      if (a.allowBackup !== undefined) {
        result.allowBackup = a.allowBackup === true || a.allowBackup === 'true' || a.allowBackup === 1;
      }
      if (a.usesCleartextTraffic !== undefined) {
        result.usesCleartextTraffic =
          a.usesCleartextTraffic === true ||
          a.usesCleartextTraffic === 'true' ||
          a.usesCleartextTraffic === 1;
      }
    } else if (el.tag === 'uses-permission' || el.tag === 'uses-permission-sdk-23') {
      if (a.name) permSet.add(String(a.name));
    } else if (el.tag === 'uses-feature') {
      if (a.name) {
        featureSet.add(
          JSON.stringify({
            name: String(a.name),
            required: a.required === undefined ? true : Boolean(a.required),
          })
        );
      }
    } else if (el.tag === 'activity' || el.tag === 'activity-alias') {
      if (a.name) result.activities.push(String(a.name));
    }
  }

  result.permissions = Array.from(permSet);
  result.features = Array.from(featureSet).map((s) => JSON.parse(s));
  return result;
}
