import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { test, expect, type Page } from '@playwright/test'
import type { ElectronApplication } from '@playwright/test'
import { Project } from '../../packages/core/src/index'

const require = createRequire(path.resolve('apps/desktop/package.json'))

/** Go from PATH, or the user-local install the repo's setup uses. */
function goBinary() {
  for (const candidate of ['go', path.join(os.homedir(), '.local', 'go', 'bin', 'go')]) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' })
      return candidate
    } catch {
      /* try the next one */
    }
  }
  return null
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })

let server: ChildProcess | undefined
let serverUrl = ''
let temporary = ''

test.beforeAll(async () => {
  const go = goBinary()
  test.skip(!go, 'Go is needed to run the sync service')
  // A cold build can download the Go toolchain and modules first.
  test.setTimeout(300_000)
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'maquest-e2e-sync-'))
  const binary = path.join(temporary, 'maquest-sync')
  execFileSync(go!, ['build', '-o', binary, '.'], { cwd: path.resolve('services/sync'), stdio: 'inherit', env: { ...process.env, CGO_ENABLED: '0' } })
  const port = await freePort()
  serverUrl = `http://127.0.0.1:${port}`
  server = spawn(binary, [], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(temporary, 'data'), DEV_EMAIL: 'writer@example.com' },
    stdio: 'ignore',
  })
  await expect
    .poll(
      () =>
        fetch(`${serverUrl}/healthz`).then(
          (r) => r.ok,
          () => false,
        ),
      { timeout: 15_000 },
    )
    .toBe(true)
})

test.afterAll(() => {
  server?.kill()
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true })
})

/** One computer: its own app profile and download folder, all talking to the same sync service. */
async function computer(playwright: { _electron: { launch: (o: object) => Promise<ElectronApplication> } }, name: string, project?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const electron = await playwright._electron.launch({
    executablePath: require('electron'),
    args: [
      path.resolve('apps/desktop'),
      ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : []),
      `--user-data-dir=${path.join(temporary, name, 'profile')}`,
      ...(project ? [project] : []),
    ],
    env: { ...env, MAQUEST_SYNC_URL: serverUrl, MAQUEST_SYNC_SIGN_IN: 'fetch', MAQUEST_DOWNLOAD_DIR: path.join(temporary, name, 'downloads') },
  })
  return { electron, page: await electron.firstWindow() }
}

const cloudButton = (page: Page) => page.locator('[data-sync-status]')

test('a project syncs between two computers, and a conflict is decided in the app', async ({ playwright }) => {
  test.setTimeout(180_000)
  const original = Project.init(path.join(temporary, 'a', 'Saga'), { name: 'Cloud saga' })
  const hall = original.createNode({ type: 'location', title: 'Hall', body: 'A cold hall.' })
  original.setLayout({ [hall.id]: { x: 100, y: 100 } })

  // Computer A signs in and uploads the project from the start screen.
  {
    const { electron, page } = await computer(playwright, 'a')
    fs.writeFileSync(path.join(temporary, 'a', 'profile', 'recent.json'), JSON.stringify([original.root]))
    await page.reload()
    await page.getByRole('button', { name: 'Sign in to sync' }).click()
    await expect(page.getByRole('button', { name: 'Signed in as writer@example.com' })).toBeVisible()
    await page.getByRole('button', { name: 'More actions for Cloud saga' }).click()
    await page.getByRole('menuitem', { name: 'Upload to cloud' }).click()
    await expect(page.getByLabel('Syncs with the cloud')).toBeVisible({ timeout: 20_000 })
    await electron.close()
  }

  // Computer B finds it in the cloud and downloads it.
  let copy = ''
  {
    const { electron, page } = await computer(playwright, 'b')
    await page.getByRole('button', { name: 'Sign in to sync' }).first().click()
    await expect(page.getByRole('heading', { name: 'In the cloud' })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: /^Cloud saga/ }).click()
    await expect(page.getByRole('button', { name: 'Project: Cloud saga' })).toBeVisible({ timeout: 20_000 })
    await expect(page.locator(`.react-flow__node[data-id="${hall.id}"]`)).toBeVisible()
    copy = path.join(temporary, 'b', 'downloads', 'Cloud saga')
    expect(new Project(copy).getNode(hall.id)?.body).toBe('A cold hall.')
    await electron.close()
  }

  // Both computers change the same sentence while apart; A syncs first.
  original.updateNode(hall.id, { body: 'A warm hall.' })
  new Project(copy).updateNode(hall.id, { body: 'A flooded hall.' })
  {
    const { electron, page } = await computer(playwright, 'a', original.root)
    await expect(cloudButton(page)).toHaveAttribute('data-sync-status', 'synced', { timeout: 20_000 })
    await electron.close()
  }

  // B opens its copy: the clash is reported, everything else still synced, and the other version is kept on request.
  {
    const { electron, page } = await computer(playwright, 'b', copy)
    await expect(page.getByText('A file was changed on both computers')).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Review' }).click()
    const dialog = page.getByRole('dialog', { name: 'Changed on both computers' })
    await expect(dialog).toContainText('A flooded hall.')
    await expect(dialog).toContainText('A warm hall.')
    await dialog.getByRole('button', { name: 'Keep the other computer’s' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => new Project(copy).getNode(hall.id)?.body).toBe('A warm hall.')
    await expect(cloudButton(page)).toHaveAttribute('data-sync-status', 'synced', { timeout: 20_000 })
    await electron.close()
  }
})
