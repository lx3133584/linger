import { defineMessages } from "@/i18n/messages";

export const pluginsMessages = defineMessages("plugins", {
  title: "Plugins",
  importPlugin: "Import plugin",
  importingPlugin: "Importing…",
  computerLabel: "Computer",
  installedSection: "Installed",
  emptyTitle: "No plugins installed yet",
  emptyDescription:
    "Import a plugin .zip bundle in Linger Desktop to add a local ACP harness on this Computer.",
  desktopOnlyHint:
    "Open Linger Desktop on {computer} to import a local .zip plugin bundle.",
  offlineHint:
    "{computer} is offline. Connect it to import, configure, or toggle local plugins.",
  noComputersTitle: "Connect a Computer first",
  noComputersDescription:
    "Local ACP plugins run on your own Computer. Connect a Computer in Settings › Computers to manage plugins.",
  openComputers: "Open Computers",
  acpHarnessBadge: "ACP Harness",
  statusEnabled: "Enabled",
  statusDisabled: "Disabled",
  statusApiKeyRequired: "API key required",
  statusNotInstalled: "CLI not installed",
  statusNeedsAttention: "Needs attention",
  modelsLine: "Models: {models}",
  installCommandLine: "Install CLI: {command}",
  configureButton: "Configure",
  uninstallAria: "Uninstall {name}",
  enableAria: "Enable {name}",
  localExecutionSection: "Local plugin execution",
  allowUnverifiedTitle: "Allow unverified local plugins",
  allowUnverifiedDescription:
    "Allow community plugins to launch local ACP runtimes or stdio MCP servers on your Computer.",
  allowUnverifiedActiveNote:
    "Enabled local plugins can run child processes on your Computer.",
  importFailedFallback: "Could not import plugin bundle.",
});
