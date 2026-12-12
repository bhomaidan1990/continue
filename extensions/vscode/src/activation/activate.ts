import { getContinueRcPath, getTsConfigPath } from "core/util/paths";
import * as vscode from "vscode";

import { VsCodeExtension } from "../extension/VsCodeExtension";
import { isUnsupportedPlatform } from "../util/util";

import { GlobalContext } from "core/util/GlobalContext";
import { VsCodeContinueApi } from "./api";
import setupInlineTips from "./InlineTipManager";

export async function activateExtension(context: vscode.ExtensionContext) {
  const platformCheck = isUnsupportedPlatform();
  const globalContext = new GlobalContext();
  const hasShownUnsupportedPlatformWarning = globalContext.get(
    "hasShownUnsupportedPlatformWarning",
  );

  if (platformCheck.isUnsupported && !hasShownUnsupportedPlatformWarning) {
    const platformTarget = "windows-arm64";

    globalContext.update("hasShownUnsupportedPlatformWarning", true);
    void vscode.window.showInformationMessage(
      `Continue detected that you are using ${platformTarget}. Due to native dependencies, Continue may not be able to start`,
    );
  }

  // Add necessary files
  getTsConfigPath();
  getContinueRcPath();

  // Register commands and providers
  setupInlineTips(context);

  const vscodeExtension = new VsCodeExtension(context);

  // Load Continue configuration
  if (!context.globalState.get("hasBeenInstalled")) {
    void context.globalState.update("hasBeenInstalled", true);
  }

  // The yaml.schemas setting is contributed by Red Hat's YAML extension.
  // Keep YAML support optional: Continue must still activate when it is absent.
  const yamlExtension = vscode.extensions.getExtension("redhat.vscode-yaml");
  if (yamlExtension) {
    try {
      if (!yamlExtension.isActive) {
        await yamlExtension.activate();
      }

      const yamlMatcher = ".continue/**/*.yaml";
      const yamlConfig = vscode.workspace.getConfiguration("yaml");
      const yamlSchemas = yamlConfig.get<Record<string, string[]>>(
        "schemas",
        {},
      );
      const newPath = vscode.Uri.joinPath(
        context.extension.extensionUri,
        "config-yaml-schema.json",
      ).toString();

      const schemasWithoutStaleContinueEntries = Object.fromEntries(
        Object.entries(yamlSchemas).filter(
          ([schemaPath]) => !schemaPath.includes("config-yaml-schema.json"),
        ),
      );

      await yamlConfig.update(
        "schemas",
        {
          ...schemasWithoutStaleContinueEntries,
          [newPath]: [yamlMatcher],
        },
        vscode.ConfigurationTarget.Global,
      );
    } catch (error) {
      console.warn("Continue could not register its YAML schema:", error);
    }
  }

  const api = new VsCodeContinueApi(vscodeExtension);
  const continuePublicApi = {
    registerCustomContextProvider: api.registerCustomContextProvider.bind(api),
  };

  // 'export' public api-surface
  // or entire extension for testing
  return process.env.NODE_ENV === "test"
    ? {
        ...continuePublicApi,
        extension: vscodeExtension,
      }
    : continuePublicApi;
}
