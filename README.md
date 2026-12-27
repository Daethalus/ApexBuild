# ApexBuild

A self-hosted workspace for AI agents, as one process. [The plan and the contracts between its parts](docs/architecture.md).

## Development

Node 24 or newer.

```sh
npm install
npm run typecheck
npm test
npm run dev
```

One package at a time: `npm test -w @apex/worker`.
