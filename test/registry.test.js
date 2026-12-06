import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The MCP Registry lists synapse-brain from server.json and checks the npm
// package's mcpName, so the two files must agree on every release.
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'))

test('server.json matches package.json for the MCP Registry', () => {
  assert.equal(server.name, pkg.mcpName, 'server.json name must equal package.json mcpName')
  assert.match(server.name, /^io\.github\.farithjhg\//, 'GitHub sign-in only allows io.github.<owner>/ names')
  assert.equal(server.version, pkg.version, 'bump server.json version with package.json')
  const [npm] = server.packages
  assert.equal(npm.registryType, 'npm')
  assert.equal(npm.identifier, pkg.name)
  assert.equal(npm.version, pkg.version, 'bump server.json packages[0].version with package.json')
  assert.ok(server.description.length <= 100, `registry descriptions are at most 100 characters (${server.description.length})`)
})
