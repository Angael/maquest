import { diff3Merge } from 'node-diff3'
import { parseFrontmatter, stringifyFrontmatter } from '../frontmatter'

/**
 * Three-way merges for sync: `base` is the last version both computers agreed on, `ours` this computer's, `theirs`
 * the other computer's. Each returns the merged content, or null when both sides changed the same thing differently.
 */

/** Files merged as text (anything else is binary and only ever picked whole). */
const TEXT = /\.(md|markdown|txt|json|ya?ml|csv|toml|svg|html|css)$/i
export const isTextPath = (rel: string) => TEXT.test(rel)
const isJsonPath = (rel: string) => /\.json$/i.test(rel)
const isMarkdownPath = (rel: string) => /\.(md|markdown)$/i.test(rel)

class Conflict extends Error {}

type Json = unknown
const isObject = (v: Json): v is Record<string, Json> => !!v && typeof v === 'object' && !Array.isArray(v)
const hasIds = (v: Json): v is { id: string }[] => Array.isArray(v) && v.every((x) => isObject(x) && typeof x.id === 'string')

function same(a: Json, b: Json): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]))
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && same(a[k], b[k]))
  }
  return false
}

/** Decides a leaf both sides changed: which side's value to take instead of failing. */
export type Prefer = (keys: string[], ours: Json, theirs: Json) => 'ours' | 'theirs' | undefined

/** Places ids that only `theirs` has right after the item that precedes them there. */
function order(ours: string[], theirs: string[], keep: Set<string>): string[] {
  const out = ours.filter((id) => keep.has(id))
  theirs.forEach((id, i) => {
    if (!keep.has(id) || out.includes(id)) return
    const before = theirs.slice(0, i).findLast((p) => out.includes(p))
    out.splice(before === undefined ? 0 : out.indexOf(before) + 1, 0, id)
  })
  return out
}

function mergeValue(base: Json, ours: Json, theirs: Json, prefer: Prefer, keys: string[]): Json {
  if (same(ours, theirs)) return ours
  if (same(base, ours)) return theirs
  if (same(base, theirs)) return ours
  if (isObject(ours) && isObject(theirs) && (base === undefined || isObject(base))) {
    const b = base ?? {}
    const out: Record<string, Json> = {}
    for (const k of order(Object.keys(ours), Object.keys(theirs), new Set([...Object.keys(ours), ...Object.keys(theirs)]))) {
      const v = mergeValue(b[k], ours[k], theirs[k], prefer, [...keys, k])
      if (v !== undefined) out[k] = v
    }
    return out
  }
  if (hasIds(ours) && hasIds(theirs) && (base === undefined || hasIds(base))) {
    const by = (list: { id: string }[]) => new Map(list.map((x) => [x.id, x as Json]))
    const [b, o, t] = [by(base ?? []), by(ours), by(theirs)]
    const merged = new Map<string, Json>()
    for (const id of new Set([...o.keys(), ...t.keys()])) {
      // A deleted item stays deleted unless the other side edited it: the edit wins.
      const v = o.has(id) && t.has(id) ? mergeValue(b.get(id), o.get(id), t.get(id), prefer, [...keys, id]) : (o.get(id) ?? t.get(id))
      if (!(o.has(id) && t.has(id)) && b.has(id) && same(b.get(id), v)) continue
      merged.set(id, v)
    }
    return order([...o.keys()], [...t.keys()], new Set(merged.keys())).map((id) => merged.get(id))
  }
  if (
    Array.isArray(ours) &&
    Array.isArray(theirs) &&
    (base === undefined || Array.isArray(base)) &&
    [...ours, ...theirs].every((x) => !isObject(x) && !Array.isArray(x))
  ) {
    // Lists of plain values (tags, ids on a board) merge like sets: each side's additions and removals apply.
    const b = base ?? []
    const removed = new Set([...b.filter((x) => !ours.includes(x)), ...b.filter((x) => !theirs.includes(x))])
    const out = ours.filter((x) => !removed.has(x))
    for (const x of theirs) if (!out.includes(x) && !removed.has(x)) out.push(x)
    return out
  }
  const pick = prefer(keys, ours, theirs)
  if (pick === 'ours') return ours
  if (pick === 'theirs') return theirs
  throw new Conflict(keys.join('.'))
}

/** Board positions and sizes on both sides are not worth asking about: this computer's win. */
const preferLayout: Prefer = (keys) =>
  keys.some((k) => k === 'layout' || k === 'viewport') || ['x', 'y', 'width', 'height'].includes(keys.at(-1) ?? '') ? 'ours' : undefined
const never: Prefer = () => undefined
/** Every save stamps `updated`; when both computers saved, the later stamp stands. */
const laterUpdate: Prefer = (keys, ours, theirs) =>
  keys.length === 1 && keys[0] === 'updated' && typeof ours === 'string' && typeof theirs === 'string' ? (ours >= theirs ? 'ours' : 'theirs') : undefined
/** The frontmatter block of a markdown text, if any. */
const frontmatterOf = (s: string) => /^---\r?\n[\s\S]*?\r?\n---/.exec(s)?.[0]
/** The `updated:` line of a frontmatter block. */
const UPDATED = /^updated:.*$/m

/**
 * Gives base and theirs this computer's `updated` stamp, so a conflict shown to a person or an agent is only about
 * what they wrote. Merging resolves the stamp on its own.
 */
export function alignStamps(base: string, ours: string, theirs: string): [string, string, string] {
  const head = frontmatterOf(ours)
  const stamp = head && UPDATED.exec(head)?.[0]
  if (!stamp) return [base, ours, theirs]
  const align = (s: string) => {
    const h = frontmatterOf(s)
    return h && UPDATED.test(h) ? h.replace(UPDATED, stamp) + s.slice(h.length) : s
  }
  return [align(base), ours, align(theirs)]
}

export function mergeJson(base: Json, ours: Json, theirs: Json, prefer: Prefer = never): { ok: true; value: Json } | { ok: false } {
  try {
    return { ok: true, value: mergeValue(base, ours, theirs, prefer, []) }
  } catch (error) {
    if (error instanceof Conflict) return { ok: false }
    throw error
  }
}

const lines = (s: string) => s.split('\n')

/** Line-based three-way merge; null when both sides changed overlapping lines differently. */
export function mergeText(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours
  if (base === ours) return theirs
  if (base === theirs) return ours
  const out: string[] = []
  for (const block of diff3Merge(lines(ours), lines(base), lines(theirs))) {
    if (block.conflict) return null
    out.push(...(block.ok ?? []))
  }
  return out.join('\n')
}

/** The text with conflict markers around the parts both sides changed, for an agent to resolve. */
export function conflictText(base: string, ours: string, theirs: string): string {
  ;[base, ours, theirs] = alignStamps(base, ours, theirs)
  const out: string[] = []
  for (const block of diff3Merge(lines(ours), lines(base), lines(theirs))) {
    if (!block.conflict) out.push(...(block.ok ?? []))
    else
      out.push(
        '<<<<<<< this computer',
        ...block.conflict.a,
        '||||||| last synced',
        ...block.conflict.o,
        '=======',
        ...block.conflict.b,
        '>>>>>>> other computer',
      )
  }
  return out.join('\n')
}

/** Just the parts both sides changed, each side's lines joined, for showing a conflict to a person. */
export function conflictHunks(base: string, ours: string, theirs: string): { mine: string; theirs: string }[] {
  ;[base, ours, theirs] = alignStamps(base, ours, theirs)
  return diff3Merge(lines(ours), lines(base), lines(theirs)).flatMap((b) =>
    b.conflict ? [{ mine: b.conflict.a.join('\n'), theirs: b.conflict.b.join('\n') }] : [],
  )
}

function parseJson(text: string): { ok: true; value: Json } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as Json }
  } catch {
    return { ok: false }
  }
}

const hasFm = (s: string) => /^---\r?\n/.test(s)

function mergeMarkdown(base: string, ours: string, theirs: string): string | null {
  if (![base, ours, theirs].some(hasFm)) return mergeText(base, ours, theirs)
  const [b, o, t] = [base, ours, theirs].map((s) => parseFrontmatter(s))
  const data = mergeJson(b.data, o.data, t.data, laterUpdate)
  const body = mergeText(b.body, o.body, t.body)
  if (!data.ok || body === null) return null
  // Keep this computer's frontmatter text as written when the metadata didn't change.
  if (same(data.value, o.data)) return ours.slice(0, ours.length - o.body.length) + body
  return stringifyFrontmatter(data.value as Record<string, unknown>, body)
}

/**
 * Merges one file. `base` is undefined when the file is new on both sides (or its last synced copy is gone).
 * Returns null for a conflict, binary files included.
 */
export function mergeFile(rel: string, base: Uint8Array | undefined, ours: Uint8Array, theirs: Uint8Array): Uint8Array | null {
  if (!isTextPath(rel)) return null
  const dec = new TextDecoder()
  const [b, o, t] = [base ? dec.decode(base) : '', dec.decode(ours), dec.decode(theirs)]
  let merged: string | null
  if (isJsonPath(rel)) {
    const [pb, po, pt] = [base ? parseJson(b) : ({ ok: true, value: undefined } as const), parseJson(o), parseJson(t)]
    if (pb.ok && po.ok && pt.ok) {
      const r = mergeJson(pb.value, po.value, pt.value, rel === 'graph.json' ? preferLayout : never)
      merged = r.ok ? JSON.stringify(r.value, null, 2) + '\n' : null
    } else merged = mergeText(b, o, t)
  } else if (isMarkdownPath(rel)) merged = mergeMarkdown(b, o, t)
  else merged = mergeText(b, o, t)
  return merged === null ? null : new TextEncoder().encode(merged)
}

/** Both versions of a markdown file in one: this computer's, then the other computer's body under a heading. */
export function combineMarkdown(ours: string, theirs: string): string {
  const t = parseFrontmatter(theirs)
  return `${ours.trimEnd()}\n\n---\n\n# From the other computer\n\n${t.body.trim()}\n`
}
