import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashObject } from '../src/oid'
import { createZavScanner, VerdictCache } from '../src/scanner'
import { handleRequest } from '../src/server'
import { ObjectStore } from '../src/storage'

const EICAR = new TextEncoder().encode('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*')
const CLEAN = new TextEncoder().encode('clean git-lfs binary object payload\n')

describe('ts-git-lfs object scanning and OID verdict cache (P8.16)', () => {
  it('refuses PUT of EICAR with HTTP 422 and stores nothing on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ts-git-lfs-scan-'))
    try {
      const scanner = createZavScanner({
        scanBuffer(bytes: Uint8Array) {
          const text = new TextDecoder().decode(bytes)
          return text.includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE')
            ? { verdict: 'infected', signature: 'Eicar-Test-Signature' }
            : { verdict: 'clean', signature: null }
        },
      })
      const objects = new ObjectStore(dir, { scanner })
      const serverOpts = {
        endpoint: 'http://localhost/info/lfs',
        objects,
        authorize: () => ({ read: true, write: true }),
      }

      const eicarOid = await hashObject(EICAR)
      const res = (await handleRequest(
        new Request(`http://localhost/info/lfs/objects/${eicarOid}`, {
          method: 'PUT',
          body: EICAR,
        }),
        serverOpts,
      ))!
      expect(res.status).toBe(422)
      const body = await res.json() as { message: string }
      expect(body.message).toContain('Eicar-Test-Signature')
      expect(await objects.has(eicarOid)).toBe(false)

      // Clean object is accepted with 200 and stored.
      const cleanOid = await hashObject(CLEAN)
      const okRes = (await handleRequest(
        new Request(`http://localhost/info/lfs/objects/${cleanOid}`, {
          method: 'PUT',
          body: CLEAN,
        }),
        serverOpts,
      ))!
      expect(okRes.status).toBe(200)
      expect(await objects.has(cleanOid)).toBe(true)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('caches scan verdicts by oid and invalidates on database version bump or explicit clear', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ts-git-lfs-cache-'))
    try {
      let scans = 0
      let dbVer = 1
      const cache = new VerdictCache(100)
      const scanner = createZavScanner(
        {
          scanBuffer(bytes: Uint8Array) {
            scans++
            const text = new TextDecoder().decode(bytes)
            return text.includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE')
              ? { verdict: 'infected', signature: 'Eicar-Test-Signature' }
              : { verdict: 'clean', signature: null }
          },
        },
        { dbVersion: () => dbVer },
      )
      const objects = new ObjectStore(dir, { scanner, verdictCache: cache })

      const eicarOid = await hashObject(EICAR)
      const r1 = await objects.write(EICAR, { oid: eicarOid })
      const r2 = await objects.write(EICAR, { oid: eicarOid })
      expect(r1.ok).toBe(false)
      expect(r2.ok).toBe(false)
      expect(scans).toBe(1) // second upload answered from OID cache

      const cleanOid = await hashObject(CLEAN)
      expect((await objects.write(CLEAN, { oid: cleanOid })).ok).toBe(true)
      expect((await objects.write(CLEAN, { oid: cleanOid })).ok).toBe(true)
      expect(scans).toBe(2)

      // Advancing database version invalidates cached verdicts and forces a rescan.
      dbVer = 2
      expect((await objects.write(EICAR, { oid: eicarOid })).ok).toBe(false)
      expect(scans).toBe(3)

      // Explicit invalidation also forces a rescan.
      objects.invalidateVerdictCache(eicarOid)
      expect((await objects.write(EICAR, { oid: eicarOid })).ok).toBe(false)
      expect(scans).toBe(4)
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
