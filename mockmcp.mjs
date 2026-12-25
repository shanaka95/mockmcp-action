#!/usr/bin/env node
// Runs a test against a copy of a MockMCP server that it has to itself, compares the calls it made with
// those expected, and says by its exit code how it went. One file, no dependencies.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HELP = `Runs a test against its own copy of a MockMCP server.

  mockmcp run --server <id> [options] -- <command> [arguments]

The command finds the copy in MOCKMCP_URL and MOCKMCP_TOKEN (send it as a bearer token).
An API key with the rights to test servers and to read logs is read from MOCKMCP_API_KEY.

  --server <id>        the server to copy: the part of its address after /servers/
  --expect <file>      the calls you expect, as JSON: a file, or the JSON itself
  --scenario <name>    a scenario of the server that is switched on in the copy
  --times <n>          run the command n times, each with a new copy (1)
  --min-pass <n>       how many of them have to pass (all)
  --case <name>        what the test is called (in a pipeline: the job)
  --run <name>         what belongs together (in a pipeline: its number)
  --minutes <n>        when a run is stopped, 5 to 240 (60)
  --junit <file>       write the result for your pipeline's test report

It ends with 0 when enough runs passed, 1 when not, 2 when it could not run at all.
Read more: https://mockmcp.com/docs/ci
`
const TRIES = 4 // of one request
const GRACE = 10_000 // for a command that is told to stop
const PATIENCE = 60_000 // for one answer: comparing many calls can take a while

/** Something is wrong with how this was called or set up, not with the test. */
class CannotRun extends Error {}

function number(options, name, least, most) {
  const value = Number(options[name])
  if (!Number.isInteger(value) || value < least || value > most) throw new CannotRun(`--${name} is a whole number from ${least} to ${most}.`)
  return value
}

function expectation(given) {
  if (given === undefined) return undefined
  let read
  try {
    read = JSON.parse(given.trimStart().startsWith('{') ? given : readFileSync(given, 'utf8'))
  }
  catch (failure) {
    throw new CannotRun(`--expect: ${failure.message}`)
  }
  // Anything else, such as the `null` that jq writes for a key that is not there, would compare nothing.
  if (typeof read !== 'object' || !read || Array.isArray(read)) throw new CannotRun('--expect: this is no JSON object with `calls`, `order` or `only`.')
  return read
}

/** An id can begin with a dash, which else looks like an option of its own. */
const joined = args => args.flatMap((arg, place) => arg === '--server' && /^[\w-]{12}$/.test(args[place + 1]) ? [`--server=${args[place + 1]}`]
  : args[place - 1] === '--server' && /^[\w-]{12}$/.test(arg) ? [] : [arg])

function settings(args, env) {
  const split = args.indexOf('--')
  const command = split < 0 ? [] : args.slice(split + 1)
  let parsed
  try {
    const text = Object.fromEntries(['server', 'expect', 'scenario', 'case', 'run', 'times', 'min-pass', 'minutes', 'junit'].map(name => [name, { type: 'string' }]))
    parsed = parseArgs({ args: joined(split < 0 ? args : args.slice(0, split)), options: { ...text, help: { type: 'boolean', short: 'h' } }, allowPositionals: true })
  }
  catch (failure) {
    throw new CannotRun(failure.message)
  }
  const { values, positionals } = parsed
  if (values.help) return undefined
  if (positionals.join() !== 'run' || !values.server || !command.length) throw new CannotRun('Usage: mockmcp run --server <id> [options] -- <command>. See mockmcp --help.')
  const key = env.MOCKMCP_API_KEY?.trim()
  if (!key) throw new CannotRun('MOCKMCP_API_KEY is not set. Make a key at https://mockmcp.com/app/access with the rights to test servers and to read logs.')
  if (!/^[\w-]+$/.test(key)) throw new CannotRun('MOCKMCP_API_KEY holds something that is no key: a space, a line break or a quotation mark?') // which a failed request would repeat, key and all
  const times = number({ times: 1, ...values }, 'times', 1, 100)
  return {
    command,
    times,
    least: number({ 'min-pass': times, ...values }, 'min-pass', 1, times),
    minutes: number({ minutes: 60, ...values }, 'minutes', 5, 240),
    expected: expectation(values.expect),
    junit: values.junit,
    server: values.server,
    scenario: values.scenario,
    name: (values.case ?? env.GITHUB_JOB ?? env.CI_JOB_NAME ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200),
    run: (values.run ?? pipeline(env)).slice(0, 100),
    api: `${env.MOCKMCP_SITE ?? 'https://mockmcp.com'}/api/v1/servers/`,
    key,
  }
}

/** The number under which a pipeline shows this build; outside of one, the moment. */
function pipeline(env) {
  if (env.GITHUB_RUN_NUMBER) return `${(env.GITHUB_WORKFLOW ?? '').slice(0, 70)} #${env.GITHUB_RUN_NUMBER}${env.GITHUB_RUN_ATTEMPT > 1 ? ` (${env.GITHUB_RUN_ATTEMPT})` : ''}`
  if (env.CI_PIPELINE_ID) return `Pipeline ${env.CI_PIPELINE_ID}`
  return new Date().toISOString().slice(0, 19).replace('T', ' ')
}

// What these mean is that nothing was received, so that asking again does nothing twice.
const NEVER_ARRIVED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])

/** Asks MockMCP. `again`: the same request twice does no harm, so it is repeated after any failure on the way.
 *  `stopped` ends the waiting between two tries. */
async function ask({ api, key }, path, body, again, stopped) {
  for (let tried = 1; ; tried++) {
    const last = tried === TRIES
    let answer, text
    try {
      answer = await fetch(api + path, {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': 'mockmcp-action' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(PATIENCE),
      })
      text = await answer.text()
    }
    catch (failure) {
      if (last || !(again || NEVER_ARRIVED.has(failure.cause?.code))) throw new CannotRun(`MockMCP could not be reached: ${failure.cause?.message ?? failure.message}`)
      await wait(1000 * 2 ** tried, undefined, { signal: stopped })
      continue
    }
    if (answer.ok) return understood(text)
    const seconds = Number(answer.headers.get('retry-after')) || 2 ** tried
    // Refused at a limit, or not there for a moment: nothing was done yet. A day's limit is not waited for.
    if (!last && (answer.status === 429 || answer.status === 503 || (again && answer.status >= 500)) && seconds <= 60) {
      await wait(1000 * seconds, undefined, { signal: stopped })
      continue
    }
    throw new CannotRun(explained(answer.status, text))
  }
}

function understood(text) {
  try {
    return JSON.parse(text)
  }
  catch {
    throw new CannotRun('The answer was not from MockMCP: it is no JSON. Is a proxy in between?')
  }
}

function explained(status, text) {
  try {
    const { message, path, hint } = JSON.parse(text).error
    return [path && `${path}:`, message, hint].filter(Boolean).join(' ')
  }
  catch {
    return `MockMCP answered with ${status}.`
  }
}

// On Windows npm and its like are scripts, which only a shell starts. A shell would cut a script of several lines.
const NEEDS_SHELL = file => process.platform === 'win32' && !/(^|[\\/])(bash|node|python3?|[^\\/]+\.exe)$/i.test(file)

function begin([file, ...args], env) {
  if (NEEDS_SHELL(file)) return spawn([file, ...args].map(part => /[\s"&|<>^]/.test(part) ? `"${part.replaceAll('"', '""')}"` : part).join(' '), { env, stdio: 'inherit', shell: true })
  // A group of its own, so that what the command starts can be stopped with it.
  return spawn(file, args, { env, stdio: 'inherit', detached: process.platform !== 'win32' })
}

/** Stops a command and everything it started. False when nothing of it is left. Windows forgets what a
 *  command started once it has ended. */
function kill({ pid }, signal) {
  if (process.platform === 'win32') return spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {}), false
  try {
    return process.kill(-pid, signal)
  }
  catch {
    return false
  }
}

/** Waits until everything a command started is gone, and ends what does not go. Left alone, it would go on
 *  calling while the calls are compared, or answer the next run in place of that one's own. */
async function clear(child, told) {
  if (!kill(child, told ? 0 : 'SIGTERM')) return
  for (let left = GRACE; left > 0 && kill(child, 0); left -= 100) await wait(100)
  kill(child, 'SIGKILL')
}

const STOPPED = 'The run was stopped.'

/** Runs the command until it ends or its time is over. Resolves to what went wrong, or an empty text. */
async function runs(command, env, most, stopped) {
  if (stopped.aborted) return STOPPED
  let child, timer, last
  let because = ''
  const stop = (why) => {
    because ||= why
    kill(child, 'SIGTERM')
    last = setTimeout(kill, GRACE, child, 'SIGKILL')
  }
  const told = () => stop(STOPPED)
  const says = await new Promise((resolve) => {
    const cannot = failure => resolve(`${command[0]} could not be started: ${failure.message}`)
    try {
      child = begin(command, env)
    }
    catch (failure) { // such as arguments that are too long
      return cannot(failure)
    }
    child.once('error', cannot)
    child.once('close', (code, signal) => resolve(code === 0 ? '' : `${command[0]} ended with ${code ?? signal}.`))
    timer = setTimeout(stop, most, 'The time of the run was over.')
    stopped.addEventListener('abort', told, { once: true })
  })
  clearTimeout(timer)
  stopped.removeEventListener('abort', told)
  clearTimeout(last)
  if (child?.pid) await clear(child, !!because)
  return because || says
}

/** One run with a copy of its own. Resolves to why it did not pass; nothing when it did. */
async function once(set, env, stopped, say) {
  const copy = await ask(set, `${set.server}/runs`, { run: set.run, case: set.name, scenario: set.scenario, minutes: set.minutes }, false, stopped)
  if (env.GITHUB_ACTIONS) say(`::add-mask::${copy.token}`)
  const reasons = []
  let why = ''
  let whole = false // it ran to its end, and its calls were compared if they had to be
  try {
    const { MOCKMCP_API_KEY: _, ...others } = env // the test needs the copy, not the key to the account
    // A minute before the copy is gone, so that its calls can still be compared.
    why = await runs(set.command, { ...others, MOCKMCP_URL: copy.url, MOCKMCP_TOKEN: copy.token }, (set.minutes - 1) * 60_000, stopped)
    if (why) reasons.push(why)
    if (set.expected && !stopped.aborted) {
      const report = await ask(set, `${copy.id}/verify`, set.expected, true)
      for (const { what, why: because, status } of report.results) if (status !== 'passed') reasons.push(`${what}: ${because}`)
      if (report.status === 'incomplete') reasons.push(`It cannot be said whether the calls were right. The log does not have: ${report.missing}.`)
      else if (report.status !== 'passed' && !report.results.some(each => each.status !== 'passed')) reasons.push('The calls were not as expected.')
    }
    whole = true
    return reasons.map(reason => reason.replace(/\s*[\r\n]+\s*/g, ' ')) // on one line, which cannot begin with a command to GitHub
  }
  finally {
    // Only what the test itself said: what the calls were like is kept already.
    await ask(set, `${set.server}/runs/${copy.id}/end`, why ? { failed_because: why.slice(0, 500) } : { passed: whole && !reasons.length }, true)
      .catch(failure => say(`The copy could not be ended, it ends by itself: ${failure.message}`))
  }
}

const inXml = text => text.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '').replace(/[<>&"]/g, each => `&#${each.codePointAt(0)};`)

function junit({ name, run }, seconds, failed, text) {
  const failure = failed ? `<failure message="${inXml(text.split('\n')[0])}">${inXml(text)}</failure>` : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites><testsuite name="${inXml(run)}" tests="1" failures="${failed ? 1 : 0}" time="${seconds}"><testcase classname="MockMCP" name="${inXml(name || 'Test')}" time="${seconds}">${failure}</testcase></testsuite></testsuites>
`
}

export async function main(args, env, { say = console.log, stopped = new AbortController().signal } = {}) {
  let set
  try {
    set = settings(args, env)
    if (!set) return say(HELP), 0
    const began = Date.now()
    const lines = []
    let passed = 0
    for (let place = 1; place <= set.times && !stopped.aborted; place++) {
      const reasons = await once(set, env, stopped, say)
      if (!reasons.length) passed++
      const which = set.times > 1 ? `Run ${place} of ${set.times}: ` : ''
      lines.push(`${which}${reasons.length ? 'failed' : 'passed'}`, ...reasons.map(reason => `  ${reason}`))
      say(`mockmcp: ${lines.slice(-reasons.length - 1).join('\n')}`)
    }
    const failed = passed < set.least
    const verdict = `${set.name || 'The test'} ${failed ? 'failed' : 'passed'}: ${passed} of ${set.times}${set.least < set.times ? `, ${set.least} needed` : ''}`
    say(`mockmcp: ${verdict}. https://mockmcp.com/app/servers/${set.server}/activity`)
    const text = [verdict, ...lines].join('\n')
    if (set.junit) writeFileSync(set.junit, junit(set, (Date.now() - began) / 1000, failed, text))
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `**${verdict.replaceAll('*', '\\*')}**\n\n${failed || passed < set.times ? `\`\`\`\`text\n${lines.join('\n')}\n\`\`\`\`\n` : ''}`)
    return stopped.aborted ? 130 : failed ? 1 : 0
  }
  catch (failure) {
    if (stopped.aborted) return 130
    say(`mockmcp: ${failure instanceof CannotRun ? failure.message : failure.stack}`)
    return 2
  }
}

// npx starts it through a link.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort())
  process.exitCode = await main(process.argv.slice(2), process.env, { stopped: stop.signal })
}
