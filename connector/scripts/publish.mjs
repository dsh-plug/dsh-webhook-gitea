#!/usr/bin/env node
/**
 * Local publish helper for the Gitea connector.
 *
 * The connector is developed in this directory but consumed from three places,
 * and forgetting one of them is the usual way an iteration appears not to work:
 *
 *   1. this directory                     — the source of truth
 *   2. <repo>/connector                   — what the PR contains
 *   3. $DSH_PROFILE_DIR/node_modules/...  — what the running Harness loads
 *
 * Copying here is the whole job; committing and pushing stay explicit flags so
 * a routine sync can never rewrite history by accident.
 *
 * Usage:
 *   node scripts/publish.mjs                 sync into the repo checkout
 *   node scripts/publish.mjs --pack          also build the installable tarball
 *   node scripts/publish.mjs --profile       also refresh the profile's copy
 *   node scripts/publish.mjs --commit        also git-add and commit
 *   node scripts/publish.mjs --push          also push the current branch
 *   node scripts/publish.mjs --all           sync + pack + profile + commit + push
 *   node scripts/publish.mjs --message "…"   explicit commit message
 */

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = resolve(HERE, '..')

/**
 * Files that belong to the package, read from the manifest so this list cannot
 * drift from what `npm pack` ships.
 */
function manifestFiles(root) {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    // `package.json` is always part of the package, so `files` never lists it.
    const always = ['package.json']
    return Array.isArray(manifest.files) && manifest.files.length > 0
      ? [...always, ...manifest.files]
      : [...always, 'src', 'locale', 'cordis.patch.yml', 'README.md']
  } catch {
    return ['src', 'locale', 'cordis.patch.yml', 'package.json', 'README.md']
  }
}

/** Never copied into the repo or the profile. */
const SKIP_DIRS = new Set(['node_modules', 'lib'])

const argv = process.argv.slice(2)
const has = flag => argv.includes(flag)
const valueOf = flag => {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}
const all = has('--all')

/**
 * The tool runs from either location: the development directory, whose sibling
 * is the checkout, or the checkout's own `connector/` directory. A `.git` next
 * to the source wins, so running it inside the repo is a no-op for the copy.
 */
function detectRepo(source) {
  const parent = dirname(source)
  if (existsSync(join(parent, '.git'))) return parent
  return resolve(process.env.DSH_GITEA_REPO ?? join(source, '..', 'dsh-webhook-gitea'))
}

const REPO = detectRepo(SRC)
const REPO_TARGET = join(REPO, 'connector')
const PROFILE = process.env.DSH_PROFILE_DIR
const PROFILE_TARGET = PROFILE === undefined ? undefined : join(PROFILE, 'node_modules', 'dsh-gitea-connector')

/** Run a command and return its stdout, or undefined when it fails. */
function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: options.inherit ? 'inherit' : 'pipe', ...options })
  } catch (error) {
    if (options.optional) return undefined
    throw error
  }
}

/** Refuse to continue when a precondition cannot be met. */
function require_(condition, message) {
  if (!condition) {
    console.error(`✖ ${message}`)
    process.exit(1)
  }
}

/** Recursively copy the package files, skipping local-only directories. */
function copyInto(target, label) {
  mkdirSync(target, { recursive: true })
  let copied = 0
  for (const entry of manifestFiles(SRC)) {
    const from = join(SRC, entry)
    if (!existsSync(from)) continue
    cpSync(from, join(target, entry), {
      recursive: true,
      filter: source => {
        const name = source.split('/').pop()
        if (SKIP_DIRS.has(name)) return false
        return !name.endsWith('.tgz')
      },
    })
    copied += 1
  }
  console.log(`✔ ${label}: ${copied} entries → ${relative(process.cwd(), target) || target}`)
}

// ---------------------------------------------------------------- preconditions

require_(existsSync(SRC), `source directory is missing: ${SRC}`)
require_(existsSync(REPO), `repo checkout not found: ${REPO}\n  set DSH_GITEA_REPO=/path/to/checkout to point at it`)

const branch = run('git', ['-C', REPO, 'branch', '--show-current'], { optional: true })?.trim()
const dirty = run('git', ['-C', REPO, 'status', '--porcelain'], { optional: true })?.trim() ?? ''
const expectedBranch = process.env.DSH_GITEA_BRANCH ?? 'feat/gitea-connector'

if (branch !== undefined && branch !== expectedBranch && (has('--commit') || has('--push') || all)) {
  require_(false, `repo is on "${branch}", expected "${expectedBranch}".\n  pass DSH_GITEA_BRANCH=${branch} if that is intentional`)
}
if (dirty !== '' && (has('--commit') || all)) {
  const other = dirty.split('\n').filter(line => !line.includes('connector/') && !line.includes('.gitignore'))
  require_(other.length === 0, `repo has unrelated changes:\n${other.join('\n')}`)
}

// ---------------------------------------------------------------------- sync

console.log(`source: ${SRC}`)
if (resolve(REPO_TARGET) === resolve(SRC)) {
  console.log(`• repo copy skipped: running inside the checkout (${REPO_TARGET})`)
} else {
  copyInto(REPO_TARGET, 'repo/connector')
}

if (has('--profile') || all) {
  if (PROFILE_TARGET === undefined || !existsSync(dirname(PROFILE_TARGET))) {
    console.log('• profile copy skipped: DSH_PROFILE_DIR is not set or has no node_modules')
  } else if (!existsSync(PROFILE_TARGET)) {
    console.log(`• profile copy skipped: ${PROFILE_TARGET} is not installed yet`)
  } else {
    copyInto(PROFILE_TARGET, 'profile copy')
    console.log('  → restart DSH for Host changes; refresh the page for client changes')
  }
}

// ---------------------------------------------------------------------- pack

if (has('--pack') || all) {
  const previous = readdirSync(SRC).filter(name => name.endsWith('.tgz'))
  for (const name of previous) rmSync(join(SRC, name))
  const tarball = run('npm', ['pack', '--silent'], { cwd: SRC, optional: true })
  require_(tarball !== undefined, 'npm pack failed')
  console.log(`✔ packed: ${tarball.trim()}`)
}

// -------------------------------------------------------------------- commit

if (has('--commit') || all) {
  const changed = run('git', ['-C', REPO, 'status', '--porcelain', '--', 'connector', '.gitignore'], { optional: true }) ?? ''
  if (changed.trim() === '') {
    console.log('• nothing to commit')
  } else {
    run('git', ['-C', REPO, 'add', 'connector', '.gitignore'], { inherit: true })
    const message = valueOf('--message') ?? 'chore(connector): sync local build'
    run('git', ['-C', REPO, 'commit', '-m', message], { inherit: true })
    console.log(`✔ committed on ${branch}`)
  }
}

// ---------------------------------------------------------------------- push

if (has('--push') || all) {
  require_(branch !== undefined && branch !== '', 'detached HEAD: check out a branch before pushing')
  run('git', ['-C', REPO, 'push', 'origin', branch], { inherit: true })
  console.log(`✔ pushed ${branch}`)
}

console.log('\ndone.')
