/**
 * A small JSON Schema (draft 2020-12) checker for the keywords the published
 * schemas use, so tests can validate fixtures against them without adding a
 * validator dependency. Unknown keywords fail loudly instead of being ignored.
 * `format` is an annotation in 2020-12 and is not checked.
 */
type Schema = Record<string, unknown> | boolean;

const KNOWN = new Set([
  '$schema', '$defs', '$ref', 'type', 'properties', 'required', 'additionalProperties', 'propertyNames', 'items',
  'anyOf', 'enum', 'const', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems',
  'format', 'default',
]);

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function resolve(root: Record<string, unknown>, ref: string): Schema {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`);
  let node: unknown = root;
  for (const part of ref.slice(2).split('/')) node = (node as Record<string, unknown>)[part];
  if (node === undefined) throw new Error(`unresolved $ref ${ref}`);
  return node as Schema;
}

export function validateJsonSchema(root: Record<string, unknown>, value: unknown): string[] {
  const errors: string[] = [];
  const check = (schema: Schema, item: unknown, path: string): void => {
    if (schema === true) return;
    if (schema === false) return void errors.push(`${path}: not allowed`);
    for (const key of Object.keys(schema)) if (!KNOWN.has(key)) throw new Error(`unsupported keyword ${key}`);
    if (typeof schema.$ref === 'string') check(resolve(root, schema.$ref), item, path);
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
      const actual = typeOf(item);
      if (!types.includes(actual) && !(actual === 'integer' && types.includes('number'))) {
        return void errors.push(`${path}: expected ${types.join('|')}, got ${actual}`);
      }
    }
    if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(item)) errors.push(`${path}: const`);
    if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(item))) {
      errors.push(`${path}: enum`);
    }
    if (Array.isArray(schema.anyOf)) {
      const passing = (schema.anyOf as Schema[]).some((option) => validateWith(option, item));
      if (!passing) errors.push(`${path}: anyOf`);
    }
    if (typeof item === 'string') {
      if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(item)) errors.push(`${path}: pattern`);
      if (typeof schema.minLength === 'number' && [...item].length < schema.minLength) errors.push(`${path}: minLength`);
      if (typeof schema.maxLength === 'number' && [...item].length > schema.maxLength) errors.push(`${path}: maxLength`);
    }
    if (typeof item === 'number') {
      if (typeof schema.minimum === 'number' && item < schema.minimum) errors.push(`${path}: minimum`);
      if (typeof schema.maximum === 'number' && item > schema.maximum) errors.push(`${path}: maximum`);
    }
    if (Array.isArray(item)) {
      if (typeof schema.minItems === 'number' && item.length < schema.minItems) errors.push(`${path}: minItems`);
      if (typeof schema.maxItems === 'number' && item.length > schema.maxItems) errors.push(`${path}: maxItems`);
      if (schema.items !== undefined) item.forEach((member, index) => check(schema.items as Schema, member, `${path}/${index}`));
    }
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      const properties = (schema.properties ?? {}) as Record<string, Schema>;
      for (const key of (schema.required ?? []) as string[]) if (!(key in record)) errors.push(`${path}: missing ${key}`);
      for (const [key, member] of Object.entries(record)) {
        if (schema.propertyNames !== undefined) check(schema.propertyNames as Schema, key, `${path}/${key}(name)`);
        if (key in properties) check(properties[key]!, member, `${path}/${key}`);
        else if (schema.additionalProperties !== undefined) check(schema.additionalProperties as Schema, member, `${path}/${key}`);
      }
    }
  };
  const validateWith = (schema: Schema, item: unknown): boolean => {
    const before = errors.length;
    check(schema, item, '');
    const ok = errors.length === before;
    errors.length = before;
    return ok;
  };
  check(root, value, '#');
  return errors;
}
