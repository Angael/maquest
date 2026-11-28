import { test, expect } from './fixtures'

test('group selection, drag contents, rename, recolor and ungroup persist to disk', async ({ desktop }) => {
  const { page, project, ids } = desktop
  const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`)
  await card(ids[0]).click()
  await expect(card(ids[0])).toHaveClass(/selected/)
  await page.keyboard.press('ControlOrMeta+a')
  await expect(card(ids[0])).toHaveClass(/selected/)
  await expect(card(ids[1])).toHaveClass(/selected/)
  await page.keyboard.press('ControlOrMeta+g')
  await expect.poll(() => project.board().groups[0]?.nodes.toSorted()).toEqual(ids.toSorted())
  const group = project.board().groups[0]
  const header = page.locator(`.react-flow__node[data-id="group:${group.id}"] .group-handle`)
  await expect(header).toBeVisible()
  const before = project.board()
  const box = await header.boundingBox()
  if (!box) throw new Error('Group header has no bounds')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 60, { steps: 12 })
  await page.mouse.up()
  await expect.poll(() => project.board().groups[0].x).not.toBe(group.x)
  const moved = project.board()
  const dx = moved.groups[0].x - group.x
  const dy = moved.groups[0].y - group.y
  for (const id of ids) {
    expect(moved.layout[id].x - before.layout[id].x).toBeCloseTo(dx)
    expect(moved.layout[id].y - before.layout[id].y).toBeCloseTo(dy)
  }
  await header.dblclick()
  await page.getByRole('textbox', { name: 'Group name' }).fill('Tavern')
  await page.getByRole('textbox', { name: 'Group name' }).press('Enter')
  await expect.poll(() => project.board().groups[0].title).toBe('Tavern')
  await page.getByRole('button', { name: 'Color emerald', exact: true }).click()
  await expect.poll(() => project.board().groups[0].color).toBe('emerald')
  await page.getByRole('button', { name: 'Ungroup Tavern', exact: true }).click()
  await expect.poll(() => project.board().groups).toEqual([])
  for (const id of ids) {
    await expect(card(id)).toBeVisible()
    expect(project.board().layout[id]).toEqual(moved.layout[id])
  }
})

test('external file edits appear on the canvas', async ({ desktop }) => {
  const { page, project, ids } = desktop
  project.updateNode(ids[0], { title: 'Renamed externally' })
  await expect(page.locator(`.react-flow__node[data-id="${ids[0]}"]`)).toContainText('Renamed externally')
})

test('canvas display controls switch modes and retain display preferences', async ({ desktop }) => {
  const { page } = desktop
  const open = () => page.getByRole('button', { name: /^View:/ }).click()
  const view = page.getByRole('group', { name: 'Graph view mode' })
  const labels = page.getByRole('group', { name: 'When to show line names' })
  const references = page.getByRole('group', { name: 'How to show references' })
  await open()
  await view.getByRole('button', { name: 'World', exact: true }).click()
  await expect(view.getByRole('button', { name: 'World', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'View: World' })).toBeVisible()
  // Hiding a single type makes a custom view with a reset chip.
  await page.getByRole('button', { name: /^Cards.*\d/ }).click()
  await page.getByRole('button', { name: 'Notes', exact: true, pressed: true }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'View: Custom' })).toBeVisible()
  await page.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(page.getByRole('button', { name: 'View: Everything' })).toBeVisible()
  await open()
  await labels.getByRole('button', { name: 'Always', exact: true }).click()
  await references.getByRole('button', { name: 'Lines', exact: true }).click()
  await page.reload()
  await open()
  await expect(labels.getByRole('button', { name: 'Always', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(references.getByRole('button', { name: 'Lines', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await labels.getByRole('button', { name: 'On hover', exact: true }).click()
  await references.getByRole('button', { name: 'Chips', exact: true }).click()
  await expect(labels.getByRole('button', { name: 'On hover', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(references.getByRole('button', { name: 'Chips', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

test('the minimap is hidden by default and its toggle is remembered', async ({ desktop }) => {
  const { page } = desktop
  await expect(page.locator('.react-flow__minimap')).toHaveCount(0)
  await page.getByRole('button', { name: 'Minimap', exact: true }).click()
  await expect(page.locator('.react-flow__minimap')).toBeVisible()
  await page.reload()
  await expect(page.locator('.react-flow__minimap')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Minimap', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

test('boards are independent: remove keeps the entity, paste places a reference, duplicate copies', async ({ desktop }) => {
  const { page, project, ids } = desktop
  const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`)
  const main = project.board().id
  // Copy a reference, switch to a new board and paste it there.
  await card(ids[0]).click()
  await page.keyboard.press('ControlOrMeta+c')
  await page.getByRole('button', { name: 'New board', exact: true }).click()
  await page.getByRole('textbox', { name: 'New board name' }).fill('Arc')
  await page.getByRole('textbox', { name: 'New board name' }).press('Enter')
  await expect(page.getByRole('tab', { name: 'Arc' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.react-flow__node')).toHaveCount(0)
  const pane = page.locator('.react-flow__pane')
  await pane.click({ button: 'right', position: { x: 300, y: 300 } })
  await page.getByRole('menuitem', { name: /Paste reference/ }).click()
  await expect(card(ids[0])).toBeVisible()
  expect(project.listNodes()).toHaveLength(2)
  expect(project.board('arc').nodes).toEqual([ids[0]])
  // Adding a node here does not add it to the first board.
  await pane.click({ button: 'right', position: { x: 120, y: 600 } })
  await page.getByRole('menuitem', { name: 'Character' }).click()
  await expect.poll(() => project.listNodes().length).toBe(3)
  const created = project.listNodes().find((n) => n.type === 'character')!.id
  expect(project.board(main).nodes).not.toContain(created)
  // Removing from this board keeps the entity and its place on the first board.
  await card(ids[0]).click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Remove from board/ }).click()
  await expect.poll(() => project.board('arc').nodes).not.toContain(ids[0])
  expect(project.getNode(ids[0])).not.toBeNull()
  expect(project.board(main).nodes).toContain(ids[0])
  // Duplicate creates a new entity.
  await card(created).click({ button: 'right' })
  // Right-clicking a card opens its menu without selecting or focusing it.
  await expect(card(created)).not.toHaveClass(/selected/)
  await expect(card(created)).not.toBeFocused()
  await page.getByRole('menuitem', { name: /Duplicate/ }).click()
  await expect.poll(() => project.listNodes().length).toBe(4)
  expect(project.board('arc').nodes).toHaveLength(2)
  // Copy and paste on the same board adds a second card for the same entity.
  await card(created).click()
  await page.keyboard.press('ControlOrMeta+c')
  await page.keyboard.press('ControlOrMeta+v')
  await expect(card(`${created}~2`)).toBeVisible()
  expect(project.listNodes()).toHaveLength(4)
  // Delete on the canvas removes only that card.
  await page.keyboard.press('Delete')
  await expect(card(`${created}~2`)).toHaveCount(0)
  await expect(card(created)).toBeVisible()
  expect(project.getNode(created)).not.toBeNull()
  // Delete in the sidebar deletes the entity.
  const copy = project.listNodes().find((n) => n.type === 'character' && n.id !== created)!.id
  await page
    .locator('[data-sidebar]')
    .getByRole('button', { name: project.getNode(copy)!.title, exact: true })
    .last()
    .click()
  await expect(page.locator('[data-sidebar]').getByRole('button', { pressed: true })).toHaveCount(1)
  await page.keyboard.press('Delete')
  await expect.poll(() => project.listNodes().length).toBe(3)
  expect(project.listNodes().filter((n) => n.type === 'character')).toHaveLength(1)
})

test('dragging a sidebar entry onto the canvas adds another card', async ({ desktop }) => {
  const { page, project, ids } = desktop
  const title = project.getNode(ids[0])!.title
  const pane = page.locator('.react-flow__pane')
  const box = await pane.boundingBox()
  if (!box) throw new Error('Canvas has no bounds')
  // Native drag-and-drop does not complete under Xvfb, so dispatch the HTML5 events with a shared DataTransfer.
  const data = await page.evaluateHandle(() => new DataTransfer())
  const at = { clientX: box.x + 60, clientY: box.y + 60, dataTransfer: data }
  await page.locator('[data-sidebar]').getByRole('button', { name: title, exact: true }).dispatchEvent('dragstart', { dataTransfer: data })
  await pane.dispatchEvent('dragover', at)
  await pane.dispatchEvent('drop', at)
  await expect.poll(() => project.board().nodes?.filter((key) => key.startsWith(ids[0])).length).toBe(2)
})

test('clicking a sidebar entry pans an off-screen card into view', async ({ desktop }) => {
  const { page, project, ids } = desktop
  const card = page.locator(`.react-flow__node[data-id="${ids[0]}"]`)
  const pane = page.locator('.react-flow__pane')
  const box = await pane.boundingBox()
  if (!box) throw new Error('Canvas has no bounds')
  // Middle-drag pans; push the card far off screen.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down({ button: 'middle' })
  await page.mouse.move(box.x + box.width / 2 + 3000, box.y + box.height / 2, { steps: 5 })
  await page.mouse.up({ button: 'middle' })
  await expect(card).not.toBeInViewport()
  await page
    .locator('[data-sidebar]')
    .getByRole('button', { name: project.getNode(ids[0])!.title, exact: true })
    .click()
  await expect(card).toBeInViewport()
  await expect(card).toHaveClass(/selected/)
})

test('Ctrl+middle drag pans, the wheel pans and Ctrl+wheel zooms', async ({ desktop }) => {
  const { page } = desktop
  const viewport = page.locator('.react-flow__viewport')
  const transform = () => viewport.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform))
  const box = (await page.locator('.react-flow__pane').boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const before = await transform()
  await page.keyboard.down('Control')
  await page.mouse.down({ button: 'middle' })
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 40, { steps: 4 })
  await page.mouse.up({ button: 'middle' })
  await page.keyboard.up('Control')
  const after = await transform()
  expect(Math.round(after.e - before.e)).toBe(120)
  expect(Math.round(after.f - before.f)).toBe(40)
  // Like Figma: the wheel pans, Ctrl+wheel (and pinch) zooms.
  await page.mouse.wheel(30, 50)
  await expect.poll(async () => Math.round((await transform()).f)).toBeLessThan(Math.round(after.f))
  const panned = await transform()
  expect(panned.a).toBeCloseTo(after.a)
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -100)
  await page.keyboard.up('Control')
  await expect.poll(async () => (await transform()).a).toBeGreaterThan(after.a)
})

test('right drag pans the canvas; a right click in place still opens the menu', async ({ desktop }) => {
  const { page } = desktop
  const viewport = page.locator('.react-flow__viewport')
  const transform = () => viewport.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform))
  const box = (await page.locator('.react-flow__pane').boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height - 80
  await page.mouse.move(x, y)
  const before = await transform()
  await page.mouse.down({ button: 'right' })
  await page.mouse.move(x - 100, y - 50, { steps: 5 })
  await page.mouse.up({ button: 'right' })
  const after = await transform()
  expect(Math.round(after.e - before.e)).toBe(-100)
  expect(Math.round(after.f - before.f)).toBe(-50)
  await page.waitForTimeout(100)
  await expect(page.getByRole('menu')).toHaveCount(0)

  await page.mouse.click(x, y, { button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
})

test('auto-layout runs the chosen style and remembers it', async ({ desktop }) => {
  const { page, project } = desktop
  const ids = [...desktop.ids, ...['Attic', 'Garden', 'Stable', 'Chapel', 'Well', 'Gate'].map((title) => project.createNode({ type: 'location', title }).id)]
  project.setLayout(Object.fromEntries(ids.map((id, i) => [id, { x: 100, y: 100 + i * 200 }])))
  // Off-screen cards are not rendered, so bring the whole column into view first.
  await expect.poll(() => page.locator('.react-flow__node').count()).toBeGreaterThan(2)
  await page.getByRole('button', { name: 'Fit view' }).click()
  await expect(page.locator('.react-flow__node').filter({ hasText: 'Gate' })).toBeVisible()
  const style = page.getByRole('button', { name: 'Auto-layout style' })
  await style.click()
  await expect(page.getByRole('menuitemradio', { name: /^Smart/ })).toHaveAttribute('aria-checked', 'true')
  // Picking a style from the split button's menu runs it right away and makes it the default.
  await page.getByRole('menuitemradio', { name: /^Grid/ }).click()
  // A column of unlinked cards is packed into several columns instead of staying one tall stack.
  await expect.poll(() => new Set(ids.map((id) => project.board().layout[id].x)).size).toBeGreaterThan(1)
  await expect(page.getByRole('button', { name: 'Auto-layout (Grid)' })).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: 'Auto-layout style' }).click()
  await expect(page.getByRole('menuitemradio', { name: /^Grid/ })).toHaveAttribute('aria-checked', 'true')
})

test('cards in nested groups follow saved layouts after the groups are dragged', async ({ desktop }) => {
  const { page, project, ids } = desktop
  const board = project.board().id
  const attic = project.createNode({ type: 'location', title: 'Attic' }).id
  project.setLayout({ [attic]: { x: 100, y: 500 } }, board)
  const inner = project.createGroup(board, { title: 'Inner', nodes: ids })
  const outer = project.createGroup(board, { title: 'Outer', nodes: [attic], groups: [inner.id] })
  const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`)
  await expect(card(attic)).toBeVisible()
  // A fractional zoom gives fractional drag offsets, which made carried cards drift from the saved layout.
  const pane = (await page.locator('.react-flow__pane').boundingBox())!
  await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2)
  await page.mouse.wheel(0, 100)
  await page.waitForTimeout(300)
  const drag = async (group: string, dx: number, dy: number) => {
    const before = project.board().groups.find((g) => g.id === group)!.x
    const box = (await page.locator(`.react-flow__node[data-id="group:${group}"] .group-handle`).boundingBox())!
    await page.mouse.move(box.x + 30, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + 30 + dx, box.y + box.height / 2 + dy, { steps: 13 })
    await page.mouse.up()
    await expect.poll(() => project.board().groups.find((g) => g.id === group)!.x).not.toBe(before)
  }
  await drag(outer.id, 77, 31)
  await drag(inner.id, 13, 9)
  await drag(outer.id, -41, 23)
  const members = JSON.stringify(project.board().groups.map((g) => [g.id, g.parent, g.nodes.toSorted()]))
  // A saved layout from elsewhere (auto layout, an agent) must move the carried cards on screen too.
  project.setLayout({ [ids[0]]: { x: 2000, y: 2000 }, [ids[1]]: { x: 2400, y: 2000 }, [attic]: { x: 2000, y: 2400 } }, board)
  // Off-screen cards are not rendered; fit the view so the moved cards are on screen.
  await expect(card(attic)).toHaveCount(0)
  await page.getByRole('button', { name: 'Fit view' }).click()
  for (const id of [...ids, attic])
    await expect
      .poll(async () => {
        const transform = await card(id).evaluate((el) => (el as HTMLElement).style.transform)
        const at = project.board().layout[id]
        return transform === `translate(${at.x}px, ${at.y}px)`
      })
      .toBe(true)
  expect(JSON.stringify(project.board().groups.map((g) => [g.id, g.parent, g.nodes.toSorted()]))).toBe(members)
})

test('groups resize from every side, down to their content', async ({ desktop }) => {
  const { page, project, ids } = desktop
  const board = project.board().id
  const group = project.createGroup(board, { title: 'Room', nodes: ids })
  const fitted = project.board().groups[0]
  const frame = page.locator(`.react-flow__node[data-id="group:${group.id}"]`)
  await frame.locator('.group-handle').click()
  const resize = async (selector: string, dx: number, dy: number) => {
    const box = (await frame.locator(`.react-flow__resize-control.${selector}`).boundingBox())!
    const before = JSON.stringify(project.board().groups[0])
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 6 })
    await page.mouse.up()
    await expect.poll(() => JSON.stringify(project.board().groups[0])).not.toBe(before)
    return project.board().groups[0]
  }
  // Grow from the top-left corner, then shrink back from the top edge and the left edge.
  const grown = await resize('handle.top.left', -80, -80)
  expect(grown.x).toBeLessThan(fitted.x)
  expect(grown.y).toBeLessThan(fitted.y)
  let shrunk = await resize('line.top', 0, 400)
  expect(shrunk.y).toBeCloseTo(fitted.y, 0)
  shrunk = await resize('line.left', 400, 0)
  expect(shrunk.x).toBeCloseTo(fitted.x, 0)
  expect(shrunk.width).toBeCloseTo(fitted.width, 0)
  expect(shrunk.height).toBeCloseTo(fitted.height, 0)
})
