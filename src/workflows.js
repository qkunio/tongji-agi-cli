import { schemaOf } from './params.js';

// Compatibility aliases only. The generic generate command has no type allowlist.
export const GENERATION_ALIASES = new Map([
  ['video text', { type: 't2v', maxCount: 3 }],
  ['video image', { type: 'i2v', maxCount: 3 }],
  ['image text', { type: 't2i', maxCount: 10 }],
  ['image image', { type: 'i2i', maxCount: 10 }],
  ['music generate', { type: 't2a', maxCount: 1 }],
]);

export function filterWorkflows(templates, { type, keyword } = {}) {
  if (!Array.isArray(templates)) throw new Error('工作流列表响应格式无法识别');
  const search = keyword?.trim().toLocaleLowerCase();
  return templates.filter(
    template =>
      (!type || template.type === type) &&
      (!search ||
        [template.code, template.name, template.description, template.driver_model, template.type].some(value =>
          String(value ?? '').toLocaleLowerCase().includes(search),
        )),
  );
}

export function describeCapabilities(templates) {
  const groups = new Map();
  for (const template of filterWorkflows(templates)) {
    const type = template.type || 'unspecified';
    if (!groups.has(type)) groups.set(type, []);
    const schema = schemaOf(template);
    groups.get(type).push({
      code: template.code,
      name: template.name,
      input_types: [...new Set(schema.map(field => field.type))],
      required_params: schema.filter(field => field.required).map(field => field.key),
    });
  }
  return {
    workflow_count: templates.length,
    types: [...groups].map(([type, workflows]) => ({ type, count: workflows.length, workflows })),
    generate: 'tongji-agi generate --workflow CODE [--prompt TEXT] [--image FILE] [--param key=value]',
    parameters: 'tongji-agi workflows show CODE',
    local_file_upload_types: ['image'],
  };
}
