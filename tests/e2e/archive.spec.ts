import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from './fixtures'

test('a project exports as a zip and imports back as a new project', async ({ desktop }) => {
  const { page, electron, temporary, ids } = desktop
  const zip = path.join(temporary, 'exports', 'saga.zip')
  const destination = path.join(temporary, 'imported')
  fs.mkdirSync(destination)
  // Native dialogs can't be driven, so they answer with fixed paths: save to `zip`, then open `zip` and unpack into `destination`.
  await electron.evaluate(
    ({ dialog }, paths) => {
      dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: paths.zip })) as typeof dialog.showSaveDialog
      let opens = 0
      dialog.showOpenDialog = (() =>
        Promise.resolve({ canceled: false, filePaths: [opens++ % 2 === 0 ? paths.zip : paths.destination] })) as typeof dialog.showOpenDialog
    },
    { zip, destination },
  )

  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Export project…' }).click()
  await expect(page.getByText('Project exported')).toBeVisible()
  expect(fs.statSync(zip).size).toBeGreaterThan(0)

  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Import project…' }).click()
  // The destination was empty, so it becomes the project folder itself; agent config is written fresh on open.
  await expect.poll(() => fs.existsSync(path.join(destination, 'maquest.json'))).toBe(true)
  await expect.poll(() => fs.existsSync(path.join(destination, '.mcp.json'))).toBe(true)
  await expect(page.locator(`.react-flow__node[data-id="${ids[0]}"]`)).toBeVisible()
  const recent = () => (JSON.parse(fs.readFileSync(path.join(temporary, 'profile', 'recent.json'), 'utf8')) as string[])[0]
  await expect.poll(recent).toBe(destination)

  // The folder is taken now, so a second import goes into a subfolder named after the exported one.
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Import project…' }).click()
  await expect.poll(recent).toBe(path.join(destination, 'project'))
  await expect(page.locator(`.react-flow__node[data-id="${ids[0]}"]`)).toBeVisible()
})
