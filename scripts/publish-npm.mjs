// Publish this bundle to the public npm registry without the npm CLI.
//
// The account's token lives in ~/.npmrc for registry.npmjs.org; this script never
// reads it. Pass it in the environment:
//
//   NPM_TOKEN=... node scripts/publish-npm.mjs
//
// It packs the files named below (the same set as package.json "files"), builds
// the packument by hand and PUTs it, so a publish does not depend on the local
// registry mirror or on npm's own packaging rules.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync, mkdirSync, copyFileSync, statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const pack = join(root, '.pack')
const pkgDir = join(pack, 'package')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const tarball = join(root, `${pkg.name}-${pkg.version}.tgz`)

/** Files every release carries; `docs` is the bundle's detail document. */
const FILES = [
  'package.json',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'README.md',
  'README.zh.md',
  'CHANGELOG.md',
  'LICENSE',
  'icon.svg',
]

rmSync(pack, { recursive: true, force: true })
mkdirSync(join(pkgDir, 'locale'), { recursive: true })
mkdirSync(join(pkgDir, 'docs'), { recursive: true })
for (const file of FILES) {
  copyFileSync(join(root, file), join(pkgDir, file))
}
for (const file of readdirSync(join(root, 'locale'))) {
  copyFileSync(join(root, 'locale', file), join(pkgDir, 'locale', file))
}
for (const file of readdirSync(join(root, 'docs'))) {
  copyFileSync(join(root, 'docs', file), join(pkgDir, 'docs', file))
}
rmSync(tarball, { force: true })
execFileSync('tar', ['-czf', tarball, '-C', pack, 'package'], { stdio: 'inherit' })

const bytes = readFileSync(tarball)
const shasum = createHash('sha1').update(bytes).digest('hex')
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')

const manifest = {
  ...pkg,
  _id: `${pkg.name}@${pkg.version}`,
  dist: {
    integrity,
    shasum,
    tarball: `https://registry.npmjs.org/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`,
  },
}
const body = {
  _id: pkg.name,
  name: pkg.name,
  description: pkg.description,
  'dist-tags': { latest: pkg.version },
  versions: { [pkg.version]: manifest },
  readme: readFileSync(join(root, 'README.md'), 'utf8'),
  _attachments: {
    [`${pkg.name}-${pkg.version}.tgz`]: {
      content_type: 'application/octet-stream',
      data: bytes.toString('base64'),
      length: statSync(tarball).size,
    },
  },
}

const stage = process.env.STAGE === '1'
const endpoint = stage
  ? `https://registry.npmjs.org/-/stage/package/${encodeURIComponent(pkg.name)}`
  : `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}`
const response = await fetch(endpoint, {
  method: stage ? 'POST' : 'PUT',
  headers: {
    authorization: `Bearer ${process.env.NPM_TOKEN}`,
    'content-type': 'application/json',
    'user-agent': 'dsh-app-restart-publish',
  },
  body: JSON.stringify(body),
})
const text = await response.text()
console.log(stage ? 'stage' : 'publish', response.status, response.statusText)
for (const [name, value] of response.headers) {
  if (/stage|location|npm-/i.test(name)) console.log('header', name, value)
}
console.log(text.slice(0, 400))
console.log('tarball', tarball)
console.log('bytes', bytes.length, 'shasum', shasum, 'integrity', integrity.slice(0, 24) + '…')
