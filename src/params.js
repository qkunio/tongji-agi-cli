import { readFile } from 'node:fs/promises';

export function schemaOf(template) {
  const schema = typeof template.param_schema === 'string' ? JSON.parse(template.param_schema) : template.param_schema;
  if (!Array.isArray(schema)) throw new Error('工作流 param_schema 格式无法识别');
  if (template.type !== 't2a') return schema;
  // Match the website's music form: lyrics get their own label, and unmapped
  // tags/caption presets become editable style text. Other selects stay strict.
  return schema.map(field => {
    if (field.locked) return field;
    const input = typeof field.input === 'string' ? field.input : field.key;
    if ((input === 'lyrics' || field.key === 'lyrics') && field.type === 'text') return { ...field, label: '歌词' };
    if (
      ![input, field.key].some(key => ['tags', 'caption'].includes(key)) ||
      field.type !== 'select' ||
      field.map ||
      Array.isArray(field.input)
    ) {
      return field;
    }
    const { options, ...rest } = field;
    return { ...rest, type: 'text', max_len: field.max_len ?? 2000, default: field.default ?? options?.[0] ?? '' };
  });
}

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('参数文件必须是 JSON 对象');
  return value;
}

export function assignment(value) {
  const i = value.indexOf('=');
  if (i < 1) throw new Error('参数应为 key=value');
  const key = value.slice(0, i);
  if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('不允许此参数名');
  return [key, value.slice(i + 1)];
}

export function validateParams(schema, params, files = {}) {
  for (const field of schema) {
    const value = params[field.key];
    const absent = value === undefined || value === null || value === '';
    if (field.type === 'image' && files[field.key]) continue;
    if (absent) {
      if (field.required && !field.randomize) throw new Error(`缺少必填参数：${field.key}`);
      continue;
    }
    if (field.type === 'int' || field.type === 'float') {
      if (!['string', 'number'].includes(typeof value) || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(value))) {
        throw new Error(`${field.key} 必须是数值`);
      }
      if (field.type === 'int') {
        if (!/^[+-]?\d+$/.test(String(value)) || (typeof value === 'number' && !Number.isSafeInteger(value))) {
          throw new Error(`${field.key} 必须是整数，大整数请用字符串`);
        }
        if (field.min !== undefined && BigInt(value) < BigInt(field.min)) throw new Error(`${field.key} 低于最小值 ${field.min}`);
        if (field.max !== undefined && BigInt(value) > BigInt(field.max)) throw new Error(`${field.key} 超过最大值 ${field.max}`);
      } else if (
        !Number.isFinite(Number(value)) ||
        (field.min !== undefined && Number(value) < field.min) ||
        (field.max !== undefined && Number(value) > field.max)
      ) {
        throw new Error(`${field.key} 不在允许范围内`);
      }
    }
    if (field.type === 'boolean' || field.type === 'bool') {
      if (typeof value !== 'boolean') throw new Error(`${field.key} 必须是布尔值（true 或 false）`);
    }
    if (field.type === 'text') {
      if (typeof value !== 'string') throw new Error(`${field.key} 必须是文本`);
      if (field.max_len && value.length > field.max_len) throw new Error(`${field.key} 超过 ${field.max_len} 字符`);
    }
    if (field.type === 'select') {
      const options = Object.keys(field.map || {}).length ? Object.keys(field.map) : (field.options || []);
      if (!options.map(String).includes(String(value))) throw new Error(`${field.key} 的允许值：${options.join(', ')}`);
    }
    if (
      field.type === 'image' &&
      (typeof value !== 'string' || !/^(?:[^/]+\/)?aigc\/(?:inputs|default-inputs)\//.test(value) || value.includes('..'))
    ) {
      throw new Error(`${field.key} 需使用上传后的站内图片路径，或通过 --image/--input 上传本地图片`);
    }
  }
}

export async function buildParams(template, options) {
  const schema = schemaOf(template);
  const params = Object.create(null);
  const files = Object.create(null);
  const overrides = Object.create(null);
  for (const field of schema) if (field.default !== undefined) params[field.key] = field.default;
  if (options.preset) {
    const preset = (template.safe_combinations || []).find(p => String(p.id) === options.preset);
    if (!preset) throw new Error('没有这个参数组合，请查看 workflows show');
    Object.assign(overrides, preset.params);
  }
  if (options.params) Object.assign(overrides, object(JSON.parse(await readFile(options.params, 'utf8'))));
  for (const item of options.param || []) {
    const [key, value] = assignment(item);
    let parsed = value;
    try {
      parsed = JSON.parse(value);
    } catch {
      /* ordinary string */
    }
    overrides[key] = parsed;
  }
  if (options.prompt !== undefined) {
    const field = schema.find(p => p.semantic === 'prompt' && p.type === 'text') || schema.find(p => p.key === 'prompt');
    if (!field) throw new Error('工作流未定义主提示词，请用 --param 指定');
    overrides[field.key] = options.prompt;
  }
  for (const [key, value] of Object.entries(overrides)) {
    const field = schema.find(p => p.key === key);
    if (!field) throw new Error(`未知工作流参数：${key}`);
    if (field.locked && String(value) !== String(field.default)) throw new Error(`参数 ${key} 已被工作流锁定`);
    params[key] = value;
  }
  if (options.image) {
    const field = schema.find(p => p.type === 'image' && p.image_role === 'main') || schema.find(p => p.type === 'image');
    if (!field) throw new Error('这个工作流没有图片输入');
    files[field.key] = options.image;
  }
  for (const item of options.input || []) {
    const [key, path] = assignment(item);
    files[key] = path;
  }
  for (const key of Object.keys(files)) {
    const field = schema.find(p => p.key === key);
    if (!field || field.type !== 'image' || field.locked) throw new Error(`参数 ${key} 不允许上传图片`);
  }
  validateParams(schema, params, files);
  if (template.safety_required) {
    const checked = schema.filter(
      p => !p.locked && p.type !== 'image' && !p.randomize && p.semantic !== 'prompt' && !['prompt', 'negative_prompt'].includes(p.key),
    );
    if (
      !(template.safe_combinations || []).some(combo =>
        checked.every(p => String(params[p.key] ?? '') === String(combo.params[p.key] ?? '')),
      )
    ) {
      throw new Error('参数不匹配已验证组合，请查看 workflows show 并使用 --preset');
    }
  }
  return { params, files, schema };
}
