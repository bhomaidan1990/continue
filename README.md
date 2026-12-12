# Continue for VS Code

This fork contains the Continue Visual Studio Code extension.

## Download a release

Download the latest prebuilt Linux x64 VSIX from [GitHub Releases](https://github.com/bhomaidan1990/continue/releases/latest), then install it using **Extensions** → **…** → **Install from VSIX…**. Merged PRs are tagged and released from their Conventional Commit titles: `feat:` creates a minor release, `fix:`/`ci:`/`docs:` create a patch release, and `BREAKING CHANGE:` creates a major release.

## Build locally

Requirements: Node.js **20.20.1** (see `.nvmrc`), npm, and Git.

From the repository root:

```bash
# Build shared packages
node scripts/build-packages.js

# Install core dependencies
cd core && npm ci && cd ..

# Build the webview
cd gui && npm ci && npm run build && cd ..

# Prepare and package the VS Code extension
cd extensions/vscode
npm ci
npm run prepackage
npm run package
```

The VSIX is created in `extensions/vscode/build/`.

## Install in VS Code

In VS Code, open **Extensions** → **…** → **Install from VSIX…**, then select the generated `.vsix` file. Alternatively, from the repository root:

```bash
code --install-extension extensions/vscode/build/continue-*.vsix
```

Restart or reload VS Code after installation.
