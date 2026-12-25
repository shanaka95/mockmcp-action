// The smallest client there is: calls the tools it is told to, one after the other.
const { MOCKMCP_URL: url, MOCKMCP_TOKEN: token } = process.env
for (const [place, name] of process.argv.slice(2).entries()) {
  const answer = await fetch(url, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: place + 1, method: 'tools/call', params: { name, arguments: {} } }),
  })
  console.log(name, answer.status, await answer.text())
  if (!answer.ok) process.exitCode = 1
}
