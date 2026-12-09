# Contributing to LivEye

Thanks for looking. LivEye is a small project run on a best-effort basis: issues are read, PRs are reviewed when there is time.

## Issues

- **Bugs:** say which city, what you saw, what you expected, and the browser. A screenshot helps.
- **Data problems** (a wrong stop, a missing line, a feed that stopped): name the city and the layer, and the source if you know it.
- **New cities or data sources:** open an issue first with the source, its licence and whether it needs a key.

## Pull requests

Welcome, especially for new cities and open data sources.

- Keep a PR to one thing. Explain what changed and how you tested it (which city, what you looked at).
- Run it locally: `npm install`, copy `.env.example` to `.env`, `npm start`, open http://localhost:3000. `CITIES=zurich` runs only the cities you name.
- Only open data whose licence allows display, with attribution in the in-app help (`public/help.js`).
- Never commit keys, tokens or `.env`. A source that needs a key reads it from an environment variable and is skipped without it.
- Match the existing style: plain ESM JavaScript, no build step, no new framework.

PRs never deploy anything: the hosted instance is deployed by the maintainers.

## Licence

By contributing you agree that your contribution is licensed under the AGPL-3.0, like the rest of the project.

## Security

Please don't open a public issue for a security problem: use GitHub's private vulnerability reporting on this repository.
