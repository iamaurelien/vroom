# Contributing

Thank you for your interest in Vroom. The product name, license and public release are decided by the maintainer; please do not change the license or add affiliation with Tesla, Inc.

## Development

- Node 24 is required.
- `npm install`, then `npm run dev:mock` for a local UI with fixture data.
- `npm test`, `npm run typecheck` and `npm run lint` must stay green.
- Do not commit secrets, tokens, keys, certificates, `.env` files, databases, real vehicle identifiers, or personal hostnames. Use `example.duckdns.org` and the synthetic fixture VIN in docs and tests.

## Pull requests

- Work on a feature branch and open a pull request against `main`.
- Keep changes focused. Update tests and docs with the code.
- User-facing copy, comments and tests are in English. Locale and time zone are configuration, not hard-coded product language.

## Releasing

This project follows [Semantic Versioning](https://semver.org/) and [Keep a Changelog](https://keepachangelog.com/).

1. On a release branch, bump the `version` field in `package.json` (and `package-lock.json`).
2. Move the entries under `## [Unreleased]` in `CHANGELOG.md` into a new `## [X.Y.Z] - YYYY-MM-DD` section, and leave an empty `[Unreleased]` section. Update the comparison links at the bottom of the file.
3. Open a pull request, wait for CI, and merge it into `main`.
4. Tag the merge commit as `vX.Y.Z` and push the tag:

   ```sh
   git tag -a vX.Y.Z <merge-sha> -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

   Or run the "Release" workflow on `main` from the Actions tab: it creates the tag from the version in `package.json`.

5. Pushing the tag creates a GitHub Release. The notes are taken from that version's section in `CHANGELOG.md`.

Do not tag a commit that has not been merged into `main`.

## Security

Please see [SECURITY.md](SECURITY.md) for vulnerability reports. Do not file public issues for undisclosed vulnerabilities.
