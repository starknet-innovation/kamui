# Publishing `@starknetfoundation/kamui-expo`

The [expo-package](../../.github/workflows/expo-package.yml) workflow publishes the package from a tag, the way [the SDK](../../sdk/PUBLISHING.md) is published: npm trusted publishing, so no npm token is stored anywhere, a provenance attestation, and a reviewer in the `npm` environment.

## One-time setup

Done once, by a person, outside this repository. The npm org and the `npm` environment already exist. Do step 3 only when the release can follow within two days: npm drops a trusted publisher that has not published by then, and it has to be entered again.

1. **Let the environment accept this package's tags.** In starknet-innovation/kamui: Settings, Environments, `npm`, Deployment branches and tags, add the tag rule `expo-v*`. Keep the reviewers as they are, and add no secrets.
2. **Publish a placeholder.** npm lets you name a trusted publisher only on a package that exists. With your own npm login and two-factor authentication, from an empty folder, so that no code of ours is published by hand:

   ```sh
   mkdir kamui-expo-placeholder && cd kamui-expo-placeholder
   echo '{"name":"@starknetfoundation/kamui-expo","version":"0.0.0","description":"Placeholder","license":"MIT"}' > package.json
   npm publish --access public
   npm deprecate @starknetfoundation/kamui-expo@0.0.0 "placeholder, use 0.1.0 or later"
   ```

   A new package can take several minutes to appear. Until then `npm deprecate` answers 404.
3. **Name the trusted publisher.** On npmjs.com, open the package, Settings, Trusted Publisher, GitHub Actions: organization `starknet-innovation`, repository `kamui`, workflow `expo-package.yml`, environment `npm`. Under Allowed actions, allow `npm publish`, not only `npm stage publish`: the workflow uses it. On the same page, set Publishing access to "Require two-factor authentication and disallow tokens".

## Each release

1. In a pull request: set `version` in `package.json`, date its entry in `CHANGELOG.md`, and merge it to `main`.
2. Tag the merge commit and push the tag:

   ```sh
   git tag expo-v0.1.0 <commit on main>
   git push origin expo-v0.1.0
   ```

3. The workflow typechecks, tests and packs the package, builds the example app for iOS and Android with that tarball, then waits for a reviewer of the `npm` environment. Once approved, it publishes the tarball it checked. A version with a prerelease part (`0.2.0-rc.1`) goes to the `next` dist-tag, any other to `latest`.

It refuses a tag that is not `expo-v` plus the version in `package.json`, a tag on a commit that is not on `main`, and a package marked `"private"`.

The package needs an SDK version that is on npm: publish the SDK first when a release uses something new in it.
