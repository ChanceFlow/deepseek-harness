/**
 * Read a published package's `dsh` declaration from its registry tarball. Registries that keep only a fixed subset of
 * package.json in their packument metadata, such as Gitea, drop `dsh`, while the published tarball keeps it. The tarball
 * is read for metadata only: an installation keeps the integrity pin the registry's metadata carries.
 * @module @deepseek-ai/dsh-plugin-manager/published-manifest
 */
import { fetchBody } from '@deepseek-ai/dsh-plugin-detail'
import { Parser, type ReadEntry } from 'tar'

/** The largest tarball a metadata read downloads, in bytes: a fixed bound on an untrusted download. */
const MAX_TARBALL_BYTES = 64 * 1024 * 1024

/** The path package.json has inside an npm tarball. */
const MANIFEST_ENTRY = 'package/package.json'

/** Deadline and cancellation of one published tarball read. */
export interface PublishedTarballOptions {
  /** Deadline of the tarball request and its body, in milliseconds. */
  readonly timeoutMs: number
  /** Cancellation outliving one read, such as the owning manager's disposal. */
  readonly lifetime: AbortSignal
  /** Cancellation of this read. */
  readonly signal?: AbortSignal
}

/** The package.json inside a published tarball. */
async function manifestOf(bytes: Uint8Array): Promise<Record<string, unknown>> {
  const entries: Promise<Buffer>[] = []
  const parser = new Parser({
    filter: path => path === MANIFEST_ENTRY,
    onReadEntry: (entry: ReadEntry) => { entries.push(entry.concat()) },
  })
  await new Promise<void>((resolve, reject) => {
    parser.on('error', reject)
    parser.on('end', resolve)
    parser.end(Buffer.from(bytes))
  })
  const entry = entries.at(-1)
  if (entry === undefined) throw new Error(`the tarball carries no ${MANIFEST_ENTRY}`)
  const text = (await entry).toString('utf8')
  let parsed: unknown
  try { parsed = JSON.parse(text) }
  catch (error) { throw new Error(`${MANIFEST_ENTRY} is not JSON: ${String(error)}`) }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${MANIFEST_ENTRY} is not a JSON object`)
  }
  return parsed as Record<string, unknown>
}

/**
 * Read the `dsh` field of the package.json inside a published tarball.
 * @param url The tarball URL the registry's metadata names.
 * @param options Deadline and cancellation of the read.
 * @returns The manifest's `dsh` field, when it declares one.
 * @throws {Error} when the tarball cannot be fetched, is not a readable tarball, or carries no readable package.json.
 */
export async function readPublishedDsh(url: string, options: PublishedTarballOptions): Promise<{ dsh?: unknown }> {
  const body = await fetchBody(url, MAX_TARBALL_BYTES, options.signal ?? options.lifetime, options)
  if (!body.ok) throw new Error(`the tarball request answered HTTP ${String(body.status)}`)
  const dsh = (await manifestOf(body.bytes)).dsh
  return dsh === undefined ? {} : { dsh }
}
