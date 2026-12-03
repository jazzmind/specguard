import { registerExperiencePanel } from './experience-panel.js';
/**
 * SpecGuard VS Code / Cursor extension entry point.
 *
 * Registers all commands, the coverage tree view, drift file decorations,
 * and the status bar item. MCP registration for Cursor is also wired here.
 */
import * as vscode from 'vscode';
import { DEFAULT_WATCH_EXCLUDE, enabledGlobs, isExcludedPath } from './refresh-control.js';
import { initSettings } from './settings.js';
import { registerSettingsPanel } from './settings-panel.js';
import { refreshDashboardSettings } from './dashboard/panel.js';
import { CoverageProvider, WorkspaceProvider } from './sidebar.js';
import { PipelinesProvider } from './pipelines-view.js';
import { registerCommands } from './commands.js';
import { registerMcpForCursor } from './mcp-registration.js';
import { initWorkspaceState, onDidChangeActiveWorkspaceRoot } from './workspace-state.js';
import { resolveCliPath, setExtensionPath, spawnCli } from './dashboard/cli.js';
import { detectProjectConfig, setConfigRunner, type CliRunner } from './project-config.js';
import * as fs from 'fs';
import { expectedCliVersion, mismatchMessage, queryCliVersion } from './cli-version.js';
import { ApiHub } from './api/hub.js';
import { setHub } from './api/shared.js';
import { getActiveWorkspaceRoot } from './workspace-state.js';
import { watchCodeWorkspace } from './code-workspace.js';
import { registerPluginViews } from './plugins-view.js';
import { getPlugins, onDidChangePlugins } from './plugins-state.js';
import * as path from 'path';
import { openDocs, registerDocsCommands } from './docs-panel.js';
import { HelpProvider } from './help-view.js';

let statusBarItem: vscode.StatusBarItem | undefined;
let coverageProvider: CoverageProvider | undefined;

/** Runs the CLI the extension resolves (setting, local install, dev checkout or bundled) and collects what it printed. */
const cliRunner: CliRunner = async (args, cwd) => {
  try {
    const cli = await resolveCliPath(cwd);
    if (!cli) return { stdout: '', code: null };
    const lines: string[] = [];
    const code = await spawnCli(cli, args, cwd, (line) => lines.push(line)).promise;
    return { stdout: lines.join('\n'), code };
  } catch {
    return { stdout: '', code: null };
  }
};

/**
 * Whether this window has a SpecGuard project: a folder with its own config or workspace manifest, or one whose specs
 * live in an overlay repo (the CLI says so; asked only for folders without their own config, and only when an overlay
 * may apply). The extension also starts on `onStartupFinished`, so a window with no SpecGuard project must stay quiet.
 */
async function windowHasProject(): Promise<boolean> {
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  if (folders.some((f) => fs.existsSync(path.join(f, '.specguard', 'workspace.json')))) return true;
  for (const f of folders) if ((await detectProjectConfig(f)).configured) return true;
  return false;
}

/** Globs whose events are ignored: the user's `files.watcherExclude`, the built-in generated trees and `specguard.watchExclude`. */
function watchExcludeGlobs(): string[] {
  const own = vscode.workspace.getConfiguration('specguard').get<string[]>('watchExclude', DEFAULT_WATCH_EXCLUDE);
  const user = enabledGlobs(vscode.workspace.getConfiguration('files').get<Record<string, unknown>>('watcherExclude'));
  return [...DEFAULT_WATCH_EXCLUDE, ...(Array.isArray(own) ? own : []), ...user];
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  initSettings(context.secrets);
  registerExperiencePanel(context);
  registerSettingsPanel(context);
  initWorkspaceState(context);
  setExtensionPath(context.extensionPath);
  setConfigRunner(cliRunner);
  const relevant = await windowHasProject();

  // One connection to SpecGuard's API: the team server when configured and reachable, else a local `serve`.
  const hub = new ApiHub(context.secrets);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('specguard')) { refreshDashboardSettings(); coverageProvider?.requestRefresh(); } }),
    context.secrets.onDidChange(() => { hub.reset(); refreshDashboardSettings(); coverageProvider?.requestRefresh(); }),
  );
  setHub(hub);
  context.subscriptions.push(
    hub,
    { dispose: () => setHub(undefined) },
    hub.onDidChange(() => coverageProvider?.requestRefresh()),
    vscode.commands.registerCommand('specguard.signIn', async (selectedRoot?: string) => {
      const root = selectedRoot ?? getActiveWorkspaceRoot();
      if (root) await hub.signIn(root);
      else void vscode.window.showErrorMessage('SpecGuard: open a workspace folder first.');
    }),
    vscode.commands.registerCommand('specguard.signOut', async () => {
      const root = getActiveWorkspaceRoot();
      if (root) await hub.signOut(root);
    }),
  );

  // Coverage tree view
  coverageProvider = new CoverageProvider();
  const workspaceTree = vscode.window.createTreeView('specguard.workspaceView', {
    treeDataProvider: new WorkspaceProvider(coverageProvider),
    showCollapseAll: true,
  });
  workspaceTree.description = `v${context.extension.packageJSON.version}`;
  context.subscriptions.push(workspaceTree);
  const treeView = vscode.window.createTreeView('specguard.coverageView', {
    treeDataProvider: coverageProvider,
    showCollapseAll: true,
  });
  treeView.description = `v${context.extension.packageJSON.version}`;
  context.subscriptions.push(treeView);

  // Pipelines tree view
  const pipelinesProvider = new PipelinesProvider();
  const pipelinesView = vscode.window.createTreeView('specguard.pipelinesView', {
    treeDataProvider: pipelinesProvider,
    showCollapseAll: false,
  });
  context.subscriptions.push(pipelinesView);

  // Plugins view; the Pipelines view follows which plugins are on.
  const syncPipelines = async (): Promise<void> => {
    const root = getActiveWorkspaceRoot();
    pipelinesProvider.setPluginRows(root ? (await getPlugins(root)).rows : undefined);
  };
  registerPluginViews(context, hub, () => void coverageProvider?.refresh());
  context.subscriptions.push(onDidChangePlugins(() => void syncPipelines()));
  context.subscriptions.push(onDidChangeActiveWorkspaceRoot(() => void syncPipelines()));
  void syncPipelines();

  // Help & Docs: the shipped documentation, its sidebar view, and the Help action of the tree views.
  registerDocsCommands(context);
  context.subscriptions.push(
    vscode.window.createTreeView('specguard.helpView', { treeDataProvider: new HelpProvider() }),
    ...(['coverage', 'pipelines', 'plugins'] as const).map((view) =>
      vscode.commands.registerCommand(`specguard.help.${view}`, () => openDocs(context, `sidebar.${view}`))),
  );

  // Status bar: shows "SpecGuard: 82%" or similar
  const config = vscode.workspace.getConfiguration('specguard');
  if (relevant && config.get<boolean>('showStatusBar', true)) {
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
    statusBarItem.command = 'specguard.status';
    statusBarItem.text = '$(shield) SpecGuard';
    statusBarItem.tooltip = 'SpecGuard — click to view spec coverage';
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);
  }

  // Commands (includes specguard.updateProject)
  registerCommands(context, coverageProvider, statusBarItem);

  // Auto-refresh on spec file changes: debounced and single-flight (see refresh-control.ts), generated trees ignored,
  // and switched on or off live when `specguard.autoRefresh` changes.
  let watcher: vscode.FileSystemWatcher | undefined;
  const stopWatching = (): void => { watcher?.dispose(); watcher = undefined; };
  const syncWatcher = (): void => {
    const on = relevant && vscode.workspace.getConfiguration('specguard').get<boolean>('autoRefresh', true);
    if (!on) { stopWatching(); return; }
    if (watcher) return;
    const w = vscode.workspace.createFileSystemWatcher('**/specs/**/*.md');
    const onEvent = (uri: vscode.Uri): void => {
      if (isExcludedPath(uri.fsPath, watchExcludeGlobs())) return;
      coverageProvider?.requestRefresh();
    };
    w.onDidChange(onEvent);
    w.onDidCreate(onEvent);
    w.onDidDelete(onEvent);
    watcher = w;
  };
  syncWatcher();
  context.subscriptions.push(
    { dispose: stopWatching },
    { dispose: () => coverageProvider?.dispose() },
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('specguard.autoRefresh')) syncWatcher(); }),
  );

  // Initial coverage load (non-blocking)
  void coverageProvider.refresh();

  // Keep the workspace manifest in step with the open .code-workspace file.
  watchCodeWorkspace(context, () => coverageProvider?.requestRefresh());

  // Nothing below is for a window that has no SpecGuard project (the extension also starts on `onStartupFinished`).
  if (!relevant) return;

  // Warn (once per session) when an installed CLI is not the version this extension was built for.
  void warnOnCliMismatch(context);

  // Offer MCP registration to new users
  await maybeOfferMcpRegistration(context);
}

async function warnOnCliMismatch(context: vscode.ExtensionContext): Promise<void> {
  try {
    const ws = getActiveWorkspaceRoot();
    const expected = expectedCliVersion();
    if (!ws || !expected) return;
    const cliPath = await resolveCliPath(ws);
    if (!cliPath || cliPath.endsWith('.ts')) return; // nothing found, or a dev checkout
    const bundled = path.join(context.extensionPath, 'dist', 'cli.js');
    if (path.resolve(cliPath) === path.resolve(bundled)) return; // the bundled CLI matches by construction
    const message = mismatchMessage(await queryCliVersion(cliPath, ws), expected);
    if (message) void vscode.window.showWarningMessage(message);
  } catch {
    /* a version check must never break activation */
  }
}

export function deactivate(): void {
  statusBarItem?.dispose();
}

async function maybeOfferMcpRegistration(context: vscode.ExtensionContext): Promise<void> {
  const offered = context.globalState.get<boolean>('specguard.mcpOfferShown', false);
  if (offered) return;

  const isCursor = vscode.env.appName.toLowerCase().includes('cursor');
  if (!isCursor) return;

  await context.globalState.update('specguard.mcpOfferShown', true);

  const action = await vscode.window.showInformationMessage(
    'SpecGuard: Register the MCP server with Cursor so AI agents can use specguard tools directly?',
    'Register',
    'Not now',
  );
  if (action === 'Register') {
    await registerMcpForCursor();
  }
}
