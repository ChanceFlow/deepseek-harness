/** Mirrored package discovery: the native upload order, the lockfile pins, the registry read arguments, and the source fallback. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchMember, lockedMembers, nativeMembers, resolveMirrorSource, vendorMembers, vendorTrees } from './mirror-packages.ts'
import { capture } from './process.ts'
import { integrityOf, prereleaseDistTag, registrySourceArgs, registryState } from './registry.ts'
import { packedIdentity } from './tarball.ts'

vi.mock('./process.ts', async importOriginal => ({
  ...await importOriginal<typeof import('./process.ts')>(),
  capture: vi.fn(),
  isEntry: () => false,
}))

vi.mock('./tarball.ts', async importOriginal => ({
  ...await importOriginal<typeof import('./tarball.ts')>(),
  packedIdentity: vi.fn(),
}))

vi.mock('./registry.ts', async importOriginal => ({
  ...await importOriginal<typeof import('./registry.ts')>(),
  registryState: vi.fn(),
}))

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/**
 * Create an empty native workspace fixture.
 * @returns The fixture root.
 */
function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-native-mirror-'))
  roots.push(root)
  mkdirSync(join(root, 'native/system/packages'), { recursive: true })
  return root
}

/**
 * Write one native package, optionally marked as a platform package.
 * @param root - fixture root.
 * @param directory - package directory under `native/system/packages`.
 * @param manifest - manifest fields to write.
 * @param platform - whether the package carries the platform marker.
 */
function writeNativePackage(
  root: string,
  directory: string,
  manifest: Record<string, unknown>,
  platform = false,
): void {
  const packageRoot = join(root, 'native/system/packages', directory)
  mkdirSync(packageRoot, { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify(manifest)}\n`)
  if (platform) writeFileSync(join(packageRoot, 'prebuilds.json'), '{}\n')
}

describe('native release members', () => {
  it('uploads platform packages before the entries that depend on them', () => {
    const root = fixtureRoot()
    writeNativePackage(root, 'entry', { name: '@deepseek-ai/node-addon-system', version: '0.1.2' })
    writeNativePackage(root, 'linux-x64', { name: '@deepseek-ai/node-addon-system-linux-x64', version: '0.1.2' }, true)
    writeNativePackage(root, 'darwin-arm64', { name: '@deepseek-ai/node-addon-system-darwin-arm64', version: '0.1.2' }, true)

    expect(nativeMembers(root).map(member => member.name)).toEqual([
      '@deepseek-ai/node-addon-system-darwin-arm64',
      '@deepseek-ai/node-addon-system-linux-x64',
      '@deepseek-ai/node-addon-system',
    ])
  })

  it('reports each member with its repository-relative directory', () => {
    const root = fixtureRoot()
    writeNativePackage(root, 'linux-x64', { name: '@deepseek-ai/node-addon-system-linux-x64', version: '0.1.2' }, true)

    expect(nativeMembers(root)).toEqual([{
      directory: 'native/system/packages/linux-x64',
      name: '@deepseek-ai/node-addon-system-linux-x64',
      version: '0.1.2',
    }])
  })

  it('refuses a workspace whose packages disagree on the version', () => {
    const root = fixtureRoot()
    writeNativePackage(root, 'entry', { name: '@deepseek-ai/node-addon-system', version: '0.1.2' })
    writeNativePackage(root, 'linux-x64', { name: '@deepseek-ai/node-addon-system-linux-x64', version: '0.1.3' }, true)

    expect(() => nativeMembers(root)).toThrow(/one version/)
  })

  it('skips private packages and refuses a package outside the scope', () => {
    const root = fixtureRoot()
    writeNativePackage(root, 'entry', { name: '@deepseek-ai/node-addon-system', version: '0.1.2' })
    writeNativePackage(root, 'unpublished', { name: '@deepseek-ai/node-addon-system-draft', version: '0.1.2', private: true })
    writeNativePackage(root, 'foreign', { name: 'node-addon-system', version: '0.1.2' })

    expect(() => nativeMembers(root)).toThrow(/@deepseek-ai package/)
    rmSync(join(root, 'native/system/packages/foreign'), { recursive: true })
    expect(nativeMembers(root).map(member => member.name)).toEqual(['@deepseek-ai/node-addon-system'])
  })

  it('refuses a workspace with nothing to publish', () => {
    expect(() => nativeMembers(fixtureRoot())).toThrow(/no publishable native package/)
  })
})

describe('vendored release members', () => {
  /**
   * Write one vendored package.
   * @param root - fixture root.
   * @param directory - package directory under `vendor`.
   * @param manifest - manifest fields to write.
   */
  function writeVendorPackage(root: string, directory: string, manifest: Record<string, unknown>): void {
    const packageRoot = join(root, 'vendor', directory)
    mkdirSync(packageRoot, { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify(manifest)}\n`)
  }

  /**
   * Create an empty vendored workspace fixture.
   * @param patterns - workspace patterns naming the vendored trees.
   * @returns The fixture root.
   */
  function vendorRoot(patterns: readonly string[] = ['vendor/*']): string {
    const root = mkdtempSync(join(tmpdir(), 'dsh-vendor-mirror-'))
    roots.push(root)
    mkdirSync(join(root, 'vendor'), { recursive: true })
    writeFileSync(join(root, 'pnpm-workspace.yaml'), `packages:\n${patterns.map(pattern => `  - ${pattern}\n`).join('')}`)
    return root
  }

  /**
   * Write one package of a nested vendored tree.
   * @param root - fixture root.
   * @param tree - tree below `vendor`.
   * @param directory - package directory inside that tree.
   * @param manifest - manifest fields to write.
   */
  function writeNestedVendorPackage(root: string, tree: string, directory: string, manifest: Record<string, unknown>): void {
    const packageRoot = join(root, 'vendor', tree, directory)
    mkdirSync(packageRoot, { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify(manifest)}\n`)
  }

  it('reads the packages another member depends on first', () => {
    const root = vendorRoot()
    writeVendorPackage(root, 'cordis', { name: '@deepseek-ai/cordis', version: '4.0.4' })
    writeVendorPackage(root, 'plugin-group', {
      name: '@deepseek-ai/cordis-plugin-group',
      version: '1.0.4',
      dependencies: { '@deepseek-ai/cordis': 'workspace:~' },
    })

    expect(vendorMembers(root)).toEqual([
      { name: '@deepseek-ai/cordis', version: '4.0.4' },
      { name: '@deepseek-ai/cordis-plugin-group', version: '1.0.4' },
    ])
  })

  it('skips a private package and refuses a tree with nothing to publish', () => {
    const root = vendorRoot()
    writeVendorPackage(root, 'cordis', { name: '@deepseek-ai/cordis', version: '4.0.4' })
    writeVendorPackage(root, 'draft', { name: '@deepseek-ai/cordis-draft', version: '4.0.4', private: true })

    expect(vendorMembers(root).map(member => member.name)).toEqual(['@deepseek-ai/cordis'])
    expect(() => vendorMembers(vendorRoot())).toThrow(/no publishable vendored package/)
  })

  it('mirrors a nested vendored tree the workspace declares', () => {
    const root = vendorRoot(['vendor/*', 'vendor/im/*'])
    writeVendorPackage(root, 'cordis', { name: '@deepseek-ai/cordis', version: '4.2.0-alpha.2' })
    writeNestedVendorPackage(root, 'im', 'core', {
      name: '@deepseek-ai/cordis-plugin-im-core',
      version: '5.0.1-alpha.2',
      dependencies: { '@deepseek-ai/cordis': 'workspace:~' },
    })

    expect(vendorTrees(root)).toEqual(['vendor', 'vendor/im'])
    expect(vendorMembers(root)).toEqual([
      { name: '@deepseek-ai/cordis', version: '4.2.0-alpha.2' },
      { name: '@deepseek-ai/cordis-plugin-im-core', version: '5.0.1-alpha.2' },
    ])
  })

  it('refuses a workspace that declares no vendored tree', () => {
    const root = vendorRoot(['packages/*/*'])
    expect(() => vendorTrees(root)).toThrow(/declares no vendor\//)
  })

  it('refuses a workspace without a package list', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-vendor-mirror-'))
    roots.push(root)
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'onlyBuiltDependencies: []\n')
    expect(() => vendorTrees(root)).toThrow(/packages must be a list/)
  })
})

describe('lockfile-pinned release members', () => {
  /** A lockfile naming one entry, its platform package, a patched pi runtime, and packages outside the mirrored scopes. */
  const lockfile = [
    "lockfileVersion: '9.0'",
    '',
    'packages:',
    '',
    "  '@deepseek-ai/office-kit-darwin-arm64@0.1.1':",
    '    resolution: {integrity: sha512-platform}',
    '',
    "  '@deepseek-ai/office-kit@0.1.1':",
    '    resolution: {integrity: sha512-entry}',
    '',
    "  '@earendil-works/pi-ai@1.8.0':",
    '    resolution: {integrity: sha512-pi-ai}',
    '',
    "  '@earendil-works/pi-agent-core@1.8.0':",
    '    resolution: {integrity: sha512-pi-agent-core}',
    '',
    "  '@deepseek-ai/linked@0.1.1':",
    '    resolution: {directory: packages/linked, type: directory}',
    '',
    "  '@other/package@2.0.0':",
    '    resolution: {integrity: sha512-other}',
    '',
    "  '@deepseek-ai/peered@0.1.1(react@18.3.1)':",
    '    resolution: {integrity: sha512-peered}',
    '',
    'snapshots:',
    '',
    "  '@deepseek-ai/office-kit@0.1.1':",
    '    optionalDependencies:',
    "      '@deepseek-ai/office-kit-darwin-arm64': 0.1.1",
    '',
    "  '@earendil-works/pi-agent-core@1.8.0':",
    '    dependencies:',
    "      '@earendil-works/pi-ai': 1.8.0",
    '',
  ].join('\n')

  it('reads each registry resolution in the mirrored scopes, depended-on packages first', () => {
    expect(lockedMembers(lockfile)).toEqual([
      { name: '@deepseek-ai/office-kit-darwin-arm64', version: '0.1.1', integrity: 'sha512-platform' },
      { name: '@earendil-works/pi-ai', version: '1.8.0', integrity: 'sha512-pi-ai' },
      { name: '@deepseek-ai/office-kit', version: '0.1.1', integrity: 'sha512-entry' },
      { name: '@deepseek-ai/peered', version: '0.1.1', integrity: 'sha512-peered' },
      { name: '@earendil-works/pi-agent-core', version: '1.8.0', integrity: 'sha512-pi-agent-core' },
    ])
  })

  it('ignores packages outside the mirrored scopes and resolutions that carry no integrity', () => {
    expect(lockedMembers(lockfile).map(member => member.name)).not.toContain('@other/package')
    expect(lockedMembers(lockfile).map(member => member.name)).not.toContain('@deepseek-ai/linked')
  })

  it('reads an empty lockfile as no members', () => {
    expect(lockedMembers("lockfileVersion: '9.0'\n")).toEqual([])
  })
})

describe('registry source arguments', () => {
  it('overrides the scope registry a scoped package would otherwise resolve through', () => {
    expect(registrySourceArgs('@deepseek-ai/office-kit', 'https://registry.npmjs.org')).toEqual([
      '--registry',
      'https://registry.npmjs.org',
      '--@deepseek-ai:registry=https://registry.npmjs.org',
    ])
  })

  it('names only the default registry for an unscoped package', () => {
    expect(registrySourceArgs('typescript', 'https://registry.npmjs.org')).toEqual([
      '--registry',
      'https://registry.npmjs.org',
    ])
  })
})

describe('mirror source resolution', () => {
  const MEMBER = { name: '@deepseek-ai/cordis-plugin-logger-console', version: '1.2.0-alpha.1' }
  const PRIMARY = 'https://registry.npmmirror.com'
  const FALLBACK = 'https://registry.npmjs.org'

  beforeEach(() => {
    vi.mocked(registryState).mockReset()
    vi.mocked(capture).mockReset()
    vi.mocked(packedIdentity).mockReset()
  })

  it('reads a version from the fallback registry when the primary source lacks it', () => {
    vi.mocked(registryState)
      .mockReturnValueOnce({ kind: 'absent' })
      .mockReturnValueOnce({ kind: 'present', integrity: 'sha512-from-fallback' })

    expect(resolveMirrorSource(MEMBER, PRIMARY, FALLBACK)).toEqual({
      registry: FALLBACK,
      integrity: 'sha512-from-fallback',
    })
    expect(vi.mocked(registryState)).toHaveBeenNthCalledWith(1, MEMBER.name, MEMBER.version, PRIMARY)
    expect(vi.mocked(registryState)).toHaveBeenNthCalledWith(2, MEMBER.name, MEMBER.version, FALLBACK)
  })

  it('prefers the primary source when both registries carry the version', () => {
    vi.mocked(registryState).mockReturnValueOnce({ kind: 'present', integrity: 'sha512-from-primary' })

    expect(resolveMirrorSource(MEMBER, PRIMARY, FALLBACK)).toEqual({
      registry: PRIMARY,
      integrity: 'sha512-from-primary',
    })
    expect(vi.mocked(registryState)).toHaveBeenCalledExactlyOnceWith(MEMBER.name, MEMBER.version, PRIMARY)
  })

  it('keeps the pinned integrity as the authority whichever registry answers', () => {
    vi.mocked(registryState)
      .mockReturnValueOnce({ kind: 'absent' })
      .mockReturnValueOnce({ kind: 'present', integrity: 'sha512-from-fallback' })

    expect(resolveMirrorSource({ ...MEMBER, integrity: 'sha512-pinned' }, PRIMARY, FALLBACK)).toEqual({
      registry: FALLBACK,
      integrity: 'sha512-pinned',
    })
  })

  it('names both registries when neither carries the pinned version', () => {
    vi.mocked(registryState).mockReturnValue({ kind: 'absent' })

    expect(() => resolveMirrorSource(MEMBER, PRIMARY, FALLBACK)).toThrow(PRIMARY)
    expect(() => resolveMirrorSource(MEMBER, PRIMARY, FALLBACK)).toThrow(FALLBACK)
  })

  it('reads no source for a pinned member without a fallback', () => {
    expect(resolveMirrorSource({ ...MEMBER, integrity: 'sha512-pinned' }, PRIMARY, undefined)).toEqual({
      registry: PRIMARY,
      integrity: 'sha512-pinned',
    })
    expect(vi.mocked(registryState)).not.toHaveBeenCalled()
  })

  it('packs from the fallback registry when the primary cannot serve the tarball', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-mirror-tarball-'))
    roots.push(directory)
    writeFileSync(join(directory, 'member.tgz'), 'fallback bytes\n')
    const tarball = join(directory, 'member.tgz')
    vi.mocked(registryState).mockReturnValueOnce({ kind: 'present', integrity: integrityOf(tarball) })
    vi.mocked(capture).mockImplementation((_command, args) => {
      if (args.includes('--registry') && args.includes(PRIMARY)) throw new Error('npm pack exited with 1: E404')
      return 'member.tgz\n'
    })
    vi.mocked(packedIdentity).mockReturnValue({ name: MEMBER.name, version: MEMBER.version })

    expect(fetchMember(MEMBER, PRIMARY, FALLBACK, directory)).toEqual({
      tarball,
      name: MEMBER.name,
      version: MEMBER.version,
    })
    const registries = vi.mocked(capture).mock.calls.map(([, args]) => args[args.indexOf('--registry') + 1])
    expect(registries).toEqual([PRIMARY, FALLBACK])
  })

  it('names both registries when neither can serve the tarball', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-mirror-tarball-'))
    roots.push(directory)
    vi.mocked(registryState).mockReturnValueOnce({ kind: 'present', integrity: 'sha512-pinned' })
    vi.mocked(capture).mockImplementation(() => { throw new Error('npm pack exited with 1: E404') })

    expect(() => fetchMember(MEMBER, PRIMARY, FALLBACK, directory))
      .toThrow(/could not be fetched from https:\/\/registry\.npmmirror\.com or https:\/\/registry\.npmjs\.org/)
  })

  it('keeps an integrity mismatch a hard failure instead of trying the fallback', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-mirror-tarball-'))
    roots.push(directory)
    writeFileSync(join(directory, 'member.tgz'), 'primary bytes\n')
    vi.mocked(registryState).mockReturnValueOnce({ kind: 'present', integrity: 'sha512-different-bytes' })
    vi.mocked(capture).mockReturnValue('member.tgz\n')
    vi.mocked(packedIdentity).mockReturnValue({ name: MEMBER.name, version: MEMBER.version })

    expect(() => fetchMember(MEMBER, PRIMARY, FALLBACK, directory)).toThrow(/does not match the integrity/)
    expect(vi.mocked(capture)).toHaveBeenCalledOnce()
  })

  it('packs from the fallback registry when the primary source lacks the version', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-mirror-fallback-'))
    roots.push(directory)
    writeFileSync(join(directory, 'member.tgz'), 'fallback bytes\n')
    const tarball = join(directory, 'member.tgz')
    vi.mocked(registryState)
      .mockReturnValueOnce({ kind: 'absent' })
      .mockReturnValueOnce({ kind: 'present', integrity: integrityOf(tarball) })
    vi.mocked(capture).mockReturnValue('member.tgz\n')
    vi.mocked(packedIdentity).mockReturnValue({ name: MEMBER.name, version: MEMBER.version })

    expect(fetchMember(MEMBER, PRIMARY, FALLBACK, directory)).toEqual({
      tarball,
      name: MEMBER.name,
      version: MEMBER.version,
    })
    expect(vi.mocked(capture)).toHaveBeenCalledExactlyOnceWith('npm', [
      'pack',
      `${MEMBER.name}@${MEMBER.version}`,
      ...registrySourceArgs(MEMBER.name, FALLBACK),
      '--pack-destination',
      directory,
    ])
  })
})

describe('mirrored dist-tags', () => {
  it('sends a prerelease to next and leaves a stable version to latest', () => {
    expect(prereleaseDistTag('0.1.2')).toBeUndefined()
    expect(prereleaseDistTag('0.1.2-rc.1')).toBe('next')
  })
})
