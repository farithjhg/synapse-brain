#!/usr/bin/env node
// Keyword recall (no embeddings) in Spanish, next to the same set in English:
// 20 facts as an agent stores them, 33 paraphrases that should answer, and 16
// look-alikes (another subject, or nothing stored) that must not. "mixed"
// asks the Spanish questions of the English facts.
//
//   node scripts/spanish-recall-eval.mjs [--verbose]
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.js'
import { Brain } from '../src/brain.js'

const verbose = process.argv.includes('--verbose')

const SPANISH = {
  facts: [
  ['¿Qué motor de clonado de voz y hardware usa el proyecto Estudio de voz?', 'XTTS-v2 en local, GPU NVIDIA con 12 GB, voz en español.'],
  ['¿Qué versión de Python usa el proyecto?', 'Python 3.12.'],
  ['¿Dónde van los scripts del proyecto?', 'En la carpeta scripts/.'],
  ['¿Con qué herramienta se extrae el audio de los vídeos?', 'Con ffmpeg, a WAV de 16 kHz mono.'],
  ['¿Cómo prefiere el usuario que se escriban los mensajes de commit?', 'En inglés, en imperativo y sin punto final.'],
  ['¿Quién revisa los pull requests del equipo?', 'Marta revisa los pull requests; Diego cuando ella no está.'],
  ['¿Cuál es el proceso de despliegue a producción?', 'Merge a main, CI en verde y luego etiqueta vX.Y.Z; el workflow publica.'],
  ['¿Qué base de datos usa la aplicación?', 'PostgreSQL 16 en Supabase.'],
  ['¿En qué idioma quiere el usuario las respuestas?', 'En español, salvo el código y los commits.'],
  ['¿Dónde se guardan las copias de seguridad?', 'En un bucket de S3 llamado backups-estudio, cada noche.'],
  ['¿Qué librería se usa para transcribir el audio?', 'faster-whisper con el modelo large-v3.'],
  ['¿Cuánto debe durar como máximo un vídeo generado?', 'Tres minutos.'],
  ['¿Qué formato de salida tienen los vídeos?', 'MP4 H.264, 1080p a 30 fps.'],
  ['¿Cómo se ejecutan los tests del proyecto?', 'Con pytest -q desde la raíz.'],
  ['¿Qué editor usa el usuario?', 'VS Code con el tema oscuro.'],
  ['¿Por qué se descartó ElevenLabs?', 'Por el coste por minuto y porque los audios salen del equipo.'],
  ['¿Quién es el cliente principal del proyecto?', 'Academia Lumen, cursos online.'],
  ['¿Qué zona horaria usa el equipo?', 'Europe/Madrid.'],
  ['¿Dónde está la documentación del proyecto?', 'En docs/ dentro del repositorio.'],
  ['¿Cómo se llama la rama principal?', 'main.'],
  ],
  // [question, index of the fact that answers it]
  answer: [
  ['¿Qué motor de clonado de voz usamos en este proyecto y con qué GPU?', 0],
  ['¿Con qué motor clonamos la voz?', 0],
  ['¿Qué GPU tiene el usuario y qué motor de clonado de voz usa el proyecto?', 0],
  ['¿Qué versión de Python usamos?', 1],
  ['¿Con qué versión de Python trabajamos en este proyecto?', 1],
  ['¿En qué carpeta pongo los scripts?', 2],
  ['¿Dónde guardamos los scripts?', 2],
  ['¿Cómo extraemos el audio de un vídeo?', 3],
  ['¿Qué herramienta usamos para sacar el audio de los vídeos?', 3],
  ['¿Cómo escribo los mensajes de commit?', 4],
  ['¿Qué estilo prefiere el usuario para los commits?', 4],
  ['¿Quién revisa los PR?', 5],
  ['¿Quién se encarga de revisar los pull requests?', 5],
  ['¿Cómo desplegamos a producción?', 6],
  ['¿Cuál es el proceso para desplegar?', 6],
  ['¿Qué base de datos usamos?', 7],
  ['¿Qué base de datos tiene la aplicación?', 7],
  ['¿En qué idioma respondo al usuario?', 8],
  ['¿Dónde están las copias de seguridad?', 9],
  ['¿Dónde guardamos los backups?', 9],
  ['¿Con qué librería transcribimos el audio?', 10],
  ['¿Qué usamos para transcribir?', 10],
  ['¿Cuál es la duración máxima de un vídeo?', 11],
  ['¿Cuánto puede durar un vídeo generado?', 11],
  ['¿En qué formato exportamos los vídeos?', 12],
  ['¿Cómo ejecuto los tests?', 13],
  ['¿Cómo se corren las pruebas del proyecto?', 13],
  ['¿Qué editor de código usa el usuario?', 14],
  ['¿Por qué no usamos ElevenLabs?', 15],
  ['¿Quién es nuestro cliente principal?', 16],
  ['¿En qué zona horaria trabaja el equipo?', 17],
  ['¿Dónde está la documentación?', 18],
  ['¿Cuál es la rama principal del repositorio?', 19],
  ],
  refuse: [
  '¿Qué versión de Node usa el proyecto?',
  '¿Dónde van los tests del proyecto?',
  '¿Quién revisa los diseños del equipo?',
  '¿Qué base de datos usa el blog?',
  '¿Por qué se descartó Azure?',
  '¿Qué editor usa Marta?',
  '¿Cuál es el proceso de despliegue a staging?',
  '¿Qué formato tienen los subtítulos?',
  '¿Dónde se guardan los logs?',
  '¿Cuánto cuesta el hosting?',
  '¿Qué librería se usa para traducir los textos?',
  '¿Quién es el diseñador del proyecto?',
  '¿Cómo se llama el perro del usuario?',
  '¿Qué zona horaria usa el cliente?',
  '¿Cuál es la contraseña del servidor?',
  '¿Qué motor de búsqueda usa la web?',
  ],
}

const ENGLISH = {
  facts: [
  ['What voice cloning engine and hardware does the Voice Studio project use?', 'XTTS-v2 locally, NVIDIA GPU with 12 GB, Spanish voice.'],
  ['What Python version does the project use?', 'Python 3.12.'],
  ['Where do the project scripts go?', 'In the scripts/ folder.'],
  ['What tool is used to extract the audio from the videos?', 'ffmpeg, to 16 kHz mono WAV.'],
  ['How does the user prefer commit messages to be written?', 'In English, imperative, no final period.'],
  ['Who reviews the team pull requests?', 'Marta reviews pull requests; Diego when she is away.'],
  ['What is the deployment process to production?', 'Merge to main, green CI, then tag vX.Y.Z; the workflow publishes.'],
  ['What database does the application use?', 'PostgreSQL 16 on Supabase.'],
  ['What language does the user want the answers in?', 'Spanish, except code and commits.'],
  ['Where are the backups stored?', 'In an S3 bucket called backups-estudio, every night.'],
  ['What library is used to transcribe the audio?', 'faster-whisper with the large-v3 model.'],
  ['How long can a generated video be at most?', 'Three minutes.'],
  ['What output format do the videos have?', 'MP4 H.264, 1080p at 30 fps.'],
  ['How are the project tests run?', 'With pytest -q from the root.'],
  ['What editor does the user use?', 'VS Code with the dark theme.'],
  ['Why was ElevenLabs dropped?', 'The cost per minute, and the audio leaves the team.'],
  ['Who is the main client of the project?', 'Academia Lumen, online courses.'],
  ['What time zone does the team use?', 'Europe/Madrid.'],
  ['Where is the project documentation?', 'In docs/ in the repository.'],
  ['What is the main branch called?', 'main.'],
  ],
  answer: [
  ['What voice cloning engine do we use in this project and with what GPU?', 0],
  ['What engine do we clone the voice with?', 0],
  ['What GPU does the user have and what voice cloning engine does the project use?', 0],
  ['What Python version do we use?', 1],
  ['Which Python version do we work with in this project?', 1],
  ['Which folder do I put the scripts in?', 2],
  ['Where do we keep the scripts?', 2],
  ['How do we extract the audio from a video?', 3],
  ['What tool do we use to get the audio out of the videos?', 3],
  ['How do I write commit messages?', 4],
  ['What style does the user prefer for commits?', 4],
  ['Who reviews the PRs?', 5],
  ['Who is in charge of reviewing pull requests?', 5],
  ['How do we deploy to production?', 6],
  ['What is the process to deploy?', 6],
  ['What database do we use?', 7],
  ['What database does the app have?', 7],
  ['What language do I answer the user in?', 8],
  ['Where are the backups?', 9],
  ['Where do we keep the backups?', 9],
  ['What library do we transcribe the audio with?', 10],
  ['What do we use to transcribe?', 10],
  ['What is the maximum length of a video?', 11],
  ['How long can a generated video last?', 11],
  ['What format do we export the videos in?', 12],
  ['How do I run the tests?', 13],
  ['How are the project tests executed?', 13],
  ['What code editor does the user use?', 14],
  ['Why do we not use ElevenLabs?', 15],
  ['Who is our main client?', 16],
  ['What time zone does the team work in?', 17],
  ['Where is the documentation?', 18],
  ['What is the main branch of the repository?', 19],
  ],
  refuse: [
  'What Node version does the project use?',
  'Where do the project tests go?',
  'Who reviews the team designs?',
  'What database does the blog use?',
  'Why was Azure dropped?',
  'What editor does Marta use?',
  'What is the deployment process to staging?',
  'What format do the subtitles have?',
  'Where are the logs stored?',
  'How much does the hosting cost?',
  'What library is used to translate the texts?',
  'Who is the designer of the project?',
  "What is the user's dog called?",
  'What time zone does the client use?',
  'What is the server password?',
  'What search engine does the website use?',
  ],
}

async function run(label, facts, set) {
  const dir = mkdtempSync(join(tmpdir(), 'synapse-es-eval-'))
  process.env.BRAIN_DATA_DIR = dir
  const config = loadConfig({ llm: { enabled: false }, embedding: { provider: 'none' } })
  config.http = { ...config.http, port: 0 }
  const brain = new Brain({ config, project: 'https://github.com/ana/estudio-voz.git' })
  const ids = facts.map(([question, answer]) => brain.remember({ question, answer }).neuron.id)
  let right = 0, wrong = 0, none = 0, refusedNot = 0
  for (const [question, index] of set.answer) {
    const result = await brain.recall(question, { learn: false })
    if (result.source === 'memory' && result.neuron?.id === ids[index]) right++
    else {
      if (result.source === 'memory') wrong++
      else none++
      if (verbose) console.log(`  ${label} ${result.source === 'memory' ? 'wrong' : 'none '} ${question} (${(result.matches?.[0]?.score ?? 0).toFixed(2)})`)
    }
  }
  for (const question of set.refuse) {
    const result = await brain.recall(question, { learn: false })
    if (result.source === 'memory') {
      refusedNot++
      if (verbose) console.log(`  ${label} answered ${question} with: ${result.neuron?.question}`)
    }
  }
  brain.close?.()
  rmSync(dir, { recursive: true, force: true })
  return { set: label, answered: `${right}/${set.answer.length}`, 'wrong fact': wrong, 'look-alikes answered': `${refusedNot}/${set.refuse.length}` }
}

console.table([
  await run('spanish', SPANISH.facts, SPANISH),
  await run('english', ENGLISH.facts, ENGLISH),
  await run('mixed', ENGLISH.facts, SPANISH),
])
