// From the repository root: node packages/desktop/scripts/smoke-chat-edit.mjs
// Use ANTUMI_CHROMIUM for a locally installed Chromium or Chrome executable.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const entry = '/scripts/chat-edit-fixture.tsx'
const server = await createServer({
  configFile: false, root, esbuild: { jsx: 'automatic' }, server: { host: '127.0.0.1', port: 0 },
  optimizeDeps: { entries: [entry.slice(1)] },
  plugins: [{
    name: 'chat-edit-fixture',
    configureServer(server) {
      server.middlewares.use('/chat-edit-fixture', (_request, response) => {
        response.setHeader('content-type', 'text/html; charset=utf-8')
        response.end('<html lang="zh-CN"><div id="root"></div><script type="module" src="' + entry + '"></script></html>')
      })
    }
  }]
})
let browser
try {
  await server.listen()
  browser = await chromium.launch({ executablePath: process.env.ANTUMI_CHROMIUM, headless: true })
  console.log('Chromium ' + browser.version() + ' | real ConversationChat/TaskChat, ChatComposer and browser storage | scripted core RPC')
  const image = (key) => key.repeat(64) + '.png'
  const snapshots = (page) => page.evaluate(() => window.trace)
  const calls = async (page, method) => (await snapshots(page)).filter((call) => call.method === method).map((call) => call.params)
  const ordinaryDraft = (page) => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('antumi.composer-drafts') ?? '{}'))[0])
  const open = async (context, query) => {
    const page = await context.newPage()
    page.on('pageerror', (error) => console.error(error))
    await page.goto(server.resolvedUrls.local[0] + 'chat-edit-fixture?' + query)
    return page
  }
  const input = (page) => page.getByRole('textbox', { name: '给 Agent 的消息', exact: true })
  const composer = (page) => page.locator('.chat-input-card')
  const editorText = (page) => input(page).locator('.cm-line').allTextContents().then((lines) => lines.join('\n'))
  const showText = async (page, text) => {
    await page.waitForFunction((expected) =>
      Array.from(document.querySelectorAll('.cm-content .cm-line'), (line) => line.textContent).join('\n') === expected,
    text, { timeout: 7000 })
  }
  const content = async (page) => ({
    references: await composer(page).locator('.chat-reference[data-reference-kind=file]').allTextContents(),
    quotes: await composer(page).locator('.chat-quote-text').allTextContents(),
    images: await composer(page).locator('.chat-image-remove').count()
  })
  const checkInput = async (page, { text, references, quotes, images }) => {
    await showText(page, text)
    assert.deepEqual(await content(page), { references, quotes, images })
  }
  const quoteNotes = (page) => composer(page).locator('.chat-quote-note').evaluateAll((inputs) => inputs.map((input) => input.value))
  const checkWire = (params, { text, references, images, quotes, notes }) => {
    const blocks = quotes.map((quote, index) => '<!-- quote ' + (index + 1) + ' -->\n> ' + quote + '\n\n' + notes[index])
    assert.equal(params.text, [...blocks, text].join('\n\n\n'))
    assert.deepEqual(params.images, images)
    assert.deepEqual(params.references.map(({ start, end, target }) => [params.text.slice(start, end), target.path]),
      references.map((name) => [name, '/project/' + name]))
  }
  const cases = [
    ...['confirm', 'cancel', 'close', 'rejected', 'unknown'].flatMap((resolution) =>
      [false, true].map((rich) => ({ name: resolution + ' rich=' + rich, resolution, rich }))),
    ...[false, true].map((task) => ({ name: 'edit and send task=' + task, task, copy: true, rich: true }))
  ]
  const failures = []
  for (const { name, resolution, rich, task, copy } of cases) {
    const context = await browser.newContext({ locale: 'zh-CN' })
    try {
      const flags = new URLSearchParams({ ...(resolution ? { resolution } : {}), ...(rich ? { rich: '' } : {}), ...(task ? { task: '' } : {}), ...(copy ? { copy: '' } : {}) })
      const page = await open(context, flags)
      page.setDefaultTimeout(9000)
      const original = { text: 'original draft original.ts', images: [image('a')], references: ['original.ts'], quotes: ['original quote'], notes: ['original note'] }
      const historical = {
        text: rich ? 'historical prompt history.ts' : 'historical prompt',
        images: [image('c')], references: rich ? ['history.ts'] : [],
        quotes: rich ? ['history quote'] : [], notes: rich ? ['history note'] : []
      }
      await checkInput(page, { ...original, images: 1 })
      const originalStored = await ordinaryDraft(page)
      if (copy) {
        await page.getByRole('button', { name: '编辑后发送', exact: true }).press('Enter')
        const copied = {
          text: original.text + '\n\n' + historical.text, references: [...original.references, ...historical.references],
          quotes: [...original.quotes, ...historical.quotes], notes: [...original.notes, ...historical.notes],
          images: [...original.images, ...historical.images]
        }
        await checkInput(page, { ...copied, images: 2 })
        assert.equal((await calls(page, 'conversations.send')).length, 0)
        await input(page).press('Enter')
        const sent = await calls(page, 'conversations.send')
        assert.equal(sent.length, 1)
        checkWire(sent[0], copied)
        assert.equal((await calls(page, 'conversations.rewind')).length, 0)
        console.log({ task, automatic: 0, explicitSend: sent.length, rewinds: 0 })
      } else {
        await page.locator('.chat-queued-action').and(page.getByRole('button', { name: /编辑/ })).click()
        await page.waitForFunction(() => localStorage.getItem('withdrawn'))
        await page.getByRole('button', { name: '编辑这条消息，从这里重新开始', exact: true }).press('Enter')
        await showText(page, historical.text)
        await page.evaluate(() => window.finishWithdrawal())
        // Keep a record before any confirmation while the queue withdrawal is awaiting recovery.
        const editContent = await content(page)
        const editNotes = await quoteNotes(page)
        const { queueEdits, ...ordinaryDuring } = await ordinaryDraft(page)
        await input(page).press('End')
        await input(page).press('Space')
        await input(page).pressSequentially('edited')
        historical.text += ' edited'
        await showText(page, historical.text)
        if (rich) {
          await composer(page).locator('.chat-quote-note').fill('edited history note')
          historical.notes = ['edited history note']
        }
        const { queueEdits: pending, ...ordinaryAfterTyping } = await ordinaryDraft(page)

        const confirmed = ['confirm', 'rejected', 'unknown'].includes(resolution)
        if (confirmed) await input(page).press('Enter')
        const rewinds = await calls(page, 'conversations.rewind')
        if (resolution === 'rejected' || resolution === 'unknown') {
          await page.waitForFunction(() => window.coreError())
          assert.equal(await page.locator('.chat-editing').count(), 1)
          assert.equal(await editorText(page), historical.text)
          assert.deepEqual(await quoteNotes(page), historical.notes)
        }
        if (resolution === 'cancel') await page.locator('.chat-editing button').click()
        const reopen = resolution === 'close' || resolution === 'rejected' || resolution === 'unknown'
        assert.equal((await calls(page, 'conversations.send')).length, 0)
        let restored = page
        if (reopen) {
          await page.close()
          flags.set('reopen', '')
          restored = await open(context, flags)
        }
        const recovered = {
          text: original.text + '\n\nqueued file.ts', references: [...original.references, 'file.ts'],
          quotes: [...original.quotes, 'queued quote'], notes: [...original.notes, 'queued note'],
          images: [...original.images, image('b')]
        }
        await restored.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('queued file.ts'))
        const restoredDraft = await ordinaryDraft(restored)
        const recoveredContent = await content(restored)
        const restoredUi = await quoteNotes(restored)
        const automatic = (await calls(restored, 'conversations.send')).length
        const automaticRewinds = reopen ? (await calls(restored, 'conversations.rewind')).length : 0
        await input(restored).press('Enter')
        const sent = await calls(restored, 'conversations.send')

        // Check independent invariants together so the starting-source run reports each symptom.
        const discrepancies = []
        const check = async (label, verify) => {
          try { await verify() } catch (error) { discrepancies.push(label + ': ' + error.message) }
        }
        await check('history displayed in isolation', () => {
          assert.deepEqual(editContent, { references: historical.references, quotes: historical.quotes, images: 1 })
          assert.deepEqual(editNotes, rich ? ['history note'] : [])
        })
        await check('original persists during edit', () => assert.deepEqual(ordinaryDuring, originalStored))
        await check('original persists when typing in edit', () => assert.deepEqual(ordinaryAfterTyping, originalStored))
        await check('one pending withdrawal during edit', () => {
          assert.equal(queueEdits.length, 1)
          assert.deepEqual(pending, queueEdits)
        })
        await check('rewind count and isolated payload', () => {
          assert.equal(rewinds.length, Number(confirmed))
          if (confirmed) {
            assert.equal(rewinds[0].itemId, 'u:historical')
            assert.equal(rewinds[0].stageId, 'a0000000-0000-4000-8000-000000000022')
            checkWire(rewinds[0], historical)
          }
        })
        await check('ordinary draft restored with queue exactly once', () => {
          assert.equal(restoredDraft.text, recovered.text)
          assert.deepEqual(restoredDraft.images.map(({ id }) => id), recovered.images)
          assert.deepEqual(restoredDraft.mentions.map(({ start, end, target }) => [restoredDraft.text.slice(start, end), target.path]),
            recovered.references.map((name) => [name, '/project/' + name]))
          assert.deepEqual(restoredDraft.quotes.map(({ text, note }) => [text, note]), [['original quote', 'original note'], ['queued quote', 'queued note']])
          assert.deepEqual(recoveredContent, { references: recovered.references, quotes: recovered.quotes, images: 2 })
          assert.deepEqual(restoredUi, ['original note', 'queued note'])
          assert.equal(restoredDraft.queueEdits, undefined)
        })
        await check('no automatic send or replay; one explicit ordinary send', () => {
          assert.equal(automatic, 0)
          assert.equal(automaticRewinds, 0)
          assert.equal(sent.length, 1)
          checkWire(sent[0], recovered)
          assert.ok(!sent[0].text.includes('historical prompt'), sent[0].text)
        })
        assert.deepEqual(discrepancies, [])
        console.log({ resolution, rich, rewind: rewinds.length, automatic, automaticRewinds, explicitSend: sent.length, queuedCopies: 1 })
      }
      console.log('PASS', name)
    } catch (error) {
      failures.push(name)
      console.error('FAIL', name, error)
    } finally {
      await context.close()
    }
  }
  assert.deepEqual(failures, [])
} finally {
  await browser?.close()
  await server.close()
}
