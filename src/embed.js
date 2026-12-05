/**
 * Local, dependency-free text representation.
 *
 * A neuron stores a hashed bag-of-features vector (words, word bigrams and
 * character trigrams) plus its token set. Recall combines cosine similarity
 * with an IDF-weighted lexical overlap, so an exact question, a close
 * paraphrase and a typo still land on the same neuron without any network
 * dependency. The interface is deliberately small so a real embedding API can
 * replace `embedTokens` later without touching the graph.
 */

const STOPWORDS = new Set(
  `a about above after again against all also am an and any are aren't as at be because been before being below between both but by can cannot could couldn't did didn't do does doesn't doing don't down during each few for from further had hadn't has hasn't have haven't having he her here hers herself him himself his how i if in into is isn't it its itself just me more most my myself no nor not now of off on once only or other ought our ours ourselves out over own same she should shouldn't so some such than that the their theirs them themselves then there these they this those through to too under until up very was wasn't we were weren't what when where which while who whom why will with won't would wouldn't you your yours yourself yourselves`
    .split(/\s+/)
    .filter(Boolean),
)

export const EMBEDDING_DIM = 768
const WORD_RE = /[\p{L}\p{N}]+/gu
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function rawWords(text) {
  const words = []
  for (const match of normalizeText(text).matchAll(WORD_RE)) {
    const word = match[0].replace(/'/g, '')
    if (!word || STOPWORDS.has(word)) continue
    words.push(word)
  }
  return words
}

/**
 * A light, conservative English stemmer so word forms meet: deploy, deploys,
 * deployed, deploying and deployment all become "deploy"; configure and
 * configuration become "configur". Words of 4 letters or fewer, and anything
 * that is not plain a-z, are left alone.
 */
export function stem(word) {
  if (word.length <= 4 || !/^[a-z]+$/.test(word)) return word
  let w = word
  if (w.endsWith('ies') && w.length > 5) w = `${w.slice(0, -3)}y`
  else if (w.endsWith('sses')) w = w.slice(0, -2)
  else if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1)
  for (const suffix of ['ing', 'ed']) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 4) {
      w = w.slice(0, -suffix.length)
      if (/([^aeiouslz])\1$/.test(w)) w = w.slice(0, -1) // running -> run(n)
      break
    }
  }
  for (const suffix of ['ation', 'ment']) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 4) {
      w = w.slice(0, -suffix.length)
      break
    }
  }
  if (w.endsWith('e') && w.length > 4) w = w.slice(0, -1)
  return w
}

/** Feature set for lexical scoring and hashing. */
export function tokenize(text) {
  const words = rawWords(text)
  const tokens = new Set()
  for (const word of words) {
    tokens.add(`w:${stem(word)}`)
    if (word.length >= 4 && !CJK_RE.test(word)) {
      for (let i = 0; i <= word.length - 3; i += 1) tokens.add(`c:${word.slice(i, i + 3)}`)
    }
    if (CJK_RE.test(word) && word.length > 2) {
      for (let i = 0; i < word.length - 1; i += 1) tokens.add(`c:${word.slice(i, i + 2)}`)
    }
  }
  for (let i = 0; i < words.length - 1; i += 1) {
    tokens.add(`b:${stem(words[i])}_${stem(words[i + 1])}`)
  }
  return tokens
}

/** FNV-1a over UTF-16 code units, returning an unsigned 32-bit integer. */
export function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export function embedTokens(tokens, dim = EMBEDDING_DIM) {
  const vector = new Float32Array(dim)
  for (const token of tokens) {
    const hash = fnv1a(token)
    const index = hash % dim
    vector[index] += (hash & 0x80000000) === 0 ? 1 : -1
  }
  let norm = 0
  for (let i = 0; i < dim; i += 1) norm += vector[i] * vector[i]
  norm = Math.sqrt(norm)
  if (norm > 0) {
    for (let i = 0; i < dim; i += 1) vector[i] /= norm
  }
  return vector
}

export function embedText(text, dim = EMBEDDING_DIM) {
  return embedTokens(tokenize(text), dim)
}

export function cosine(a, b) {
  const length = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

/** Cosine-style score for hashed vectors already normalized at write time. */
export function dot(a, b) {
  const length = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < length; i += 1) sum += a[i] * b[i]
  return sum
}

/**
 * Hashed vectors have only a few dozen non-zero entries out of 768, so facts
 * keep them sparse: { idx: Uint16Array (ascending), val: Float32Array }.
 * Scores are identical to the dense dot product; memory and time are ~20x less.
 */
export function toSparse(dense) {
  let count = 0
  for (let i = 0; i < dense.length; i += 1) if (dense[i] !== 0) count += 1
  const idx = new Uint16Array(count)
  const val = new Float32Array(count)
  let k = 0
  for (let i = 0; i < dense.length; i += 1) {
    if (dense[i] === 0) continue
    idx[k] = i
    val[k] = dense[i]
    k += 1
  }
  return { idx, val, sparse: true }
}

/** Dot product of two hashed vectors, each dense (Float32Array) or sparse (toSparse). */
export function hashedDot(a, b) {
  if (!a || !b) return 0
  if (a.sparse && b.sparse) {
    let sum = 0
    let i = 0
    let j = 0
    while (i < a.idx.length && j < b.idx.length) {
      if (a.idx[i] === b.idx[j]) sum += a.val[i++] * b.val[j++]
      else if (a.idx[i] < b.idx[j]) i += 1
      else j += 1
    }
    return sum
  }
  if (a.sparse || b.sparse) {
    const [dense, sparse] = a.sparse ? [b, a] : [a, b]
    let sum = 0
    for (let k = 0; k < sparse.idx.length; k += 1) sum += (dense[sparse.idx[k]] ?? 0) * sparse.val[k]
    return sum
  }
  return dot(a, b)
}

export function toBlob(vector) {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
}

export function fromBlob(blob) {
  if (!blob) return new Float32Array(0)
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob)
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4))
}

/** A compact, deterministic phrase key used for exact-match short circuits. */
export function phraseKey(text) {
  return rawWords(text).join(' ')
}

/** Only the word-level features, used for precision-oriented lexical scoring. */
export function wordTokens(text) {
  return new Set([...tokenize(text)].filter((token) => token.startsWith('w:')))
}

/**
 * Words that look like names or acronyms (capitalised and not sentence-initial).
 * They are strong entity evidence: answering a question about Italy with a
 * fact about France must not count as a match.
 */
export function properNouns(text) {
  const set = new Set()
  for (const match of String(text ?? '').matchAll(/(?<![\p{L}\p{N}])[\p{Lu}][\p{L}\p{N}._-]{1,}/gu)) {
    if (match.index === 0) continue
    const word = match[0].toLowerCase().replace(/[._-]+$/, '')
    if (!word || STOPWORDS.has(word)) continue
    set.add(word)
    set.add(stem(word)) // so a stemmed word token still counts as this name
  }
  return set
}

/** Common question vocabulary: an unseen word here is not entity evidence. */
const GENERIC_QUERY_WORDS = new Set(
  `capital city town country place name number date year time day month week color colour meaning definition example difference reason purpose thing people person type kind way work life world story best good bad large small long short high low new old first last next main important point fact question answer like want need know think make get use using used prefer favorite favourite tell say help please`.split(' '),
)

export function isGenericWord(word) {
  return GENERIC_QUERY_WORDS.has(word)
}

/**
 * Acronym definitions such as "Model Context Protocol (MCP)" or "MCP (Model
 * Context Protocol)". They let a short acronym and its expansion find the same
 * fact without an embedding model.
 */
export function acronymPairs(text) {
  const pairs = new Map()
  const source = String(text ?? '')
  for (const match of source.matchAll(/([A-Z][A-Za-z0-9]*(?:\s+[A-Z][A-Za-z0-9]*){1,5})\s*\(([A-Z]{2,6})\)/g)) {
    pairs.set(match[2].toLowerCase(), match[1].replace(/^(?:The|A|An)\s+/i, ''))
  }
  for (const match of source.matchAll(/([A-Z]{2,6})\s*\(([A-Z][A-Za-z0-9]*(?:\s+[A-Z][A-Za-z0-9]*){1,5})\)/g)) {
    pairs.set(match[1].toLowerCase(), match[2].replace(/^(?:The|A|An)\s+/i, ''))
  }
  return pairs
}

const SENTENCE_STARTERS = new Set(
  'hi hello hey dear thanks thank please yes no ok okay so well also then now today yesterday tomorrow'.split(' '),
)
const NAME_CONNECTORS = new Set(['of', 'the', 'de', 'del', 'la', 'le', 'van', 'von', 'da', 'and', '&'])

/** Lowercased lookup key for an entity name ("The Beatles's" -> "beatles"). */
export function entityKey(name) {
  return normalizeText(name)
    .replace(/['’]s$/u, '')
    .replace(/^(?:the|a|an)\s+/u, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * Named things in free text: runs of capitalised words ("Frank Herbert",
 * "Model Context Protocol"), acronyms ("MCP"), joined by small connectors
 * ("Bank of America"). A lone capitalised word that only starts a sentence
 * ("What", "Hello") is skipped. Returns [{ name, key, kind }], unique by key.
 */
export function extractEntities(text, limit = 12) {
  const source = String(text ?? '')
  const tokens = []
  for (const match of source.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’.&-]*/gu)) {
    const before = source.slice(0, match.index).trimEnd()
    tokens.push({
      word: match[0].replace(/[.'’-]+$/u, ''),
      start: match.index,
      sentenceStart: before === '' || /[.!?:;\n(\["“]$/u.test(before),
    })
  }
  const isCap = (word) => /^\p{Lu}/u.test(word) && word.length >= 2
  const isAcronym = (word) => /^[\p{Lu}\p{N}]{2,6}s?$/u.test(word) && /\p{Lu}.*\p{Lu}/u.test(word)
  const out = new Map()
  let i = 0
  while (i < tokens.length && out.size < limit) {
    if (!isCap(tokens[i].word)) {
      i += 1
      continue
    }
    const run = [tokens[i]]
    let j = i + 1
    while (j < tokens.length) {
      const gap = source.slice(run[run.length - 1].start + run[run.length - 1].word.length, tokens[j].start)
      if (/[^\s]/u.test(gap.replace(/['’]s/u, ''))) break
      if (isCap(tokens[j].word)) {
        run.push(tokens[j])
        j += 1
        continue
      }
      if (NAME_CONNECTORS.has(tokens[j].word.toLowerCase()) && tokens[j + 1] && isCap(tokens[j + 1].word)) {
        run.push(tokens[j], tokens[j + 1])
        j += 2
        continue
      }
      break
    }
    i = j
    // Drop sentence-start filler ("Hi Ana Lee" -> "Ana Lee", "What" -> nothing).
    while (run.length > 0) {
      const lower = run[0].word.toLowerCase()
      const filler = STOPWORDS.has(lower) || SENTENCE_STARTERS.has(lower) || GENERIC_QUERY_WORDS.has(lower)
      if (filler || (run[0].sentenceStart && run.length === 1 && !isAcronym(run[0].word))) run.shift()
      else break
    }
    while (run.length > 0 && NAME_CONNECTORS.has(run[run.length - 1].word.toLowerCase())) run.pop()
    if (run.length === 0) continue
    const name = run.map((token) => token.word).join(' ')
    const key = entityKey(name)
    if (!key || key.length < 2 || /^\d+$/u.test(key) || out.has(key)) continue
    out.set(key, { name, key, kind: run.length === 1 && isAcronym(run[0].word) ? 'acronym' : 'name' })
  }
  return [...out.values()]
}
