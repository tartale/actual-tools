# Runway

A self-hosted retirement and budgeting companion app for
[Actual Budget](https://actualbudget.org), plus a handful of command-line
tools. The app also works on its own, without Actual.

CLI features:
- Bulk budget edits
- Spending-anomaly detection

App features:
- Two modes: "Linked" or "Detached"
- "Linked" mode:
  - Connects to your running instance of Actual Budget and the [Actual Budget REST API](https://github.com/jhonderson/actual-http-api) companion service
  - Provides a UI for bulk budget edits, with a live preview
  - Retirement/FIRE planning and projections against your real accounts
- "Detached" mode:
  - Fully independent, no Actual Budget instance required
  - Stateless; all values entered are retained client-side (browser storage)
  - Allows manual entry of accounts/projected expenses
  - Provides support for importing CSV/TSV files

Retirement/FIRE charts track projected expenses against projected account balances, identifying accessible/inaccessible funds. The Bridge chart marks ages of significant changes: a Rule of 55 boost, debt payoffs, or retirement income kicking in.

![Retirement page](docs/images/retirement.png)

Bulk budget edits with a live preview, styled after Actual's own budget
table:

![Budget page](docs/images/budget.png)

## Getting Started

### Before you start

- For both "linked" and "detached" modes:

  - [Docker](https://docs.docker.com/get-docker/) installed and running.

- For "linked" mode only:
   - A self-hosted Actual Budget server already running, with a budget open
    on it. 
  - A self-hosted [Actual Budget REST API](https://github.com/jhonderson/actual-http-api)
    server deployed and pointed at that Actual server.
  - Your budget's **Sync ID**, found under Settings → Show advanced
    settings in Actual itself, and the **API key** you set for your
    actual-http-api server (its own `API_KEY` environment variable — not
    something Actual generates).

Once you have those, start the container:

```sh
./runway service start
```

1. Open **http://localhost:4276** in your browser.
2. If you have an Actual Budget server, log in with your Actual Budget REST API server's own **URL**, your budget's **Sync ID**, and the **API key** you set for that server. If you don't have an Actual Budget server, choose **Import files** and upload a plain CSV/TSV of your account balances (importing transactions is optional)

Just want to try the calculator with made-up numbers and no data at all?
`./runway service start --mode detached` starts a completely separate,
always-on deployment in its own container and on its own port (`4277` by
default). It has no connection to any external service, and the server
enforces that: nothing is sent anywhere and nothing is stored on the
server. Your plan and account list live only in the browser's own local
storage.

Check on it any time with `./runway service status`, stop it with
`./runway service stop`.

### Building it from source

```sh
git clone https://github.com/tartale/runway.git
cd runway
./runway build image
```

### Running it from the Claude sandbox

This repo includes a [Claude Code sandbox](https://github.com/tartale/claude-sandbox) that starts the
app for you, with nothing to configure. You need Docker running and a Claude account. From a clone of
this repo:

```sh
.claude/sandbox/run.sh
```

The first run may build the sandbox image, which takes a while. Once Claude has started, open
**http://localhost:4277** for "detached" mode or **http://localhost:4276** for "linked" mode. Only
your own computer can reach them. The app stops when you exit Claude; use
`.claude/sandbox/start.sh` instead to keep it running in the background.

Detailed documentation on the CLI tools, the Runway app, file formats, and
development notes can be found in
[docs/reference.md](docs/reference.md).

**A note on security**: this app has no login of its own protecting it on
the network — anyone who can reach its port can open it and use your
saved Actual login. That's a deliberate tradeoff for a simple, single-user
home setup, not an oversight. Keep it on a trusted home network, and never
expose it to the public internet without adding real authentication first.
