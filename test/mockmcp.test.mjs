import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { main } from '../mockmcp.mjs'

const NODE = process.execPath
const GOOD = [NODE, '-e', '']
const lines = () => said.splice(0).join('\n')
let server, asked, answers, said, folder, site

beforeEach(async () => {
  asked = []
  said = []
  answers = {}
  folder = mkdtempSync(join(tmpdir(), 'mockmcp-'))
  let copies = 0
  server = createServer(async (request, response) => {
    let text = ''
    for await (const part of request) text += part
    const path = request.url.replace('/api/v1/servers/', '')
    asked.push({ path, body: JSON.parse(text), key: request.headers.authorization })
    const kind = path.endsWith('/runs') ? 'start' : path.endsWith('/verify') ? 'verify' : 'end'
    const [status, body, headers] = answers[kind]?.shift() ?? {
      start: () => [201, { id: `copy${++copies}`, url: 'http://copy/mcp', token: 'mm_run_made_up' }],
      verify: () => [200, { status: 'passed', missing: '', results: [] }],
      end: () => [200, {}],
    }[kind]()
    if (status === 'cut') return request.socket.destroy()
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  site = `http://127.0.0.1:${server.address().port}`
})
afterEach(() => server.close())

const env = more => ({ PATH: process.env.PATH, MOCKMCP_API_KEY: 'mm_key_made_up', MOCKMCP_SITE: site, ...more })
const run = (options, command = GOOD, more = {}, stopped = undefined) =>
  main(['run', '--server', 's1', ...options, '--', ...command], env(more), { say: line => said.push(line), stopped })

test('a test gets a copy, without the key, and passes', async () => {
  const sees = `const e = process.env; process.exit(e.MOCKMCP_URL === 'http://copy/mcp' && e.MOCKMCP_TOKEN === 'mm_run_made_up' && !e.MOCKMCP_API_KEY ? 0 : 1)`
  assert.equal(await run(['--case', 'refund', '--run', 'build 7', '--scenario', 'down', '--minutes', '5'], [NODE, '-e', sees]), 0)
  assert.deepEqual(asked, [
    { path: 's1/runs', body: { run: 'build 7', case: 'refund', scenario: 'down', minutes: 5 }, key: 'Bearer mm_key_made_up' },
    { path: 's1/runs/copy1/end', body: { passed: true }, key: 'Bearer mm_key_made_up' },
  ])
  assert.match(said.join('\n'), /refund passed: 1 of 1/)
})

test('a command that fails or is not there makes the run fail, and is told', async () => {
  assert.equal(await run([], [NODE, '-e', 'process.exit(3)']), 1)
  assert.match(asked[1].body.failed_because, /ended with 3\.$/)
  assert.equal(await run([], ['no-such-program']), 1)
  assert.match(asked[3].body.failed_because, process.platform === 'win32' ? /^no-such-program ended with 1/ : /^no-such-program could not be started/)
})

test('calls that are not as expected make it fail, and so does what the log does not know', async () => {
  const expected = { calls: [{ tool: 'refund' }] }
  const answer = (status, missing, ...results) => [200, { status, missing, results }]
  answers.verify = [
    answer('failed', '', { what: 'refund at least once', why: 'Never called.', status: 'failed' }, { what: 'x', why: '', status: 'passed' }),
    answer('incomplete', 'requests turned away at a limit: 2'),
    answer('passed', ''),
  ]
  assert.equal(await run(['--expect', JSON.stringify(expected)]), 1)
  assert.deepEqual([asked[1].path, asked[1].body, asked[2].body], ['copy1/verify', expected, { passed: false }])
  assert.match(said.join('\n'), /refund at least once: Never called\./)
  assert.equal(await run(['--expect', JSON.stringify(expected)]), 1)
  assert.match(said.join('\n'), /turned away at a limit: 2/)
  assert.equal(await run(['--expect', JSON.stringify(expected)]), 0)
})

test('of several runs enough have to pass', async () => {
  const failed = [200, { status: 'failed', missing: '', results: [{ what: 'refund', why: 'Never called.', status: 'failed' }] }]
  const passed = [200, { status: 'passed', missing: '', results: [] }]
  const junit = join(folder, 'result.xml')
  const summary = join(folder, 'summary.md')
  answers.verify = [passed, failed, passed]
  assert.equal(await run(['--times', '3', '--min-pass', '2', '--expect', '{"only": true}', '--junit', junit], GOOD, { GITHUB_STEP_SUMMARY: summary }), 0)
  assert.match(readFileSync(junit, 'utf8'), /failures="0"/)
  assert.match(readFileSync(summary, 'utf8'), /2 of 3, 2 needed[\s\S]+Run 2 of 3: failed/)
  assert.equal(new Set(asked.filter(each => each.path === 's1/runs').map(each => each.body.run)).size, 1)
  answers.verify = [failed, failed, passed]
  assert.equal(await run(['--case', 'a <b> & "c"', '--times', '3', '--min-pass', '2', '--expect', '{"only": true}', '--junit', junit]), 1)
  assert.match(readFileSync(junit, 'utf8'), /name="a &#60;b&#62; &#38; &#34;c&#34;"[^>]*><failure message="[^<]*1 of 3/)
})

test('a pipeline names its runs, and hides the token in its log', async () => {
  await run([], GOOD, { GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'agent', GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '2', GITHUB_JOB: 'refunds' })
  assert.deepEqual([asked[0].body.run, asked[0].body.case], ['agent #12 (2)', 'refunds'])
  assert.equal(said[0], '::add-mask::mm_run_made_up')
  await run([], GOOD, { CI_PIPELINE_ID: '99', CI_JOB_NAME: 'test' })
  assert.deepEqual([asked[2].body.run, asked[2].body.case], ['Pipeline 99', 'test'])
})

test('what MockMCP refuses is said, and is no failed test', async () => {
  answers.start = [
    [404, { error: { message: 'There is no such server.', path: '', hint: 'See your servers.' } }],
    [429, { error: { message: 'You can start 50 test runs a day, and started them.' } }, { 'retry-after': '7000' }],
    [502, '<html>'],
  ]
  for (const said of [/no such server\. See your servers/, /50 test runs a day/, /answered with 502/]) {
    assert.equal(await run([]), 2)
    assert.match(lines(), said)
  }
  assert.equal(asked.length, 3) // none of them was asked twice
})


test('a limit of the minute is waited for, and an answer that got lost asked for again', async () => {
  answers.start = [[429, {}, { 'retry-after': '1' }]]
  answers.verify = [['cut']]
  assert.equal(await run(['--expect', '{"only": true}']), 0)
  assert.deepEqual(asked.map(each => each.path), ['s1/runs', 's1/runs', 'copy1/verify', 'copy1/verify', 's1/runs/copy1/end'])
  answers.start = [['cut']]
  assert.equal(await run([]), 2) // it may have arrived: a second copy would be one too many
})

test('a run that cannot be ended still counts', async () => {
  answers.end = [[409, { error: { message: 'No.' } }]]
  assert.equal(await run([]), 0)
  assert.match(lines(), /could not be ended, it ends by itself: No\./)
})

test('stopping it stops the command and ends the copy', async () => {
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 300)
  assert.equal(await run(['--times', '5'], [NODE, '-e', 'setTimeout(() => {}, 60000)'], {}, stop.signal), 130)
  assert.deepEqual(asked.map(each => each.path), ['s1/runs', 's1/runs/copy1/end'])
  assert.equal(asked[1].body.failed_because, 'The run was stopped.')
})

test('what it is asked wrongly is explained before anything is made', async () => {
  const wrong = [
    [['run', '--', 'a'], /Usage/], [['run', '--server', 's1'], /Usage/], [['go', '--server', 's1', '--', 'a'], /Usage/],
    [['run', '--server', 's1', '--tims', '2', '--', 'a'], /--tims/], [['run', '--server', 's1', '--times', '0', '--', 'a'], /--times is a whole number from 1/],
    [['run', '--server', 's1', '--times', '2', '--min-pass', '3', '--', 'a'], /--min-pass is a whole number from 1 to 2/],
    [['run', '--server', 's1', '--minutes', '4', '--', 'a'], /--minutes/], [['run', '--server', 's1', '--expect', 'nothing.json', '--', 'a'], /--expect: ENOENT/],
    [['run', '--server', 's1', '--expect', '{', '--', 'a'], /--expect:/],
  ]
  for (const [args, says] of wrong) {
    assert.equal(await main(args, env(), { say: line => said.push(line) }), 2)
    assert.match(lines(), says)
  }
  assert.equal(await main(['run', '--server', 's1', '--', 'a'], {}, { say: line => said.push(line) }), 2)
  assert.match(lines(), /MOCKMCP_API_KEY is not set/)
  assert.equal(await main(['run', '--server', 's1', '--', 'a'], env({ MOCKMCP_API_KEY: 'mm_key_first\nsecond' }), { say: line => said.push(line) }), 2)
  const told = lines()
  assert.match(told, /MOCKMCP_API_KEY holds something that is no key/)
  assert.doesNotMatch(told, /mm_key_first|second/)
  assert.equal(await main(['--help'], {}, { say: line => said.push(line) }), 0)
  assert.equal(asked.length, 0)
})

const EXPECT = ['--expect', '{"only": true}']

test('a run whose calls could not be compared is never kept as passed', async () => {
  answers.verify = [[422, { error: { message: 'This server has no tool \'refnd\'.' } }], [200, '<html>a proxy</html>']]
  assert.equal(await run(EXPECT), 2)
  assert.match(lines(), /no tool 'refnd'/)
  assert.equal(await run(EXPECT), 2)
  assert.match(lines(), /not from MockMCP/)
  assert.deepEqual(asked.filter(each => each.path.endsWith('/end')).map(each => each.body), [{ passed: false }, { passed: false }])
})

test('what is no question about calls is refused before anything is started', async () => {
  for (const given of ['null', 'false', '[]', '"calls"']) {
    const file = join(folder, 'expected.json')
    writeFileSync(file, given)
    assert.equal(await run(['--expect', file]), 2)
    assert.match(lines(), /no JSON object with `calls`/)
  }
  assert.equal(await run(['--expect', join(folder, 'missing.json')]), 2)
  assert.equal(asked.length, 0)
})

test('a server whose id begins with a dash is found', async () => {
  const id = '-AbC_defGh12'
  for (const args of [['--server', id], [`--server=${id}`]]) assert.equal(await main(['run', ...args, '--', ...GOOD], env(), { say: () => {} }), 0)
  assert.deepEqual(asked.map(each => each.path).filter(path => path.endsWith('/runs')), [`${id}/runs`, `${id}/runs`])
  assert.equal(await main(['run', '--server', '--times', '2', '--', ...GOOD], env(), { say: () => {} }), 2)
})

test('stopped while its copy is made, the test does not start', async () => {
  const stop = new AbortController()
  answers.start = [[503, {}, { 'retry-after': '30' }]]
  setTimeout(() => stop.abort(), 100)
  assert.equal(await run([], GOOD, {}, stop.signal), 130) // it does not wait on
  const file = join(folder, 'started')
  const late = new AbortController()
  const copy = [201, { id: 'copy9', url: 'http://copy/mcp', get token() { late.abort(); return 'mm_run_made_up' } }]
  answers.start = [copy]
  assert.equal(await run(EXPECT, [NODE, '-e', `require('fs').writeFileSync(${JSON.stringify(file)}, '')`], {}, late.signal), 130)
  assert.equal(existsSync(file), false)
  assert.deepEqual(asked.at(-1), { path: 's1/runs/copy9/end', body: { failed_because: 'The run was stopped.' }, key: 'Bearer mm_key_made_up' })
})

test('what the command started is stopped with it', { skip: process.platform === 'win32' }, async () => {
  const file = join(folder, 'late')
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 300)
  assert.equal(await run([], ['bash', '-c', `(sleep 1.5; echo late > '${file}')\necho never`], {}, stop.signal), 130)
  await new Promise(done => setTimeout(done, 1600))
  assert.equal(existsSync(file), false)
})

test('what a command leaves behind is gone before its calls are compared', { skip: process.platform === 'win32' }, async () => {
  const file = join(folder, 'left')
  answers.verify = [[200, { status: 'passed', missing: '', results: [] }]]
  assert.equal(await run(['--expect', '{"only": true}'], ['bash', '-c', `(sleep 0.8; echo left > '${file}') & exit 0`]), 0)
  await new Promise(done => setTimeout(done, 900))
  assert.equal(existsSync(file), false)
})

test('a reason stays on one line, and a long name keeps the number of its build', async () => {
  answers.verify = [[200, { status: 'failed', missing: '', results: [{ what: 'refund', why: 'Also called: x\n::error::made up', status: 'failed' }] }]]
  assert.equal(await run(EXPECT, GOOD, { GITHUB_WORKFLOW: 'w'.repeat(200), GITHUB_RUN_NUMBER: '4711' }), 1)
  assert.match(lines(), /x ::error::made up/)
  assert.ok(asked[0].body.run.length <= 100 && asked[0].body.run.endsWith('#4711'))
})
