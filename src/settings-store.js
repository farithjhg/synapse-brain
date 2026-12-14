/**
 * Settings that the Config & Security page may change, their limits, and a
 * safe write to config.json: the rest of the file is kept as it is, the old
 * file is copied to config.json.bak, and the new one replaces it atomically.
 */
import { copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { CURATION_DEFAULTS, POLICY_VALUES } from './context.js'

export { POLICY_VALUES }

/** section -> field -> rule. Only these can be changed from the dashboard. */
export const EDITABLE = {
  retrieval: {
    marginThreshold: { type: 'number', min: 0, max: 0.5 },
    semanticFloor: { type: 'number', min: 0, max: 1 },
    answerThreshold: { type: 'number', min: 0, max: 1 },
    highConfidence: { type: 'number', min: 0, max: 1 },
    topK: { type: 'integer', min: 1, max: 20 },
  },
  curation: Object.fromEntries(Object.keys(CURATION_DEFAULTS).map((kind) => [kind, { type: 'policy' }])),
}

function checkValue(rule, value) {
  if (rule.type === 'policy') {
    return POLICY_VALUES.includes(value) ? { value } : { error: `must be one of ${POLICY_VALUES.join(', ')}` }
  }
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) return { error: 'must be a number' }
  if (rule.type === 'integer' && !Number.isInteger(number)) return { error: 'must be a whole number' }
  if (number < rule.min || number > rule.max) return { error: `must be between ${rule.min} and ${rule.max}` }
  return { value: number }
}

/**
 * Validate a patch like { retrieval: { topK: 5 }, curation: { lookalikes: 'apply' } }.
 * `current` is the full effective config, used for checks across fields.
 * Returns { values, errors } where errors maps "section.field" -> message.
 */
export function validatePatch(patch, current = {}) {
  const values = {}
  const errors = {}
  if (!patch || typeof patch !== 'object') return { values, errors: { _: 'expected an object' } }
  for (const [section, fields] of Object.entries(patch)) {
    if (section === 'reset') continue
    const rules = EDITABLE[section]
    if (!rules || !fields || typeof fields !== 'object') {
      errors[section] = 'this section cannot be changed here'
      continue
    }
    for (const [field, raw] of Object.entries(fields)) {
      const rule = rules[field]
      if (!rule) {
        errors[`${section}.${field}`] = 'this setting cannot be changed here'
        continue
      }
      const checked = checkValue(rule, raw)
      if (checked.error) errors[`${section}.${field}`] = checked.error
      else (values[section] ??= {})[field] = checked.value
    }
  }
  const retrieval = { ...(current.retrieval ?? {}), ...(values.retrieval ?? {}) }
  if (
    !errors['retrieval.highConfidence'] &&
    !errors['retrieval.answerThreshold'] &&
    retrieval.highConfidence < retrieval.answerThreshold
  ) {
    errors['retrieval.highConfidence'] = 'must be at least the keyword answer threshold'
  }
  return { values, errors }
}

export function readConfigFile(path) {
  if (!path || !existsSync(path)) return {}
  const text = readFileSync(path, 'utf8')
  return text.trim() ? JSON.parse(text) : {}
}

export function configVersion(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Apply validated values to the config file. `reset` lists sections whose
 * editable fields go back to defaults (they are removed from the file).
 * Refuses to touch a file that is not valid JSON, so nothing is lost.
 */
export function writeConfigFile(path, values = {}, reset = []) {
  let file
  try {
    file = readConfigFile(path)
  } catch (error) {
    throw Object.assign(new Error(`config.json is not valid JSON, so it was not changed: ${error.message}`), { status: 409 })
  }
  for (const section of reset) {
    if (!EDITABLE[section] || !file[section]) continue
    for (const field of Object.keys(EDITABLE[section])) delete file[section][field]
    if (Object.keys(file[section]).length === 0) delete file[section]
  }
  for (const [section, fields] of Object.entries(values)) {
    file[section] = { ...(file[section] ?? {}), ...fields }
  }
  if (existsSync(path)) copyFileSync(path, `${path}.bak`)
  const temp = `${path}.${process.pid}.tmp`
  // config.json can hold an API key: owner only.
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
  return file
}
