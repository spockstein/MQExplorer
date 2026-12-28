# Contributing to MQ Explorer

You need Node.js 22, Docker and VS Code.

```sh
npm ci
npm run test:unit
```

Press F5 in VS Code to start the extension in a second window.

## Tests

| Command | What it needs |
| --- | --- |
| `npm run lint` | Nothing |
| `npm run test:unit` | Nothing. Azure and AWS sign-in run against mocks in `src/test/support` |
| `npm run test:brokers` | All brokers from `test-env` |
| `npm run test:app` | RabbitMQ from `test-env`. Opens a VS Code window |

Start the brokers with `docker compose -f test-env/docker-compose.yml up -d`. They need about 4 GB of memory. The files accept the licenses of the IBM MQ, SQL Server and Service Bus emulator images for you, so read those first.

To run one broker file:

```sh
npx tsc -p . && node --test out/test/brokers/rabbitmq.broker.js
```

The Service Bus tests run one file at a time, because the emulator pauses for about 30 seconds after every 1,000 sends. The 1,000-message tests take several minutes there.

## Where things are

| Folder | Contents |
| --- | --- |
| `src/core` | Logic without VS Code or a broker, so it can be unit tested. Must not import `vscode` |
| `src/providers` | One provider per broker, all behind `IMQProvider` |
| `src/services` | Connections, the safety guard, the audit log |
| `src/views`, `media` | Tree, Watch and pages |
| `src/test/brokers` | Tests against real brokers |

## Packages

The IBM MQ client differs per system, so a release has three packages with the same version. Run the **Packages** workflow on GitHub, download the three files, and publish them together:

```sh
npx @vscode/vsce publish --packagePath mqexplorer-*-win32-x64.vsix mqexplorer-*-linux-x64.vsix mqexplorer-*-universal.vsix
```

Never publish without the universal one. macOS and all other systems use it.

## Rules that protect messages

1. **Send, confirm, then remove.** Never the other way round. `src/core/bulkRunner.ts` does this for every broker.
2. **Everything goes through the safety guard.** `ConnectionManager.getProvider()` returns a guarded provider. A new method counts as a write until you list it in `src/core/safetyPolicy.ts`.
3. **Say what really happened.** Report partial results, and never show an unknown count as 0.
4. **Hide what a broker cannot do.** Do not pretend that it worked.
5. **Broker data is text, never HTML.** Lint blocks `innerHTML` in `media`.

A change to how messages are read, sent or removed needs a test against the real broker.
