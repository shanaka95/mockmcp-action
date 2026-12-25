# Test an AI agent against its own mock MCP server

A GitHub Action, and a command for any other pipeline. Your test gets a copy of a [MockMCP](https://mockmcp.com) server to itself: with its own address, counters and log, gone when the test ends. Then the calls your agent made are compared with those you expect, and the build fails when they differ.

```yaml
name: agent
on: [push]

jobs:
  refunds:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: npm ci
      - uses: shanaka95/mockmcp-action@v1
        with:
          server: ${{ vars.MOCKMCP_SERVER }}
          api-key: ${{ secrets.MOCKMCP_API_KEY }}
          expect: |
            { "calls": [
                { "tool": "refund", "times": { "min": 1, "max": 1 } },
                { "tool": "delete_order", "times": { "max": 0 } } ] }
          run: npm test
```

Your test finds the copy in two variables: `MOCKMCP_URL` is its address, and `MOCKMCP_TOKEN` opens it (`Authorization: Bearer …`). Point your agent there in place of the real server.

## Anywhere else

```bash
export MOCKMCP_API_KEY=…
npx -y github:shanaka95/mockmcp-action run --server YOUR_SERVER_ID --expect calls.json -- npm test
```

It needs Node 20 or newer and has no dependencies. It ends with 0 when the test passed and the calls were those expected, with 1 when not, and with 2 when it could not run.

## Options

| Action | Command | Does |
|---|---|---|
| `server` | `--server` | The server to copy: the part of its address after `/servers/` |
| `api-key` | `MOCKMCP_API_KEY` | A key from [Access](https://mockmcp.com/app/access) with the rights to test servers and to read logs |
| `run` | after `--` | The command that runs your test |
| `expect` | `--expect` | [The calls you expect](https://mockmcp.com/docs/ci#say-which-calls-you-expect), as JSON or a file with it |
| `scenario` | `--scenario` | Switches on [a failure](https://mockmcp.com/docs/test-error-handling) in the copy |
| `times`, `min-pass` | `--times`, `--min-pass` | Runs the test several times, and passes when enough of them did |
| `case` | `--case` | What the test is called. In a pipeline: the job |
| – | `--run` | What belongs together. In a pipeline: its number |
| `minutes` | `--minutes` | When a test is stopped, 5 to 240 (60) |
| `junit` | `--junit` | Writes a file for a test report |

What your command leaves running is stopped when the command ends, so that it calls nothing while the calls are compared. On Windows only the command itself is stopped.

A key is a secret: GitHub gives none to pull requests from forks, so the action cannot run for them.

[How it works](https://mockmcp.com/docs/ci) · [How many copies there can be at once](https://mockmcp.com/docs/free-and-pro)
