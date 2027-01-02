import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_AVATAR_IMAGE_SIDE } from '@antumi/protocol'
import { AgentProfileStore } from './agent-profile-store'
import { AvatarImageStore } from './avatar-image-store'
import { gifBytes, pngBytes, webpBytes } from './image-fixtures'
import { SquadStore } from './squad-store'
import { TaskStore } from './task-store'

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

describe('uploaded avatars', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), 'antumi-avatars-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('keeps a picture once, under the hash of its bytes, and serves it as a data URL', () => {
    const dir = path.join(root, 'avatars')
    const store = new AvatarImageStore(dir)
    const data = base64(webpBytes(256, 256))
    const id = store.put(data)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(store.put(data)).toBe(id)
    expect(readdirSync(dir)).toEqual([id])
    expect(store.dataUrl(id)).toBe(`data:image/webp;base64,${data}`)
    expect(store.data(id)).toBe(data)
  })

  it('drops what a picture carries besides its pixels', () => {
    const store = new AvatarImageStore(path.join(root, 'avatars'))
    const id = store.put(base64(pngBytes(64, 64, [{ type: 'tEXt', data: 'Comment\0taken at home' }])))
    expect(Buffer.from(store.data(id)!, 'base64').includes('taken at home')).toBe(false)
  })

  it('refuses what is no still picture of an avatar\'s size', () => {
    const store = new AvatarImageStore(path.join(root, 'avatars'))
    for (const bytes of [Buffer.from('<svg/>'), gifBytes(64, 64), pngBytes(MAX_AVATAR_IMAGE_SIDE + 1, 64)]) {
      expect(() => store.put(base64(bytes))).toThrow(expect.objectContaining({ reason: 'avatar-image-invalid' }))
    }
  })

  it('reads nothing for an id that is not a hash, whatever file it would name', () => {
    const store = new AvatarImageStore(path.join(root, 'avatars'))
    store.put(base64(webpBytes(8, 8)))
    expect(store.dataUrl('../antumi.db')).toBeNull()
    expect(store.dataUrl('0'.repeat(64))).toBeNull()
  })

  it('stays on an agent and a team that are saved without naming it, until taken away', () => {
    const database = path.join(root, 'antumi.db')
    const tasks = new TaskStore(database)
    const profiles = new AgentProfileStore(database)
    const squads = new SquadStore(database)
    const avatarImage = 'a'.repeat(64)
    const fields = { name: 'Reviewer', agent: 'claude' as const }
    const profile = profiles.save({ ...fields, avatarImage })
    expect(profiles.save(fields, profile.id).avatarImage).toBe(avatarImage)
    expect(profiles.save({ ...fields, avatarImage: null }, profile.id).avatarImage).toBeNull()

    const team = {
      name: 'Team', leaderId: '11111111-1111-4111-8111-111111111111',
      members: [
        { id: '11111111-1111-4111-8111-111111111111', name: 'Lead', agent: 'claude' as const },
        { id: '22222222-2222-4222-8222-222222222222', name: 'Developer', agent: 'claude' as const }
      ]
    }
    const squad = squads.create({ ...team, avatarImage })
    expect(squads.update(squad.id, team).avatarImage).toBe(avatarImage)
    expect(squads.update(squad.id, { ...team, avatarImage: null }).avatarImage).toBeNull()
    squads.close(); profiles.close(); tasks.close()
  })

  it('removes a picture once nothing has it, but not one still waiting to be saved', () => {
    const dir = path.join(root, 'avatars')
    const before = new AvatarImageStore(dir)
    const shared = before.put(base64(webpBytes(16, 16)))
    const abandoned = before.put(base64(webpBytes(24, 24)))
    const store = new AvatarImageStore(dir)
    const replaced = store.put(base64(webpBytes(32, 32)))
    store.prune([shared, replaced])
    expect(readdirSync(dir).sort()).toEqual([shared, replaced].sort())
    expect(store.data(abandoned)).toBeNull()
    const draft = store.put(base64(webpBytes(48, 48)))
    store.prune([shared])
    expect(readdirSync(dir).sort()).toEqual([shared, draft].sort())
  })

  it('counts the pictures of every saved agent and team, archived or unreadable ones too', () => {
    const database = path.join(root, 'antumi.db')
    const tasks = new TaskStore(database)
    const profiles = new AgentProfileStore(database)
    const squads = new SquadStore(database)
    const profile = profiles.save({ name: 'Reviewer', agent: 'claude', avatarImage: 'a'.repeat(64) })
    profiles.save({ name: 'Plain', agent: 'claude' })
    profiles.archive(profile.id, true)
    const raw = new DatabaseSync(database)
    raw.prepare('INSERT INTO agent_profiles(id, data) VALUES (?, ?)').run('newer', JSON.stringify({ avatarImage: 'b'.repeat(64) }))
    raw.close()
    expect(profiles.pictures().sort()).toEqual(['a'.repeat(64), 'b'.repeat(64)])
    expect(squads.pictures()).toEqual([])
    squads.close(); profiles.close(); tasks.close()
  })
})
