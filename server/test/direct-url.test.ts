import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { directUrlFor, isNeonUrl, isPooledNeonUrl, shouldUsePlainRolePasswords } from '../src/db/directUrl.js'

describe('Neon URL helpers', () => {
  const pooled = 'postgres://tracker_app:secret@ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require'
  const direct = 'postgres://tracker_app:secret@ep-cool-rain-123456.us-east-2.aws.neon.tech/neondb?sslmode=require'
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

  it('uses plain passwords for Neon by default and respects explicit override flag', () => {
    assert.equal(shouldUsePlainRolePasswords(pooled, ''), true)
    assert.equal(shouldUsePlainRolePasswords(direct, undefined), true)
    assert.equal(shouldUsePlainRolePasswords(local, ''), false)
    assert.equal(shouldUsePlainRolePasswords(local, '1'), true)
    assert.equal(shouldUsePlainRolePasswords(pooled, '0'), false)
  })
})
