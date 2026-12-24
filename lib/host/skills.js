/**
 * Bundled usage-guide skill for the bridge.
 *
 * The guide lives in `skills/dsh-sun-botbridge/SKILL.md` and is served through
 * DSH's skill registry (`ctx.skills.registerProvider`), the same shape the
 * trellis plugin uses.  Registration is a guarded probe: a host without a
 * skills service still loads the bridge (the guide is additive, not a
 * prerequisite for the bridge itself).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

export const SKILLS_ROOT = path.resolve(here, '..', '..', 'skills')
export const SKILL_NAME = 'dsh-sun-botbridge'
export const SKILL_PROVIDER_NAME = 'dsh-sun-botbridge'
const BUNDLED_SKILL_RANK = 600
const INVOCATION = Object.freeze({ modelInvocable: true, userInvocable: true })
const RESOURCE_BASE = Object.freeze({ kind: 'directory', path: SKILLS_ROOT.split(path.sep).join('/') })

export function skillPath() {
  return path.join(SKILLS_ROOT, SKILL_NAME, 'SKILL.md')
}

/** Minimal frontmatter reader (name + description are the only required fields). */
export function parseSkillFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(raw))
  if (!match) throw new Error('missing YAML frontmatter')
  let name
  let description
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^(name|description):[ \t]*(.*)$/.exec(line)
    if (!field) continue
    let value = field[2].trim()
    if (value.startsWith('"')) value = JSON.parse(value)
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1)
    if (field[1] === 'name') name = value
    else description = value
  }
  if (typeof name !== 'string' || name.length === 0) throw new Error('frontmatter missing name')
  if (typeof description !== 'string' || description.length === 0) throw new Error('frontmatter missing description')
  return { name, description, content: String(raw).slice(match[0].length).trim() }
}

/** @returns {{ name: string, description: string, content: string, path: string }} */
export function readBundledSkill() {
  const file = skillPath()
  const parsed = parseSkillFrontmatter(fs.readFileSync(file, 'utf8'))
  return { ...parsed, path: file }
}

export function createSkillProvider() {
  return {
    name: SKILL_PROVIDER_NAME,
    async list() {
      try {
        const read = readBundledSkill()
        return {
          complete: true,
          candidates: [{
            name: read.name,
            description: read.description,
            invocation: { ...INVOCATION },
            provider: SKILL_PROVIDER_NAME,
            source: 'bundled',
            rank: BUNDLED_SKILL_RANK,
            resourceBase: RESOURCE_BASE,
            locator: read.path,
          }],
        }
      } catch (error) {
        return { complete: false, candidates: [] }
      }
    },
    async get(candidate) {
      if (candidate?.name !== SKILL_NAME) return undefined
      try {
        const read = readBundledSkill()
        return {
          name: read.name,
          description: read.description,
          invocation: { ...INVOCATION },
          provider: SKILL_PROVIDER_NAME,
          source: 'bundled',
          resourceBase: RESOURCE_BASE,
          path: read.path,
          content: read.content,
        }
      } catch {
        return undefined
      }
    },
  }
}

/**
 * Register the bundled skill provider through the optional `skills` service.
 * Returns a disposer; a host without a skills service gets a no-op.
 */
export function registerBundledSkillProvider(ctx) {
  let skills
  try {
    skills = ctx?.reflect?.get ? ctx.reflect.get('skills', false) : ctx?.skills
  } catch {
    skills = undefined
  }
  if (skills === undefined || skills === null || typeof skills.registerProvider !== 'function') return () => {}
  return skills.registerProvider(() => createSkillProvider())
}
