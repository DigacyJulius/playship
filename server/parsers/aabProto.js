/**
 * Pure Node.js Protobuf parser for Android App Bundle (.aab) base/manifest/AndroidManifest.xml.
 * Decodes aapt.pb.XmlNode / XmlElement / XmlAttribute wire format directly without external binaries.
 */

import { extractManifestFields } from './axml.js';

function readVarint(buf, offset) {
  let value = 0n;
  let shift = 0n;
  let pos = offset;

  while (pos < buf.length) {
    const byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, offset: pos };
    }
    shift += 7n;
    if (shift > 64n) break;
  }
  return { value, offset: pos };
}

function skipField(buf, offset, wireType) {
  switch (wireType) {
    case 0: // varint
      return readVarint(buf, offset).offset;
    case 1: // 64-bit
      return offset + 8;
    case 2: {
      // length-delimited
      const len = readVarint(buf, offset);
      return len.offset + Number(len.value);
    }
    case 5: // 32-bit
      return offset + 4;
    default:
      return buf.length;
  }
}

function readFields(buf, start = 0, end = buf.length) {
  const fields = [];
  let pos = start;
  while (pos < end) {
    const tag = readVarint(buf, pos);
    pos = tag.offset;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);

    if (wireType === 0) {
      const v = readVarint(buf, pos);
      pos = v.offset;
      fields.push({ fieldNumber, wireType, value: v.value });
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      const byteLen = Number(len.value);
      const sliceStart = len.offset;
      const sliceEnd = Math.min(sliceStart + byteLen, end);
      pos = sliceEnd;
      fields.push({
        fieldNumber,
        wireType,
        bytes: buf.subarray(sliceStart, sliceEnd),
      });
    } else if (wireType === 5) {
      const val = pos + 4 <= end ? buf.readUInt32LE(pos) : 0;
      pos += 4;
      fields.push({ fieldNumber, wireType, value: val });
    } else if (wireType === 1) {
      pos += 8;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return fields;
}

/**
 * Decode aapt.pb.Item -> Primitive (field 7) / String (field 3) / Reference (field 1)
 */
function parseCompiledItem(bytes) {
  const fields = readFields(bytes);
  for (const f of fields) {
    if (f.fieldNumber === 3 && f.bytes) {
      // String message: field 1 is string value
      const sf = readFields(f.bytes);
      const val = sf.find((x) => x.fieldNumber === 1 && x.bytes);
      if (val) return val.bytes.toString('utf8');
    } else if (f.fieldNumber === 7 && f.bytes) {
      // Primitive oneof:
      // 3: int_decimal_value (int32)
      // 4: int_hexadecimal_value (uint32)
      // 5: boolean_value (bool)
      // 13: float_value (float)
      const pf = readFields(f.bytes);
      for (const p of pf) {
        if (p.fieldNumber === 3) return Number(BigInt.asIntN(32, p.value));
        if (p.fieldNumber === 4) return '0x' + Number(p.value).toString(16);
        if (p.fieldNumber === 5) return p.value !== 0n;
      }
    } else if (f.fieldNumber === 1 && f.bytes) {
      // Reference: field 2 = id (uint32), field 3 = name (string)
      const rf = readFields(f.bytes);
      const nameF = rf.find((x) => x.fieldNumber === 3 && x.bytes);
      if (nameF) return `@${nameF.bytes.toString('utf8')}`;
      const idF = rf.find((x) => x.fieldNumber === 2);
      if (idF) return `@0x${Number(idF.value).toString(16).padStart(8, '0')}`;
    }
  }
  return null;
}

/**
 * Decode aapt.pb.XmlAttribute:
 * 1: namespace_uri (string)
 * 2: name (string)
 * 3: value (string)
 * 5: resource_id (uint32)
 * 6: compiled_item (Item)
 */
function parseXmlAttribute(bytes) {
  const fields = readFields(bytes);
  let name = '';
  let rawValue = null;
  let compiled = null;

  for (const f of fields) {
    if (f.fieldNumber === 2 && f.bytes) {
      name = f.bytes.toString('utf8');
    } else if (f.fieldNumber === 3 && f.bytes) {
      rawValue = f.bytes.toString('utf8');
    } else if (f.fieldNumber === 6 && f.bytes) {
      compiled = parseCompiledItem(f.bytes);
    }
  }

  let finalVal = compiled !== null ? compiled : rawValue;
  if (typeof finalVal === 'string') {
    if (finalVal === 'true') finalVal = true;
    else if (finalVal === 'false') finalVal = false;
    else if (/^\d+$/.test(finalVal) && ['versionCode', 'minSdkVersion', 'targetSdkVersion', 'compileSdkVersion'].includes(name)) {
      finalVal = Number(finalVal);
    }
  }

  return { name, value: finalVal };
}

/**
 * Decode aapt.pb.XmlElement:
 * 1: namespace_declaration
 * 2: namespace_uri
 * 3: name (string)
 * 4: attribute (repeated XmlAttribute)
 * 5: child (repeated XmlNode)
 */
function parseXmlElement(bytes, parentTag, elements) {
  const fields = readFields(bytes);
  let tag = '';
  const attrs = {};
  const childNodeBuffers = [];

  for (const f of fields) {
    if (f.fieldNumber === 3 && f.bytes) {
      tag = f.bytes.toString('utf8');
    } else if (f.fieldNumber === 4 && f.bytes) {
      const attr = parseXmlAttribute(f.bytes);
      if (attr.name) {
        attrs[attr.name] = attr.value;
      }
    } else if (f.fieldNumber === 5 && f.bytes) {
      childNodeBuffers.push(f.bytes);
    }
  }

  elements.push({ tag, parent: parentTag, attrs });

  for (const childBytes of childNodeBuffers) {
    parseXmlNode(childBytes, tag, elements);
  }
}

/**
 * Decode aapt.pb.XmlNode:
 * 1: element (XmlElement)
 * 2: text (string)
 */
function parseXmlNode(bytes, parentTag, elements) {
  const fields = readFields(bytes);
  for (const f of fields) {
    if (f.fieldNumber === 1 && f.bytes) {
      parseXmlElement(f.bytes, parentTag, elements);
    }
  }
}

export function parseAabProtoManifest(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new Error('Invalid AAB protobuf manifest buffer');
  }
  const elements = [];
  parseXmlNode(buffer, null, elements);
  return extractManifestFields(elements);
}
