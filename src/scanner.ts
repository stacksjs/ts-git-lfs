/**
 * Optional malware scanning and OID-keyed verdict caching for Git LFS objects
 * (Guardian P8.16).
 */

import type { Oid } from './oid'

export interface ScanVerdict {
  clean: boolean
  signature?: string
  reason?: string
}

export interface ObjectScanner {
  scan: (bytes: Uint8Array, meta: { oid: Oid, size: number }) => ScanVerdict | Promise<ScanVerdict>
  /**
   * Optional current signature database version. When this changes, cached
   * verdicts recorded under an older version are automatically treated as misses.
   */
  dbVersion?: () => string | number
}

/** Minimal structural type matching `@zig-utils/anti-virus`'s `ZavEngine`. */
export interface ZavEngineLike {
  scanBuffer: (bytes: Uint8Array) => { verdict: string, signature?: string | null }
  dbVersion?: () => string | number
}

/**
 * Ready-made scanner adapter over `@zig-utils/anti-virus` (`ZavEngine`).
 * Structurally typed so `ts-git-lfs` carries no hard dependency on it.
 */
export function createZavScanner(
  engine: ZavEngineLike,
  options: { dbVersion?: () => string | number } = {},
): ObjectScanner {
  return {
    scan(bytes: Uint8Array): ScanVerdict {
      const res = engine.scanBuffer(bytes)
      if (res.verdict === 'clean')
        return { clean: true }

      return {
        clean: false,
        signature: res.signature ?? undefined,
        reason: res.verdict === 'infected'
          ? `malware detected: ${res.signature ?? 'unknown'}`
          : `scan verdict: ${res.verdict}`,
      }
    },
    dbVersion: options.dbVersion ?? engine.dbVersion,
  }
}

interface CacheEntry {
  verdict: ScanVerdict
  dbVersion: string | number | undefined
}

/**
 * Bounded OID-keyed verdict cache. Content-addressed objects with identical
 * SHA-256 OIDs are identical bytes, so a verdict stays valid until the
 * signature database updates or `invalidate()` is called.
 */
export class VerdictCache {
  private readonly entries = new Map<Oid, CacheEntry>()

  constructor(private readonly maxEntries: number = 10_000) {}

  get size(): number {
    return this.entries.size
  }

  get(oid: Oid, currentDbVersion?: string | number): ScanVerdict | undefined {
    const entry = this.entries.get(oid)
    if (!entry)
      return undefined

    if (currentDbVersion !== undefined && entry.dbVersion !== currentDbVersion) {
      this.entries.delete(oid)
      return undefined
    }

    return entry.verdict
  }

  set(oid: Oid, verdict: ScanVerdict, dbVersion?: string | number): void {
    if (this.entries.has(oid)) {
      this.entries.delete(oid)
    }
    else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined)
        this.entries.delete(oldest)
    }
    this.entries.set(oid, { verdict, dbVersion })
  }

  invalidate(oid?: Oid): void {
    if (oid !== undefined) {
      this.entries.delete(oid)
      return
    }
    this.entries.clear()
  }
}
