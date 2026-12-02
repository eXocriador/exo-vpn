# Contributing

Thanks for taking the time. Issues and pull requests are welcome; for a security problem see
[SECURITY.md](SECURITY.md) instead of opening an issue.

## Setup

Node 24 and npm. On Linux, macOS or WSL:

```bash
npm ci
npm run dev        # backend on :3000 with watch, Vite on :5173 proxying /api
```

Without `wg` and `xray` on PATH the backend runs in mock mode: keys are fake, nothing touches the network stack, and
the whole panel works. Sign in with the local admin password printed in the backend's log on first start.

## Before you open a pull request

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

CI runs the same, plus `npm audit` and a Docker build that starts the image.

- One change per pull request, with a test that fails without it. Tests boot the real server on a throwaway database
  and talk HTTP (`tests/helpers.ts`); mock only what the project does not own (an OIDC provider, say).
- Name a test by what a person observes ("a plain user cannot read another user's config").
- Keep the security invariants in [AGENTS.md](AGENTS.md) intact; a change that touches sign-in, sessions, the
  settings that reach `wg0.conf`, or the egress rules needs a test for the attack it guards against.
- UI text goes into both dictionaries in `src/frontend/i18n.tsx`; colours are tokens in `styles/tokens.css`, set for
  both themes.
- Comments explain a reason the code cannot show (a trap, an outside constraint), not what the code does.

## Commit messages

One line in the imperative, in English: `Refuse a REALITY port the panel already uses`.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
