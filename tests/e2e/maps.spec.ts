import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

let mapId = ''

test.use({
  prepare: {
    run: (project) => {
      const map = project.createNode({ type: 'map', title: 'Old Mill' })
      mapId = map.id
      project.setLayout({ [map.id]: { x: 100, y: 400 } })
      project.editMap(map.id, [
        { op: 'grid', set: { cols: 20, rows: 12 } },
        { op: 'add', object: { kind: 'room', id: 'hall', x: 6, y: 6, shape: { type: 'rect', w: 8, h: 6 } } },
        { op: 'token', id: 'aria', set: { name: 'Aria', x: 4.5, y: 5.5, player: true } },
      ])
    },
  },
})

/** Screen position of a map point (cells), from the map frame's on-screen box. */
async function at(page: Page, x: number, y: number) {
  const frame = page.locator('[data-map-viewport] svg > g > rect').first()
  const box = (await frame.boundingBox())!
  return { x: box.x + (x / 20) * box.width, y: box.y + (y / 12) * box.height }
}

async function drag(page: Page, from: [number, number], to: [number, number], modifiers: { alt?: boolean } = {}) {
  const a = await at(page, ...from)
  const b = await at(page, ...to)
  if (modifiers.alt) await page.keyboard.down('Alt')
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 })
  await page.mouse.move(b.x, b.y, { steps: 4 })
  await page.mouse.up()
  if (modifiers.alt) await page.keyboard.up('Alt')
}

test('a map node opens in the editor, draws rooms, measures and follows agent edits live', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await expect(page.getByRole('img', { name: 'Map' })).toBeVisible()
  await expect(page.locator('[data-map-viewport] [data-id="hall"]')).toBeAttached()

  // Room tool: drag a rectangle, Alt-drag cuts a hole.
  await page.keyboard.press('r')
  await drag(page, [12, 2], [17, 8])
  await expect.poll(() => project.readMap(mapId).objects.filter((o) => o.kind === 'room').length).toBe(2)
  await drag(page, [3, 4], [5, 6], { alt: true })
  await expect
    .poll(() => project.readMap(mapId).objects.find((o) => o.id === 'hall'))
    .toMatchObject({ op: 'add', shape: { type: 'path', holes: [expect.any(Array)] } })
  expect(project.readMap(mapId).objects).toHaveLength(2)
  const room = project.readMap(mapId).objects.find((o) => o.id === 'room1')!
  expect(room.kind === 'room' && room.shape).toEqual({ type: 'rect', w: 5, h: 6 })

  // Ruler over cells: three cells right is 15 ft.
  await page.keyboard.press('m')
  await drag(page, [8.5, 9.5], [11.5, 9.5])
  await expect(page.getByText(/^15 ft · 3 cells$/)).toBeVisible()

  // Select tool: dragging a player token with fog on reveals what it saw.
  await page.keyboard.press('Escape')
  await page.keyboard.press('v')
  await page.getByRole('button', { name: /Fog of war off/ }).click()
  await expect.poll(() => project.readMap(mapId).fog.enabled).toBe(true)
  await drag(page, [4.5, 5.5], [7.5, 5.5])
  await expect.poll(() => project.readMap(mapId).tokens[0].x).toBe(7.5)
  expect(project.readMap(mapId).fog.explored.length).toBeGreaterThan(0)

  // An agent edit shows up without reopening anything.
  project.editMap(mapId, [{ op: 'add', object: { kind: 'label', id: 'sign', x: 10, y: 1, text: 'North gate' } }])
  await expect(page.locator('[data-map-viewport] [data-id="sign"]')).toHaveText('North gate')

  // Undo goes back through the map history.
  const before = project.readMap(mapId).objects.length
  await page.locator('[data-map-viewport] [data-id="sign"]').click()
  await page.keyboard.press('Delete')
  await expect.poll(() => project.readMap(mapId).objects.length).toBe(before - 1)
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-map-viewport] [data-id="sign"]')).toBeAttached()
})

test('layers in one group swap, like a town before and after a battle', async ({ desktop: { page, project } }) => {
  project.editMap(mapId, [
    { op: 'layer', name: 'Before', group: 'battle' },
    { op: 'layer', name: 'After', group: 'battle', visible: false },
    { op: 'add', object: { kind: 'label', id: 'calm', x: 3, y: 1, text: 'Market', layers: ['layer1'] } },
    { op: 'add', object: { kind: 'label', id: 'ruin', x: 3, y: 1, text: 'Ruins', layers: ['layer2'] } },
  ])
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await expect(page.locator('[data-map-viewport] [data-id="calm"]')).toBeAttached()
  await expect(page.locator('[data-map-viewport] [data-id="ruin"]')).toHaveCount(0)
  await page.getByRole('button', { name: /^Layers/ }).click()
  await page.getByRole('group', { name: 'Swap battle' }).getByRole('button', { name: 'After' }).click()
  await expect(page.locator('[data-map-viewport] [data-id="ruin"]')).toBeAttached()
  await expect(page.locator('[data-map-viewport] [data-id="calm"]')).toHaveCount(0)
  await expect.poll(() => project.readMap(mapId).layers.map((l) => l.visible)).toEqual([false, true])
})

test('the Maps view creates outdoor maps inside a single Maps view', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Maps', exact: true }).click()
  await page.locator('[data-map-list]').getByRole('button', { name: 'New map', exact: true }).click()
  await page.getByRole('button', { name: /Outdoors/ }).click()
  await expect(page.getByRole('button', { name: 'Build solid walls' })).toHaveAttribute('aria-pressed', 'true')
  const created = project.listNodes({ type: 'map' }).find((n) => n.id !== mapId)!
  expect(project.readMap(created.id).environment).toBe('outdoors')
  await drag(page, [4, 3], [8, 7])
  await expect.poll(() => project.readMap(created.id).objects.length).toBe(1)
  const nav = page.getByRole('navigation', { name: 'Views' })
  await expect(nav.getByRole('button', { name: 'Maps', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(nav.getByText(created.title)).toHaveCount(0)
  await page.getByRole('region', { name: 'Maps' }).getByRole('button', { name: 'Old Mill' }).click()
  await expect(page.locator('[data-map-viewport] [data-id="hall"]')).toBeAttached()
})

test('stencil rotates before applying, terrain is brushed and erased, grid drags rescale the drawing', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await page.keyboard.press('w')
  await page.getByRole('button', { name: 'Stencil' }).click()
  await drag(page, [3, 5], [9, 7])
  const handle = page.locator('[data-stamp-rotate]')
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  const dest = await at(page, 8, 4)
  await page.mouse.move(dest.x, dest.y, { steps: 5 })
  await page.mouse.up()
  await expect(page.getByText(/45°/)).toBeVisible()
  expect(project.readMap(mapId).objects[0]).toMatchObject({ shape: { type: 'rect' } })
  await page.keyboard.press('Enter')
  await expect.poll(() => project.readMap(mapId).objects[0]).toMatchObject({ shape: { type: 'path' } })
  await page.keyboard.press('b')
  await page.getByRole('button', { name: 'Paint texture' }).click()
  await page.getByRole('button', { name: /^water$/i }).click()
  const a = await at(page, 11, 4),
    b = await at(page, 17, 4)
  await page.mouse.click(a.x, a.y)
  await page.keyboard.down('Shift')
  await page.mouse.move(b.x, b.y)
  await expect(page.locator('[data-brush-guide]')).toBeAttached()
  await page.mouse.click(b.x, b.y)
  await page.keyboard.up('Shift')
  await expect.poll(() => project.readMap(mapId).objects.filter((o) => o.kind === 'area').length).toBe(2)
  await page.keyboard.press('a')
  await drag(page, [14, 2], [14, 6])
  await expect.poll(() => project.readMap(mapId).objects.filter((o) => o.kind === 'area').length).toBe(3)
  await page.getByRole('button', { name: 'Ink-saving patterns' }).click()
  await expect.poll(() => project.readMap(mapId).ink).toBe(true)

  const edge = (await page.getByRole('button', { name: 'Grid density' }).boundingBox())!
  await page.mouse.move(edge.x + 10, edge.y + 10)
  await page.mouse.down()
  await page.mouse.move(edge.x + 50, edge.y + 10, { steps: 4 })
  await page.mouse.up()
  await expect.poll(() => project.readMap(mapId).grid.cols).toBe(25)
  expect(project.readMap(mapId).tokens[0].x).toBe(5.625)
})

test('indoor creation starts with carving, the pen leaves walls alone and the right edge resizes', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Maps', exact: true }).click()
  await page.locator('[data-map-list]').getByRole('button', { name: 'New map', exact: true }).click()
  await page.getByRole('button', { name: /Indoors/ }).click()
  await expect(page.getByRole('button', { name: 'Carve space' })).toHaveAttribute('aria-pressed', 'true')
  const id = project.listNodes({ type: 'map' }).find((n) => n.id !== mapId)!.id
  await drag(page, [4, 3], [8, 7])
  await page.keyboard.press('p')
  await drag(page, [5, 4], [7, 6])
  await expect.poll(() => project.readMap(id).objects.map((o) => o.kind)).toEqual(['room', 'path'])
  const edge = (await page.getByRole('button', { name: 'Map width' }).boundingBox())!
  const cell = (await at(page, 2, 0)).x - (await at(page, 0, 0)).x
  await page.mouse.move(edge.x + 5, edge.y + 5)
  await page.mouse.down()
  await page.mouse.move(edge.x + 5 + cell, edge.y + 5, { steps: 4 })
  await page.mouse.up()
  await expect.poll(() => project.readMap(id).grid.cols).toBe(33)
  expect(project.readMap(id).grid.rows).toBe(20)
})

test('right click cancels a line, the eraser deletes, handles and fields resize tokens', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await expect(page.locator('[data-map-viewport] [data-id="hall"]')).toBeAttached()

  // Wall tool: two points, then a right click drops the line.
  await page.keyboard.press('f')
  for (const [x, y] of [
    [2, 2],
    [5, 2],
  ]) {
    const p = await at(page, x, y)
    await page.mouse.click(p.x, p.y)
  }
  const right = await at(page, 8, 2)
  await page.mouse.click(right.x, right.y, { button: 'right' })
  await page.keyboard.press('Enter')
  await page.waitForTimeout(200)
  expect(project.readMap(mapId).objects.some((o) => o.kind === 'wall')).toBe(false)

  // Eraser: a stroke that starts on a room may erase it.
  await page.keyboard.press('e')
  const room = await at(page, 6, 6)
  await page.mouse.click(room.x, room.y)
  await expect.poll(() => project.readMap(mapId).objects.some((o) => o.id === 'hall')).toBe(false)

  // Token: the corner handle resizes it, the size field steps from its value.
  await page.keyboard.press('v')
  const token = await at(page, 4.5, 5.5)
  await page.mouse.click(token.x, token.y)
  const handle = page.locator('[data-handle="radius-size"]')
  await expect(handle).toBeVisible()
  const box = (await handle.boundingBox())!
  const to = await at(page, 5.5, 6.5)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => project.readMap(mapId).tokens[0].size).toBe(2)
  const size = page.locator('[data-map-selection]').getByRole('textbox', { name: 'Size' })
  await expect(size).toHaveValue('2')
  await size.focus()
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => project.readMap(mapId).tokens[0].size).toBe(2.5)
  await expect(size).toBeFocused()
})

test('joined spaces, token kinds, Play, and grabbing things outside the map', async ({ desktop: { page, project } }) => {
  project.editMap(mapId, [{ op: 'add', object: { kind: 'room', id: 'lost', x: 17, y: 12.6, shape: { type: 'rect', w: 2, h: 1 } } }])
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await expect(page.locator('[data-map-viewport] [data-id="hall"]')).toBeAttached()

  await page.keyboard.press('r')
  await drag(page, [9, 4], [12, 7])
  await expect.poll(() => project.readMap(mapId).objects.find((o) => o.id === 'hall')).toMatchObject({ shape: { type: 'path' } })

  // Token buttons place a player character, an enemy and an NPC.
  for (const [key, x] of [
    ['k', 1.5],
    ['x', 2.5],
    ['n', 3.5],
  ] as const) {
    await page.keyboard.press(key)
    const p = await at(page, x, 10.5)
    await page.mouse.click(p.x, p.y)
  }
  await expect
    .poll(() => project.readMap(mapId).tokens.map((t) => [t.name, t.player]))
    .toEqual([
      ['Aria', true],
      ['Player 1', true],
      ['Enemy 1', false],
      ['NPC 1', false],
    ])
  await expect(page.locator('[data-map-tokens]').getByRole('button', { name: 'Enemy 1', exact: true })).toBeVisible()

  // A right press while dragging the brush drops the stroke.
  await page.keyboard.press('b')
  const a = await at(page, 2, 10)
  const b = await at(page, 8, 11)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: 5 })
  await page.mouse.down({ button: 'right' })
  await page.mouse.up({ button: 'right' })
  await page.mouse.up()
  await page.waitForTimeout(200)
  expect(project.readMap(mapId).objects.some((o) => o.kind === 'path')).toBe(false)

  // Something outside the map can still be selected and dragged back in.
  await page.keyboard.press('v')
  await drag(page, [17, 12.6], [17, 9.6])
  await expect.poll(() => project.readMap(mapId).objects.find((o) => o.id === 'lost')?.y).toBe(9.6)

  // Play opens the map as the players see it: no building tools.
  await page.getByRole('navigation', { name: 'Views' }).getByRole('button', { name: 'Maps', exact: true }).click()
  await page.getByRole('button', { name: /^Play/ }).click()
  await expect(page.getByRole('img', { name: 'Map' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'View as' }).getByRole('button', { name: 'Players' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('toolbar', { name: 'Build' })).toHaveCount(0)
})
