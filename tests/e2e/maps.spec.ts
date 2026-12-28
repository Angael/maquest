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

async function drag(page: Page, from: [number, number], to: [number, number], modifier?: 'Alt' | 'Shift') {
  const a = await at(page, ...from)
  const b = await at(page, ...to)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  if (modifier) await page.keyboard.down(modifier)
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 })
  await page.mouse.move(b.x, b.y, { steps: 4 })
  await page.mouse.up()
  if (modifier) await page.keyboard.up(modifier)
}

test('a map node opens in the editor, draws rooms, measures and follows agent edits live', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await expect(page.getByRole('img', { name: 'Map' })).toBeVisible()
  await expect(page.locator('[data-map-viewport] [data-band="rooms"] path').first()).toBeAttached()

  // Carve a room, then build a pillar inside the other one.
  await page.keyboard.press('r')
  await drag(page, [12, 2], [17, 8])
  await expect.poll(() => project.readMap(mapId).objects.filter((o) => o.kind === 'room').length).toBe(2)
  await page.keyboard.press('w')
  await drag(page, [3, 4], [5, 6])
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
  // A diagonal drag that clips the cells beside it is still three cells, not six.
  await drag(page, [8.2, 6.8], [11.2, 9.8])
  await expect(page.getByText(/^15 ft · 3 cells$/)).toBeVisible()

  // Select tool: dragging a player token with fog on reveals what it saw.
  await page.keyboard.press('Escape')
  await page.keyboard.press('v')
  expect(project.readMap(mapId).fog.enabled).toBe(true)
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
  await expect(page.locator('[data-map-viewport] [data-band="rooms"] path').first()).toBeAttached()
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
  // Strokes of the same terrain are one patch.
  await expect.poll(() => JSON.stringify(project.readMap(mapId).objects.find((o) => o.kind === 'area')).length).toBeGreaterThan(600)
  expect(project.readMap(mapId).objects.filter((o) => o.kind === 'area')).toHaveLength(1)
  await page.keyboard.press('a')
  await drag(page, [14, 2], [14, 6])
  await expect.poll(() => project.readMap(mapId).objects.filter((o) => o.kind === 'area').length).toBe(2)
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
  await expect(page.locator('[data-map-viewport] [data-band="rooms"] path').first()).toBeAttached()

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

  // Eraser: takes things, never the space they stand in.
  project.editMap(mapId, [{ op: 'add', object: { kind: 'label', id: 'sign', x: 6, y: 6, text: 'Sign' } }])
  await expect(page.locator('[data-map-viewport] [data-id="sign"]')).toBeAttached()
  await page.keyboard.press('e')
  const sign = await at(page, 6, 5.9)
  await page.mouse.click(sign.x, sign.y)
  await expect.poll(() => project.readMap(mapId).objects.map((o) => o.id)).toEqual(['hall'])
  await page.mouse.click(sign.x, sign.y)
  await page.waitForTimeout(150)
  expect(project.readMap(mapId).objects).toHaveLength(1)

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
  project.editMap(mapId, [{ op: 'add', object: { kind: 'label', id: 'lost', x: 17, y: 12.6, text: 'Lost and found' } }])
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await expect(page.locator('[data-map-viewport] [data-band="rooms"] path').first()).toBeAttached()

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

  // Something outside the map can still be selected and dragged back in; space itself cannot be picked.
  await page.keyboard.press('v')
  await drag(page, [17, 12.6], [17, 9.6])
  await expect.poll(() => project.readMap(mapId).objects.find((o) => o.id === 'lost')?.y).toBeCloseTo(9.6, 1)
  const floor = await at(page, 6, 6)
  await page.mouse.click(floor.x, floor.y)
  await expect(page.locator('[data-map-selection]')).toHaveCount(0)

  // Play opens the map as the players see it: no building tools.
  await page.getByRole('navigation', { name: 'Views' }).getByRole('button', { name: 'Maps', exact: true }).click()
  await page.locator('[data-map-list]').getByRole('button', { name: /^Play/ }).click()
  await expect(page.getByRole('img', { name: 'Map' })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Mode' }).getByRole('button', { name: 'Players' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('toolbar', { name: 'Build' })).toHaveCount(0)
})

const doorOf = (project: { readMap: (id: string) => { objects: { kind: string }[] } }) =>
  project.readMap(mapId).objects.find((o) => o.kind === 'door') as { x: number; y: number; width: number; rotation: number; open: boolean } | undefined

test('a door fills a corridor, moves with the mouse, stretches by one end and has its switches around it', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await page.keyboard.press('r')
  // A corridor that only touches the hall joins it.
  await drag(page, [10, 5], [16, 7])
  await expect.poll(() => project.readMap(mapId).objects.length).toBe(1)
  await page.keyboard.press('d')
  const spot = await at(page, 13.1, 6.3)
  await page.mouse.click(spot.x, spot.y)
  await expect.poll(() => doorOf(project)).toMatchObject({ x: 13, y: 6, width: 1.75, rotation: 90 })

  const menu = page.locator('[data-radial-menu]')
  await menu.getByRole('button', { name: 'Double' }).click()
  await menu.getByRole('button', { name: /See-through/ }).click()
  // Opening changes nothing about where the buttons are.
  const places = () => menu.getByRole('button').evaluateAll((all) => all.map((b) => [b.getBoundingClientRect().x, b.getBoundingClientRect().y]))
  const before = await places()
  await menu.getByRole('button', { name: 'Open' }).click()
  await expect(menu.getByRole('button', { name: 'Close' })).toBeVisible()
  expect(await places()).toEqual(before)
  await expect.poll(() => doorOf(project)).toMatchObject({ variant: 'double', transparent: true, open: true })
  await page.keyboard.press('o')
  await expect.poll(() => doorOf(project)?.open).toBe(false)

  // Near the mouth of the corridor it snaps into the wall line of the hall.
  await page.keyboard.press('v')
  await drag(page, [13, 6], [10.3, 6.1])
  await expect.poll(() => doorOf(project)).toMatchObject({ x: 10, y: 6, width: 1.75, rotation: 90 })

  // One end moves, the other stays.
  const end = (await page.locator('[data-handle="door-b"]').boundingBox())!
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2)
  await page.mouse.down()
  const to = await at(page, 8, 7)
  await page.mouse.move(to.x, to.y, { steps: 6 })
  await page.mouse.up()
  await expect.poll(() => doorOf(project)!.width).toBeGreaterThan(2)
  const d = doorOf(project)!
  const rad = (d.rotation * Math.PI) / 180
  expect(d.x - (Math.cos(rad) * d.width) / 2).toBeCloseTo(10, 1)
  expect(d.y - (Math.sin(rad) * d.width) / 2).toBeCloseTo(5.125, 1)
})

test('undo and tool keys work while a checkbox, slider or saved field has focus', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await page.keyboard.press('d')
  const wall = await at(page, 6.5, 3)
  await page.mouse.click(wall.x, wall.y)
  await page.getByRole('checkbox', { name: 'Open' }).check()
  await expect.poll(() => doorOf(project)?.open).toBe(true)
  await page.keyboard.press('Control+z')
  await expect.poll(() => doorOf(project)?.open).toBe(false)
  await expect(page.getByRole('checkbox', { name: 'Open' })).not.toBeChecked()
  await page.keyboard.press('Control+Shift+z')
  await expect.poll(() => doorOf(project)?.open).toBe(true)
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+z')
  await expect.poll(() => doorOf(project)).toBeUndefined()
  // The brush size slider keeps focus, too.
  await page.keyboard.press('b')
  await page.getByLabel('Brush size').click()
  await page.keyboard.press('r')
  await expect(page.getByRole('button', { name: 'Carve space' })).toHaveAttribute('aria-pressed', 'true')
  // Two quick drawings and two quick undos end where they started.
  await drag(page, [12, 2], [14, 4])
  await drag(page, [16, 2], [18, 4])
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+z')
  await expect.poll(() => project.readMap(mapId).objects.length).toBe(1)
})

test('lamps and room zones light the map in percent, and the simulation turns off', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await expect(page.locator('[data-map-viewport] [data-light]')).toHaveCount(0)
  await page.keyboard.press('l')
  const lamp = await at(page, 14, 6)
  await page.mouse.click(lamp.x, lamp.y)
  await expect.poll(() => project.readMap(mapId).light).toEqual({ enabled: true, ambient: 15 })
  await expect(page.locator('[data-map-viewport] [data-light]')).toBeAttached()
  // A click with the zone tool takes the whole room.
  await page.getByRole('button', { name: 'Light zone' }).click()
  const inside = await at(page, 7, 7.5)
  await page.mouse.click(inside.x, inside.y)
  await expect.poll(() => project.readMap(mapId).objects.find((o) => o.kind === 'zone')).toMatchObject({ x: 6, y: 6, level: 60 })
  await page.getByRole('button', { name: 'Light and sight' }).click()
  const slider = page.getByRole('slider', { name: 'Ambient light' })
  await slider.focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => project.readMap(mapId).light.ambient).toBe(20)
  await page.keyboard.press('Control+z')
  await expect.poll(() => project.readMap(mapId).light.ambient).toBe(15)
  // How far characters see is one setting of the map.
  const far = page.getByRole('slider', { name: 'In light' })
  await far.focus()
  await page.keyboard.press('Home')
  await expect.poll(() => project.readMap(mapId).sight.range).toBe(1)
  await page.keyboard.press('End')
  await expect.poll(() => project.readMap(mapId).sight.range).toBeUndefined()
  await page.getByRole('switch', { name: 'Fog of war' }).click()
  await expect.poll(() => project.readMap(mapId).fog.enabled).toBe(false)
  await page.getByRole('switch', { name: 'Simulate light' }).click()
  await expect(page.locator('[data-map-viewport] [data-light]')).toHaveCount(0)
})

test('resizing follows graphics apps: Shift keeps proportions, Alt works from the center; walls are straight lines', async ({ desktop: { page, project } }) => {
  project.editMap(mapId, [
    { op: 'add', object: { kind: 'zone', id: 'z', x: 14, y: 6, shape: { type: 'rect', w: 4, h: 2 } } },
    { op: 'light', enabled: true },
  ])
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await page.keyboard.press('v')
  const badge = await at(page, 14, 6)
  await page.mouse.click(badge.x, badge.y)
  const zone = () => project.readMap(mapId).objects.find((o) => o.id === 'z')
  await drag(page, [16, 7], [18, 7.5], 'Shift')
  await expect.poll(zone).toMatchObject({ x: 15, y: 6.5, shape: { w: 6, h: 3 } })
  await drag(page, [18, 8], [17, 7], 'Alt')
  await expect.poll(zone).toMatchObject({ x: 15, y: 6.5, shape: { w: 4, h: 1 } })
  // Pressing Alt while drawing grows the shape from where it started.
  await page.keyboard.press('r')
  await drag(page, [14, 10], [16, 11], 'Alt')
  await expect.poll(() => project.readMap(mapId).objects.find((o) => o.id === 'room1')).toMatchObject({ x: 14, y: 10, shape: { w: 4, h: 2 } })
  // Dragging the wall tool makes one straight stretch, never a curve.
  await page.keyboard.press('f')
  await drag(page, [12, 1], [18, 2])
  await page.keyboard.press('Enter')
  const wall = () => project.readMap(mapId).objects.find((o) => o.kind === 'wall')
  await expect.poll(wall).toMatchObject({
    shape: {
      closed: false,
      points: [
        { x: 0, y: 0 },
        { x: 6, y: 1 },
      ],
    },
  })
  expect(JSON.stringify(wall())).not.toContain('"out"')
})

test('the map grows to the left and upwards with the drawing in place', async ({ desktop: { page, project } }) => {
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  const cell = (await at(page, 1, 0)).x - (await at(page, 0, 0)).x
  const pull = async (name: string, dx: number, dy: number) => {
    const box = (await page.getByRole('button', { name }).boundingBox())!
    await page.mouse.move(box.x + 8, box.y + 8)
    await page.mouse.down()
    await page.mouse.move(box.x + 8 + dx, box.y + 8 + dy, { steps: 5 })
    // The room stays where it was on the screen while the edge moves.
    await page.mouse.up()
  }
  await pull('Extend to the left', -3 * cell, 0)
  await expect.poll(() => project.readMap(mapId).grid.cols).toBe(23)
  expect(project.readMap(mapId).objects[0].x).toBe(9)
  await page.getByRole('button', { name: 'Extend upwards' }).focus()
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => project.readMap(mapId).grid.rows).toBe(13)
  expect(project.readMap(mapId).tokens[0]).toMatchObject({ x: 7.5, y: 6.5 })
})

test('players mode lists ready maps by name and lets characters use doors and lamps, nothing more', async ({ desktop: { page, project } }) => {
  project.editMap(mapId, [
    { op: 'add', object: { kind: 'door', id: 'door', x: 10, y: 6, rotation: 90, width: 2 } },
    { op: 'add', object: { kind: 'door', id: 'secret', x: 6, y: 3, width: 1, variant: 'secret' } },
    { op: 'add', object: { kind: 'light', id: 'torch', x: 8, y: 8 } },
    { op: 'light', enabled: true, ambient: 60 },
  ])
  const mode = page.getByRole('group', { name: 'Mode' })
  await mode.getByRole('button', { name: 'Players' }).click()
  await expect(page.getByText('No map is ready to play yet', { exact: false })).toBeVisible()
  await expect(page.locator('.react-flow')).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Views' })).toHaveCount(0)
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await mode.getByRole('button', { name: 'GM' }).click()
  await expect(page.locator('.react-flow__node').first()).toBeVisible()
  await page.getByRole('button', { name: 'Open map Old Mill' }).click()
  await page.getByRole('button', { name: 'Not ready' }).click()
  await expect.poll(() => project.readMap(mapId).ready).toBe(true)
  await page.getByRole('button', { name: 'All maps' }).click()
  await mode.getByRole('button', { name: 'Players' }).click()
  await page.locator('[data-play-list]').getByRole('button', { name: 'Old Mill' }).click()

  const menu = page.locator('[data-radial-menu]')
  const door = await at(page, 10, 6)
  await page.mouse.click(door.x, door.y)
  await expect(menu.getByRole('button')).toHaveText([/^Open/, /^Break/])
  await page.keyboard.press('Delete')
  await menu.getByRole('button', { name: 'Open' }).click()
  await expect.poll(() => doorOf(project)?.open).toBe(true)
  const lamp = await at(page, 8, 8)
  await page.mouse.click(lamp.x, lamp.y)
  await expect(menu.getByRole('button')).toHaveText([/^Put out/])
  await page.keyboard.press('o')
  await expect.poll(() => project.readMap(mapId).objects.find((o) => o.id === 'torch')).toMatchObject({ off: true })
  // A secret door gives nothing away, and what players use never moves.
  const secret = await at(page, 6, 3)
  await page.mouse.click(secret.x, secret.y)
  await expect(menu).toHaveCount(0)
  await drag(page, [10, 6], [14, 8])
  expect(doorOf(project)).toMatchObject({ x: 10, y: 6 })
})

test('a project opens straight in the players mode from the start screen', async ({ desktop: { page, project } }) => {
  project.editMap(mapId, [{ op: 'ready', ready: true }])
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Close project' }).click()
  await page.getByRole('button', { name: 'Play Playwright fixture' }).click()
  await expect(page.locator('[data-play-list]').getByRole('button', { name: 'Old Mill' })).toBeVisible()
  await page.getByRole('button', { name: 'Close project' }).click()
  await expect(page.getByRole('heading', { name: 'What are we playing?' })).toBeVisible()
  await expect(page.getByPlaceholder('Project name…')).toHaveCount(0)
  await page.getByRole('group', { name: 'Mode' }).getByRole('button', { name: 'GM' }).click()
  await expect(page.getByPlaceholder('Project name…')).toBeVisible()
})
