'use strict';

/**
 * A JSON Schema checker for exactly the keywords data/schema.json uses, so
 * the schema is enforced without adding a dependency. An unsupported keyword
 * throws rather than passing silently: if the schema grows a new keyword,
 * this file has to learn it.
 */

const fs = require('fs');
const path = require('path');

const SCHEMA_PATH = path.join(__dirname, '..', 'data', 'schema.json');

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', 'format', '$defs']);
const SUPPORTED = new Set([
  'type', 'required', 'properties', 'additionalProperties', 'items', 'enum',
  'const', 'pattern', 'minimum', 'minItems', 'minProperties', '$ref', 'allOf',
  'if', 'then',
]);

function loadSchema() {
  return JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, type) {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
}

/**
 * Returns a list of "path: message" strings; empty means valid.
 * `node` is the (sub)schema to apply; `root` resolves "#/$defs/..." refs.
 */
function check(value, node, root, where = '$', errors = []) {
  for (const key of Object.keys(node)) {
    if (!SUPPORTED.has(key) && !ANNOTATIONS.has(key)) {
      throw new Error(`schema.js does not support the "${key}" keyword (at ${where})`);
    }
  }

  if (node.$ref) {
    const name = node.$ref.replace(/^#\/\$defs\//, '');
    if (!root.$defs || !root.$defs[name]) throw new Error(`unresolvable $ref ${node.$ref}`);
    check(value, root.$defs[name], root, where, errors);
  }

  if (node.type && !matchesType(value, node.type)) {
    errors.push(`${where}: expected ${node.type}, got ${typeOf(value)}`);
    return errors;
  }
  if ('const' in node && value !== node.const) {
    errors.push(`${where}: must be ${JSON.stringify(node.const)}`);
  }
  if (node.enum && !node.enum.includes(value)) {
    errors.push(`${where}: must be one of ${node.enum.join(', ')}`);
  }
  if (node.pattern && typeof value === 'string' && !new RegExp(node.pattern, 'u').test(value)) {
    errors.push(`${where}: "${value}" does not match ${node.pattern}`);
  }
  if (node.minimum !== undefined && typeof value === 'number' && value < node.minimum) {
    errors.push(`${where}: ${value} is below the minimum ${node.minimum}`);
  }

  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) {
      errors.push(`${where}: needs at least ${node.minItems} item(s)`);
    }
    if (node.items) value.forEach((item, i) => check(item, node.items, root, `${where}[${i}]`, errors));
  }

  if (typeOf(value) === 'object') {
    const keys = Object.keys(value);
    if (node.minProperties !== undefined && keys.length < node.minProperties) {
      errors.push(`${where}: needs at least ${node.minProperties} propert${node.minProperties === 1 ? 'y' : 'ies'}`);
    }
    for (const field of node.required || []) {
      if (!(field in value)) errors.push(`${where}: missing required field "${field}"`);
    }
    const props = node.properties || {};
    for (const key of keys) {
      if (props[key]) check(value[key], props[key], root, `${where}.${key}`, errors);
      else if (node.additionalProperties === false) errors.push(`${where}: unknown field "${key}"`);
    }
  }

  for (const sub of node.allOf || []) check(value, sub, root, where, errors);
  if (node.if && check(value, node.if, root, where, []).length === 0 && node.then) {
    check(value, node.then, root, where, errors);
  }

  return errors;
}

/** Validates a whole data file, or one definition such as "asset" or "platform". */
function checkSchema(value, { def, schema = loadSchema() } = {}) {
  const node = def ? { $ref: `#/$defs/${def}` } : schema;
  return check(value, node, schema);
}

module.exports = { checkSchema, loadSchema };
