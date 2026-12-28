import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { deriveRoleUrl, directUrlFor, isNeonUrl, isPooledNeonUrl, shouldUsePlainRolePasswords } from '../src/db/directUrl.js'

describe('Neon URL helpers', () => {
  const pooled = 'postgres://tracker_app:secret@ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'
  const direct = 'postgres://tracker_app:secret@ep-cool-rain-123456.us-east-2.aws.neon.tech/neondb?sslmode=require'
  const neonOwner = 'postgres://neondb_owner:ownerpass123@ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'
  const local = 'postgres://tracker_app:secret@localhost:5432/tracker'

  it('detects Neon and pooled Neon URLs', () => {
    assert.equal(isNeonUrl(pooled), true)
    assert.equal(isNeonUrl(direct), true)
    assert.equal(isNeonUrl(local), false)
    assert.equal(isNeonUrl(''), false)

    assert.equal(isPooledNeonUrl(pooled), true)
    assert.equal(isPooledNeonUrl(direct), false)
    assert.equal(isPooledNeonUrl(local), false)
  })

  it('strips -pooler from Neon hostnames when no explicit direct URL is given', () => {
    assert.equal(directUrlFor(pooled), direct)
    assert.equal(directUrlFor(direct), direct)
    assert.equal(directUrlFor(local), local)
    assert.equal(directUrlFor(pooled, 'postgres://custom:pw@db.example.com/app'), 'postgres://custom:pw@db.example.com/app')
  })

  it('derives distinct least-privilege role URLs from Neon owner URL when unset', () => {
    const appUrl = deriveRoleUrl('tracker_app', neonOwner, undefined, '')
    const workerUrl = deriveRoleUrl('tracker_worker', neonOwner, undefined, '')
    const appParsed = new URL(appUrl)
    const workerParsed = new URL(workerUrl)
    assert.equal(appParsed.username, 'tracker_app')
    assert.equal(workerParsed.username, 'tracker_worker')
    assert.equal(appParsed.hostname, 'ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech')
    assert.equal(appParsed.pathname, '/neondb')
    assert.equal(appParsed.search, '?sslmode=require')
    assert.notEqual(appParsed.password, 'ownerpass123')
    assert.notEqual(appParsed.password, workerParsed.password)
    assert.equal(appParsed.password.length, 64)
    // Explicit override always wins.
    assert.equal(deriveRoleUrl('tracker_app', neonOwner, pooled, ''), pooled)
    // Disabled by default on non-Neon URLs and when flag is 0.
    assert.equal(deriveRoleUrl('tracker_app', local, undefined, ''), '')
    assert.equal(deriveRoleUrl('tracker_app', neonOwner, undefined, '0'), '')
    assert.equal(new URL(deriveRoleUrl('tracker_app', local, undefined, '1')).username, 'tracker_app')
  })

  it('uses plain passwords for Neon by default and respects explicit override flag', () => {
    assert.equal(shouldUsePlainRolePasswords(pooled, ''), true)
    assert.equal(shouldUsePlainRolePasswords(direct, undefined), true)
    assert.equal(shouldUsePlainRolePasswords(local, ''), false)
    assert.equal(shouldUsePlainRolePasswords(local, '1'), true)
    assert.equal(shouldUsePlainRolePasswords(pooled, '0'), false)
  })
})
