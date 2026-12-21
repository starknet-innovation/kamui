# Publishing `@starknetfoundation/kamui-sdk`

`@starknetfoundation/kamui-sdk` is published to npm by the [sdk-package](../.github/workflows/sdk-package.yml) workflow, with [npm trusted publishing](https://docs.npmjs.com/trusted-publishers): GitHub Actions proves its identity to npm with a short-lived OIDC token, so no npm token is stored anywhere. Each published version carries a provenance attestation that links it to the commit and workflow run that built it.

## One-time setup

These are done once, by a person, outside this repository.

1. **Use the `starknetfoundation` npm org.** It already exists ([its packages](https://www.npmjs.com/settings/starknetfoundation/packages)). Whoever does step 3 needs publish rights in it; every member should have two-factor authentication on.
2. **Create the `npm` environment in GitHub.** In starknet-innovation/kamui: Settings, Environments, New environment, name `npm`.
   - Required reviewers: the people who approve a release. With "Prevent self-review" off (the current setting, one reviewer), the person who pushes the tag can approve it.
   - Deployment branches and tags: "Selected branches and tags", add the tag rule `sdk-v*`.
   - Add no secrets: the workflow does not use any.
3. **Publish a placeholder once, then link the trusted publisher.** npm only lets you configure a trusted publisher on a package that already exists. So that every real version still comes from the workflow with provenance, publish a throwaway `0.0.0` by hand with your own npm login and 2FA, from a clean checkout of `main`:

   ```sh
   cd sdk && bun install
   npm version 0.0.0 --no-git-tag-version
   npm publish --access public --no-provenance
   git checkout package.json
   npm deprecate @starknetfoundation/kamui-sdk@0.0.0 "placeholder, use 0.2.0 or later"
   ```

   A new package can take several minutes to appear on the public registry; until then `npm view` and `npm deprecate` answer 404, though the package already shows in `npm access list packages @starknetfoundation`.

   Then on npmjs.com, open `@starknetfoundation/kamui-sdk`, Settings, Trusted Publisher, GitHub Actions:
   - Organization or user: `starknet-innovation`
   - Repository: `kamui`
   - Workflow filename: `sdk-package.yml`
   - Environment name: `npm`

   On the same page, set Publishing access to "Require two-factor authentication and disallow tokens", so the workflow is the only way to publish from then on.

## Each release

1. In a pull request: bump `version` in `sdk/package.json`, date its entry in `sdk/CHANGELOG.md` (replace "unreleased"), and merge it to `main`.
2. Tag the merge commit and push the tag:

   ```sh
   git tag sdk-v0.2.0 <commit on main>
   git push origin sdk-v0.2.0
   ```

3. The workflow typechecks, runs the SDK tests, builds and checks the tarball, builds a Vite, Next.js and SvelteKit app with it (`scripts/check-bundlers.mjs`), then waits for a reviewer of the `npm` environment. Once approved, it publishes that tarball with `--provenance --access public`. A version with a prerelease part (`0.3.0-rc.1`) goes to the `next` dist-tag; any other to `latest`.

The workflow refuses a tag that does not equal `sdk-v` plus the version in `package.json`, a tag on a commit that is not on `main`, and a package marked `"private"`.

A published version cannot be republished. If something is wrong, deprecate it (`npm deprecate @starknetfoundation/kamui-sdk@<version> "<reason>"`) and release the next patch version.
