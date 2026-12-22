# Building the extension

Use the Node version in `.nvmrc` (for example, with `nvm use`), and the npm that comes with it.

To develop the Quarto VS Code extension, clone the quarto mono-repo, run `npm install` at top level, then run the `npm run dev-vscode` command:

```sh
npm install         # install dependencies
npm run dev-vscode  # run development/debug version of extension
```

Run the extension tests with the command below. Pass `vscode-test` options after `--`, for example `npm run test-vscode -- --label main --grep pattern`.

```sh
npm run test-vscode # compile the test files and run them with the vscode-test CLI
```

The Positron-specific integration tests (`src/test/positron/`) exercise Positron API code paths that vanilla VS Code can't reach. They run inside a downloaded Positron build rather than VS Code:

```sh
npm run test-positron # build the tests and run them inside Positron
```

Set `POSITRON_CHANNEL=daily` to test against a daily build (default: `stable`).

Install the dev version of the extension in VS Code or Positron with:

```sh
npm run install-vscode
npm run install-positron
```

# Debugging the extension

The extension must have been built in dev mode (see the build section). The `dev` build flag is essential for debugging:

- It disables minifying and generates source maps from generated JS files to source TS files. The source maps allow you to set breakpoints in our TS files and step through them.

- It causes the LSP node process to be spawned in debug mode. This allows VS Code or another debugger to connect to the LSP via a special port.

Here is the process:

- Let `npm run dev-vscode` run in the background somewhere.

- Open the repository root in VS Code or Positron and go to the `Run and debug` pane.

- Run the `Run VS Code Extension` to open the dev version of the extension in a new window.

  Alternatively, open the `apps/vscode` folder and run `Run Extension`. Its pre-launch task starts `npm run dev-vscode` for you and waits for the first build.

- If you need to set breakpoints in the LSP, you'll have to select the launch configuration `Attach to VS Code LSP server` and run that as well. You should see your LSP breakpoints bind (go from grayed out to red dots) as soon as the debugger is attached to the LSP.

  Note that if you close the dev window and stop the extension debugging session, you'll have to manually close the LSP debugging session.

# Releasing and Publishing

You can find [the releases of this repository here](https://github.com/quarto-dev/quarto/releases).

The VSCode extension is published on the [Microsoft Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=quarto.quarto) as well as the [Open VSX Registry](https://open-vsx.org/extension/quarto/quarto).

Here are the steps for making a release and publishing:

1. Note the version in `apps/vscode/package.json`.
2. Check that the topmost version in `apps/vscode/CHANGELOG.md` matches the version you saw in `apps/vscode/package.json`. Next to that version number, it should say "(Unreleased)". Replace "(Unreleased)" with "(Release on YYYY-MM-DD)" with the current date filled in. Please also ensure that the changelog includes descriptions of all the changes in the release. [example PR](https://github.com/quarto-dev/quarto/pull/794/files).
3. Open the ["Publish VSCode Extension to Marketplaces" workflow page](https://github.com/quarto-dev/quarto/actions/workflows/publish.yaml) and run the workflow, after checking the box to confirm that the version and changelog are up-to-date. [example workflow run](https://github.com/quarto-dev/quarto/actions/runs/17108094709/job/48522198389).
   The workflow packages the extension once (with the `build.yaml` workflow and the repo's own `@vscode/vsce`), publishes that VSIX to each marketplace in a separate job (`vsce publish` and `ovsx publish`), and then creates a GitHub release with the VSIX attached.
4. If the action was successful, then it will have published the extension to both marketplaces and also created a new release. Navigate to the [releases page](https://github.com/quarto-dev/quarto/releases) and edit the description of your release to contain the same bullet points as the changelog for that version.
5. To prepare for next release, please now bump the minor version in `apps/vscode/package.json` and add a new heading in `apps/vscode/CHANGELOG.md` with that bumped version number next to "(Unreleased)". [example PR](https://github.com/quarto-dev/quarto/pull/795/files).

The circle of life, er, I mean, releasing and publishing is now complete.

## Troubleshooting Releasing and Publishing

### The "Publish VSCode Extension to Marketplaces" workflow failed
Check the logs of the action run to see which publish job failed. The two marketplaces authenticate in different ways:

- **Visual Studio Marketplace**: The workflow uses OIDC trusted publishing (`vsce publish --oidc`), so there is no key that can expire. If authentication fails, check that the `publish-vscode-marketplace` job still has the `id-token: write` permission, and that the trusted publishing configuration for the extension on the marketplace still matches this repository and workflow. Contact [Julia](https://github.com/juliasilge) for help with the marketplace configuration.
- **Open VSX Registry**: The workflow uses an access token, stored in the `OPEN_VSX_TOKEN` repository secret. If authentication fails, the token may be expired or revoked. Create a new token and update the secret.

Once the problem is fixed, use "Re-run failed jobs" on the workflow run. If the fix changed the workflow file or other code in the repository, start a new workflow run instead, because a re-run uses the original commit. Both publish jobs pass `--skip-duplicate`, so a marketplace that already has this version is skipped rather than failing the run, and the GitHub release is created only after both publish jobs succeed.
