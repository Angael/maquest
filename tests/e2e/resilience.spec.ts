import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test, expect } from '@playwright/test'
import { Project } from '../../packages/core/src/index'

const require = createRequire(path.resolve('apps/desktop/package.json'))

test('the start screen lists remembered projects, flags broken and missing ones, and never opens one by itself', async ({ playwright }) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'maquest-e2e-'))
  const profile = path.join(temporary, 'profile')
  const good = Project.init(path.join(temporary, 'good'), { name: 'Healthy project' })
  good.createNode({ type: 'location', title: 'Hall' })
  const broken = Project.init(path.join(temporary, 'broken'), { name: 'Broken project' })
  // A config an older or newer Maquest can't read: opening it throws.
  fs.writeFileSync(path.join(broken.root, 'maquest.json'), '{ "name": 42, "kind": "opera" }')
  const gone = path.join(temporary, 'moved-away')
  const moved = Project.init(path.join(temporary, 'moved-here'), { name: 'Moved project' })
  fs.mkdirSync(profile, { recursive: true })
  fs.writeFileSync(path.join(profile, 'recent.json'), JSON.stringify([good.root, broken.root, gone]))

  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const electron = await playwright._electron.launch({
    executablePath: require('electron'),
    args: [path.resolve('apps/desktop'), ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : []), `--user-data-dir=${profile}`],
    env,
  })
  try {
    const page = await electron.firstWindow()
    // The last project (the healthy one) is not reopened: the start screen asks.
    await expect(page.getByRole('heading', { name: 'On this computer' })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Project: Healthy project' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^broken/ })).toContainText('Can’t read settings')
    await expect(page.getByRole('button', { name: /^moved-away/ })).toContainText('Folder not found')

    // Opening the broken project explains why and offers a prompt for the agent.
    await page.getByRole('button', { name: /^broken/ }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    await page.getByRole('button', { name: 'Copy prompt for your agent' }).first().click()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toContain('gh issue create --repo Angael/maquest')

    // A missing folder can be located where it went; the entry follows it.
    await electron.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog
    }, moved.root)
    await page.getByRole('button', { name: /^moved-away/ }).click()
    await expect(page.getByRole('button', { name: 'Project: Moved project' })).toBeVisible()
    const recent = JSON.parse(fs.readFileSync(path.join(profile, 'recent.json'), 'utf8')) as string[]
    expect(recent).toContain(moved.root)
    expect(recent).not.toContain(gone)

    await page.getByRole('button', { name: 'Project: Moved project' }).click()
    await page.getByRole('menuitem', { name: 'Close project' }).click()
    await page.getByRole('button', { name: /^Healthy project/ }).click()
    await expect(page.getByRole('button', { name: 'Project: Healthy project' })).toBeVisible()
  } finally {
    await electron.close()
    fs.rmSync(temporary, { recursive: true, force: true })
  }
})

test('a project given on the command line that fails to open still starts the app', async ({ playwright }) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'maquest-e2e-'))
  const broken = Project.init(path.join(temporary, 'broken'), { name: 'Broken project' })
  fs.writeFileSync(path.join(broken.root, 'maquest.json'), '{ "name": 42, "kind": "opera" }')
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const electron = await playwright._electron.launch({
    executablePath: require('electron'),
    args: [
      path.resolve('apps/desktop'),
      ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : []),
      `--user-data-dir=${path.join(temporary, 'profile')}`,
      broken.root,
    ],
    env,
  })
  try {
    const page = await electron.firstWindow()
    await expect(page.getByRole('heading', { name: 'Couldn’t open the project' })).toBeVisible({ timeout: 30_000 })
  } finally {
    await electron.close()
    fs.rmSync(temporary, { recursive: true, force: true })
  }
})
