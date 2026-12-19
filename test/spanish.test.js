import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { isSpanish, phraseKey, stemSpanish, wordTokens } from '../src/embed.js'
import { Brain } from '../src/brain.js'
import { tempDir, testBrain, testConfig } from './helpers.js'

test('isSpanish: Spanish questions yes; English text, names with "de la" and single words no', () => {
  for (const text of ['¿Qué versión de Python usamos?', 'que version de python usamos en el proyecto', '¡Hola!', 'Dónde se guardan las copias de seguridad']) assert.ok(isSpanish(text), text)
  for (const text of ['Where does Luis de la Fuente live?', 'What is the capital of France?', 'Who is Al?', 'Al Pacino or Al Green?', 'El Paso and La Jolla', 'deploy', 'Café con leche is my order', '']) assert.ok(!isSpanish(text), text)
})

test('stemSpanish: the forms of a word meet; spelling and stem changes too', () => {
  const same = [
    ['usa', 'usamos', 'usar', 'uso'],
    ['guardamos', 'guardan', 'guardar'],
    ['ejecuto', 'ejecutan', 'ejecutar'],
    ['despliegue', 'desplegar', 'desplegamos'],
    ['pruebas', 'probar'],
    ['prefiere', 'preferir'],
    ['version', 'versiones'],
    ['video', 'videos'],
    ['script', 'scripts'],
  ]
  for (const forms of same) assert.equal(new Set(forms.map(stemSpanish)).size, 1, forms.join(' '))
  assert.notEqual(stemSpanish('python'), stemSpanish('node'))
})

test('Spanish text drops Spanish filler and folds accents; English text keeps its words', () => {
  assert.deepEqual([...wordTokens('¿Qué versión de Python usa el proyecto?')].sort(), ['w:proyect', 'w:python', 'w:us', 'w:version'])
  assert.equal(phraseKey('¿Dónde van los scripts del proyecto?'), 'van scripts proyecto')
  // "son" and "Al" are words in English.
  assert.ok(wordTokens('Where does my son study?').has('w:son'))
  assert.ok(wordTokens('Al Pacino or Al Green?').has('w:al'))
  // English still uses the English stemmer.
  assert.ok(wordTokens('How do we deploy? Deployment steps').has('w:deploy'))
})

test('Spanish recall without embeddings: paraphrases answer, look-alikes do not', async () => {
  const { brain } = testBrain(tempDir(), { llm: { enabled: false } })
  const facts = {
    gpu: ['¿Qué motor de clonado de voz y hardware usa el proyecto Estudio de voz?', 'XTTS-v2 en local, GPU NVIDIA con 12 GB.'],
    python: ['¿Qué versión de Python usa el proyecto?', 'Python 3.12.'],
    scripts: ['¿Dónde van los scripts del proyecto?', 'En la carpeta scripts/.'],
    deploy: ['¿Cuál es el proceso de despliegue a producción?', 'Merge a main, CI en verde y etiqueta vX.Y.Z.'],
    db: ['¿Qué base de datos usa la aplicación?', 'PostgreSQL 16 en Supabase.'],
    tests: ['¿Cómo se ejecutan los tests del proyecto?', 'Con pytest -q desde la raíz.'],
    zone: ['¿Qué zona horaria usa el equipo?', 'Europe/Madrid.'],
  }
  const ids = {}
  for (const [name, [question, answer]] of Object.entries(facts)) ids[name] = brain.remember({ question, answer }).neuron.id
  const answers = async (query) => {
    const result = await brain.recall(query, { learn: false })
    return result.source === 'memory' ? result.neuron.id : null
  }
  // Before 0.4.1 none of these answered: Spanish filler outweighed the words that matter.
  for (const [query, name] of [
    ['¿Qué motor de clonado de voz usamos en este proyecto y con qué GPU?', 'gpu'],
    ['¿Qué versión de Python usamos?', 'python'],
    ['¿Con qué versión de Python trabajamos en este proyecto?', 'python'],
    ['¿Cómo desplegamos a producción?', 'deploy'],
    ['¿Qué base de datos usamos?', 'db'],
    ['¿Cómo ejecuto los tests?', 'tests'],
    ['¿En qué zona horaria trabaja el equipo?', 'zone'],
  ]) assert.equal(await answers(query), ids[name], query)
  // Another subject with the same filler: before, "Node" got Python's version.
  for (const query of ['¿Qué versión de Node usa el proyecto?', '¿Qué base de datos usa el blog?', '¿Cómo se llama el perro del usuario?']) assert.equal(await answers(query), null, query)
  brain.close?.()
})

test('phrase keys from before 0.4.1 are recomputed once, so a corrected Spanish fact replaces the old one', async () => {
  const dir = tempDir()
  const { brain } = testBrain(dir, { llm: { enabled: false } })
  const first = brain.remember({ question: '¿Qué versión de Python usa el proyecto?', answer: 'Python 3.11.' }).neuron
  brain.close?.()
  // As 0.4.0 stored it: Spanish filler and accents kept.
  const db = new DatabaseSync(`${dir}/synapse.db`)
  db.prepare('UPDATE neurons SET phrase_key = ? WHERE id = ?').run('qué versión de python usa el proyecto', first.id)
  db.prepare("DELETE FROM meta WHERE key = 'phrase_key_version'").run()
  db.close()

  const again = new Brain({ config: testConfig(dir, { llm: { enabled: false } }) })
  const check = new DatabaseSync(`${dir}/synapse.db`)
  assert.equal(check.prepare('SELECT phrase_key FROM neurons WHERE id = ?').get(first.id).phrase_key, phraseKey('¿Qué versión de Python usa el proyecto?'))
  assert.equal(check.prepare("SELECT value FROM meta WHERE key = 'phrase_key_version'").get().value, '2')
  check.close()
  const corrected = again.remember({ question: '¿Qué versión de Python usa el proyecto?', answer: 'Python 3.12.' })
  const result = await again.recall('¿Qué versión de Python usa el proyecto?', { learn: false })
  assert.equal(result.source, 'memory')
  assert.match(result.answer, /3\.12/)
  assert.equal(corrected.neuron.id, first.id, 'the same question replaces the fact, it does not add a second one')
  again.close?.()
})
