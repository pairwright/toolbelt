// Minimal JSON-schema check for tool inputs. With eager input streaming the
// API no longer validates tool input for us, so every call is checked here
// before it can touch the database or send a text.

type Schema = Record<string, unknown>;

export function validateInput(schema: Schema, value: unknown, path = "input"): string[] {
  const problems: string[] = [];
  const type = schema.type as string | undefined;
  if (value === undefined || value === null) {
    return [`${path} is missing`];
  }
  switch (type) {
    case "object": {
      if (typeof value !== "object" || Array.isArray(value)) return [`${path} must be an object`];
      const obj = value as Record<string, unknown>;
      const props = (schema.properties ?? {}) as Record<string, Schema>;
      for (const key of (schema.required as string[] | undefined) ?? []) {
        if (obj[key] === undefined || obj[key] === null || obj[key] === "") problems.push(`${path}.${key} is required`);
      }
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined || v === null) continue;
        const sub = props[k];
        if (!sub) {
          if (schema.additionalProperties === false) problems.push(`${path}.${k} is not allowed`);
          continue;
        }
        problems.push(...validateInput(sub, v, `${path}.${k}`));
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) return [`${path} must be an array`];
      const items = schema.items as Schema | undefined;
      if (items) value.forEach((v, i) => problems.push(...validateInput(items, v, `${path}[${i}]`)));
      break;
    }
    case "string":
      if (typeof value !== "string") problems.push(`${path} must be a string`);
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) problems.push(`${path} must be a number`);
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) problems.push(`${path} must be an integer`);
      break;
    case "boolean":
      if (typeof value !== "boolean") problems.push(`${path} must be true or false`);
      break;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    problems.push(`${path} must be one of ${schema.enum.join(", ")}`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) problems.push(`${path} must be >= ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) problems.push(`${path} must be <= ${schema.maximum}`);
  }
  return problems;
}
