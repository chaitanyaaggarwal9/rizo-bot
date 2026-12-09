// Rizo — Copyright (c) 2026 Chaitanya Aggarwal
// Licensed under the Apache License, Version 2.0, modified by the
// Commons Clause (no resale) — see LICENSE for the full terms.

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { callOpenRouter, callWithFallback, CallOptions, ChatMessage, ContentPart, ToolCall, Usage } from '../api/openrouter';
import { detectTaskType, TaskType } from '../routing/modelRouter';
import { freeChainForTaskType } from '../models/freeModels';
import { loadSkillsContent } from '../prompt/skillsLoader';
import { mentionsRizoLang } from '../prompt/skillKeywords';
import { ToolDefinition, TOOLS, executeTool, runCheckCommand, summarizeToolCall, summarizeToolResult, toolRoots } from '../tools/tools';
import { AgentDefinition, listSkillFiles, loadAgentDefinitions, validateTeam } from '../team/agentDefinition';
import { addUsage, runTeam, TeamRunResult } from '../team/teamRun';
import { GateFileState, GateResult, parseGateFile, runGate } from '../team/gate';
import { readChangedFile, readGateFile, readRizoFile } from '../team/gateFiles';
import { MAX_TEAM_FILE_BYTES, parseTeamFile, withExtraWritePaths } from '../team/teamFile';
import { DEFAULT_MAX_TEAM_COST_USD, makeAgentRunner, summarizeTeamRun, teamBackground, teamEventForView } from '../team/teamSession';
import { expandSlashCommand } from '../prompt/slashCommands';
import { loadProjectInstructions, projectInstructionsPath } from '../prompt/projectInstructions';
import {
  PROVIDERS,
  EFFORT_LEVELS,
  EffortLevel,
  DEFAULT_EFFORT,
  defaultModelForProvider,
  startingModelForProvider,
  isValidProviderModel,
  findVariant,
  supportsReasoning,
  belongsToProvider,
  modelSupportsVision,
  effortForTier,
} from '../models/providers';
import { estimateStartingTier } from '../routing/complexityEstimator';
import { detectStruggle } from '../routing/struggleDetector';
import { estimateCost } from '../api/pricing';
import { getUsage, recordUsage } from '../storage/usageStore';
import {
  ThreadData,
  StoredMessage,
  DEFAULT_THREAD_NAME,
  listThreads,
  createThread,
  loadThread,
  saveThreadMessages,
  renameThread,
  deleteThread,
  restoreThread,
  deriveThreadName,
  updateThreadSummary,
  setThreadModel,
  setThreadEffort,
  upgradeThreadTaskType,
  sumThreadTokens,
  sumThreadCost,
} from '../storage/threadStore';
import { frameProjectNotes, isValidThreadId } from '../safety/permissions';
import { approvedGateChecks, approvedProjectNotes, approvedTeamPaths, getFolderGrants, requestFolderGrants } from './trustPrompts';
import { connectedProviderCatalog, getConnectedProvider } from './connectedProviders';
import { buildChatHtml, openRouterProviderCatalog } from './webviewHtml';
import { IncomingAttachment, isIncomingAttachment, readAttachmentFile, gitignoreExcludeGlobs } from '../agent/attachments';
import { findMentionedPaths } from '../agent/folderMentions';
import { contentToPlainText, planSummary, SUMMARY_MODEL } from '../agent/summarizer';
import { TurnTracker } from '../agent/turnTracker';
import {
  changedSince,
  deleteCheckpoint,
  deleteThreadCheckpoints,
  loadCheckpoint,
  rewind,
  saveCheckpoint,
  TurnCheckpoint,
} from '../agent/checkpoints';
import { resolveWithinRoots, safeWriteFile } from '../safety/pathPolicy';
import { getMcpManager } from '../mcp/mcpManager';
import { READ_ONLY_TOOLS, writeNotApplied } from '../tools/toolAccess';
import { AgentLoopResult, planModeRefusal, runAgentLoop, stepLimitReply } from '../agent/agentLoop';
import type { AgentRunResult, RunAgentOptions } from '../team/runAgent';
import { formatPrice, getCachedCatalog, getCatalog, getMaxOutputTokens, shortModelName } from '../api/modelCatalog';

export const SECRET_KEY = 'rizo.openRouterApiKey';

// team: the agent team (team/) answers instead of one model.
type TurnMode = 'act' | 'plan' | 'team';
// Plan mode offers only the tools in READ_ONLY_TOOLS (tools/toolAccess.ts).
// Holds one thread — the most recently deleted, cleared once restored.
// Not a stack: only the last deletion is recoverable.
const LAST_DELETED_THREAD_KEY = 'rizo.lastDeletedThread';

// Cheapest available model — summarizing old history is internal
// housekeeping, not a user-facing reply, so it shouldn't use the
// thread's own (possibly expensive) model.


export class ChatPanel {
  public static currentPanel: ChatPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly context: vscode.ExtensionContext;
  private disposables: vscode.Disposable[] = [];
  private activeThreadId: string;
  // Running turns: one AbortController each, and one-at-a-time per thread.
  private readonly turns = new TurnTracker();
  private disposed = false;
  // Resolves once the webview sends 'ready' — a postMessage sent before
  // then (e.g. addFileToThread invoked before Rizo's first open) would
  // otherwise race past the listener and silently do nothing.
  private readonly ready: Promise<void>;
  private resolveReady!: () => void;

  public static createOrShow(context: vscode.ExtensionContext) {
    if (ChatPanel.currentPanel) {
      ChatPanel.currentPanel.panel.reveal();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'rizoChat',
      'Rizo',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        // Needed for webview.asWebviewUri() to serve assets/mascot.png —
        // without it, asWebviewUri can't resolve paths and the image
        // would need base64-inlining into the HTML instead.
        localResourceRoots: [
          vscode.Uri.file(path.join(context.extensionPath, 'media')),
          vscode.Uri.file(path.join(context.extensionPath, 'assets')),
        ],
      },
    );
    // Without this the tab shows plain text instead of an icon.
    panel.iconPath = vscode.Uri.file(path.join(context.extensionPath, 'icon.png'));

    ChatPanel.currentPanel = new ChatPanel(panel, context);
  }

  // Always prompts, unlike getApiKey() (only prompts if nothing's
  // stored) — the explicit "change my key" path from the command
  // palette or Settings panel. A cancelled/empty prompt leaves the
  // stored key untouched.
  public static async changeApiKey(context: vscode.ExtensionContext): Promise<boolean> {
    const key = await vscode.window.showInputBox({
      prompt: 'Enter your OpenRouter API key (get one at openrouter.ai/keys)',
      password: true,
      ignoreFocusOut: true,
    });
    if (!key) return false;
    await context.secrets.store(SECRET_KEY, key.trim());
    return true;
  }

  private constructor(panel: vscode.WebviewPanel, context: vscode.ExtensionContext) {
    this.panel = panel;
    this.context = context;
    this.ready = new Promise((resolve) => { this.resolveReady = resolve; });

    // Pick up the most recently updated thread, or create one if this is
    // the first time the panel has ever been opened.
    const threads = listThreads(context);
    this.activeThreadId = threads.length > 0 ? threads[0].id : createThread(context).id;

    this.panel.webview.html = this.getHtml();

    this.panel.webview.onDidReceiveMessage(
      async (message) => {
        // One bad message (or a failed settings/thread write) must not
        // become an unhandled rejection with no feedback.
        try {
          await this.routeMessage(message);
        } catch (err: any) {
          void vscode.window.showErrorMessage(`Rizo: ${err?.message ?? String(err)}`);
        }
      },
      null,
      this.disposables,
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  private async routeMessage(message: any) {
    if (!message || typeof message !== 'object') return;
        switch (message.type) {
          case 'ready':
            this.sendInit();
            this.resolveReady();
            break;
          case 'send': {
            // Fields from the webview are checked, not trusted.
            if (typeof message.text !== 'string' || typeof message.turnId !== 'string') break;
            const attachments: IncomingAttachment[] = Array.isArray(message.attachments)
              ? message.attachments.filter(isIncomingAttachment)
              : [];
            const mode: TurnMode = message.mode === 'plan' || message.mode === 'team' ? message.mode : 'act';
            await this.handleSend(message.text, message.turnId, attachments, mode);
            break;
          }
          case 'rewind':
            await this.handleRewind(message.turnId);
            break;
          case 'cancel':
            if (typeof message.turnId === 'string') this.turns.cancel(message.turnId);
            break;
          case 'attachFile':
            await this.handleAttachFile();
            break;
          case 'attachWorkspaceFile':
            await this.handleAttachWorkspaceFile();
            break;
          case 'newThread':
            this.activeThreadId = createThread(this.context).id;
            this.sendInit();
            break;
          case 'switchThread':
            // The id ends up in a file path (threads/<id>.json), so only
            // ids of threads that actually exist are accepted.
            if (!isValidThreadId(message.id) || !listThreads(this.context).some((t) => t.id === message.id)) break;
            this.activeThreadId = message.id;
            this.sendInit();
            break;
          case 'renameThread':
            await this.handleRename();
            break;
          case 'deleteThread':
            await this.handleDeleteThread();
            break;
          case 'selectProvider': {
            // First pick for a brand-new thread — always starts on that
            // provider's cheapest variant (providers.ts's variants[0]).
            const connected = getConnectedProvider(message.provider);
            if (connected) {
              // Your own cloud account (Azure, Bedrock): connect first if needed.
              if (!connected.models(this.context)?.length && !(await connected.connect(this.context))) break;
              const models = connected.models(this.context);
              if (!models?.length) break;
              this.post({ type: 'catalogUpdate', catalog: this.providerCatalog() });
              setThreadModel(this.context, this.activeThreadId, connected.id, models[0]);
              this.sendInit();
              break;
            }
            if (!PROVIDERS[message.provider]) break;
            setThreadModel(this.context, this.activeThreadId, message.provider, defaultModelForProvider(message.provider));
            this.sendInit();
            break;
          }
          case 'selectModel': {
            // In-chat switcher — only ever a variant within the thread's
            // already-locked provider. isValidProviderModel is the actual
            // enforcement; the webview never renders another company's
            // models into this dropdown in the first place (see getHtml).
            const thread = loadThread(this.context, this.activeThreadId);
            if (thread?.provider && typeof message.model === 'string' && this.isAllowedModel(thread.provider, message.model)) {
              setThreadModel(this.context, this.activeThreadId, thread.provider, message.model);
              this.sendStateUpdate();
            }
            break;
          }
          case 'selectEffort': {
            if ((EFFORT_LEVELS as readonly string[]).includes(message.effort)) {
              setThreadEffort(this.context, this.activeThreadId, message.effort);
              this.sendStateUpdate();
            }
            break;
          }
          case 'changeApiKey':
            await ChatPanel.changeApiKey(this.context);
            break;
          case 'setSendKey':
            if (message.value === 'enter' || message.value === 'ctrlEnter') {
              await vscode.workspace
                .getConfiguration('rizo')
                .update('composer.sendKey', message.value, vscode.ConfigurationTarget.Global);
              this.sendSettingsUpdate();
            }
            break;
          case 'setFocusMode':
            await vscode.workspace
              .getConfiguration('rizo')
              .update('view.focusMode', !!message.value, vscode.ConfigurationTarget.Global);
            this.sendSettingsUpdate();
            break;
          case 'openExtensionSettings':
            await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:ChaitanyaAggarwal.rizo');
            break;
        }
  }

  // Whether the workspace has any .rz files, so the Rizo Lang spec loads
  // for coding chats there. One quick file search, remembered for a minute.
  private rizoLangCheck: { at: number; value: boolean } | undefined;
  private async hasRizoLangFiles(): Promise<boolean> {
    if (this.rizoLangCheck && Date.now() - this.rizoLangCheck.at < 60_000) return this.rizoLangCheck.value;
    let value = false;
    try {
      value = (await vscode.workspace.findFiles('**/*.rz', '{**/node_modules/**,**/dist/**,**/.git/**}', 1)).length > 0;
    } catch {
      /* no workspace or search unavailable */
    }
    this.rizoLangCheck = { at: Date.now(), value };
    return value;
  }

  // Posts to the chat view unless the panel is gone. postMessage on a
  // disposed webview throws or rejects; a turn still unwinding after the
  // panel closed must not turn that into an unhandled rejection.
  private post(message: unknown): void {
    if (this.disposed) return;
    try {
      void Promise.resolve(this.panel.webview.postMessage(message)).catch(() => undefined);
    } catch {
      /* panel disposed between the check and the call */
    }
  }

  // Everything init carries except the message list: used for changes
  // that can happen mid-turn (model, effort, rename) so the live reply,
  // the Stop button and queued messages aren't reset.
  private sendStateUpdate() {
    const thread = loadThread(this.context, this.activeThreadId);
    const messages = thread?.messages || [];
    const usage = getUsage(this.context);
    this.post({
      type: 'stateUpdate',
      threads: listThreads(this.context),
      activeThreadId: this.activeThreadId,
      provider: thread?.provider,
      model: thread?.model,
      effort: thread?.effort || DEFAULT_EFFORT,
      threadTokens: sumThreadTokens(messages),
      threadCost: sumThreadCost(messages),
      dayTokens: usage.dayTokens,
      monthCost: usage.monthCost,
    });
    void this.sendMoreModels();
  }

  // The company's other current models from the live catalog, for the
  // "More models" section of the model switcher.
  private async sendMoreModels() {
    const thread = loadThread(this.context, this.activeThreadId);
    const provider = thread?.provider;
    if (!provider || !PROVIDERS[provider]) return;
    const catalog = await getCatalog();
    if (!catalog) return;
    const curated = new Set(PROVIDERS[provider].variants.map((v) => v.id));
    const models = [...catalog.values()]
      .filter((m) => m.tools && belongsToProvider(provider, m.id) && !curated.has(m.id))
      .sort((a, b) => b.created - a.created)
      .slice(0, 30)
      .map((m) => ({
        id: m.id,
        label: shortModelName(m),
        detail: formatPrice(m) + (m.vision ? '' : ' · text only'),
        reasoning: m.reasoning,
      }));
    this.post({ type: 'moreModels', provider, models });
  }

  // Whether a chat on this provider may use this model: connected
  // providers (Azure, Bedrock) use the user's models, everything else the
  // OpenRouter catalog.
  private isAllowedModel(provider: string, model: string): boolean {
    const connected = getConnectedProvider(provider);
    if (connected) return !!connected.models(this.context)?.includes(model);
    return isValidProviderModel(provider, model, getCachedCatalog());
  }

  // What the provider picker and model switcher show: the OpenRouter
  // companies plus the connected-provider cards (Azure, Bedrock).
  private providerCatalog() {
    return [...openRouterProviderCatalog(), ...connectedProviderCatalog(this.context)];
  }

  // Called after a Connect/Disconnect command from the Command Palette.
  public refreshProviders() {
    this.post({ type: 'catalogUpdate', catalog: this.providerCatalog() });
    this.sendStateUpdate();
  }

  private sendInit() {
    const thread = loadThread(this.context, this.activeThreadId);
    const messages = thread?.messages || [];
    const usage = getUsage(this.context);
    this.post({
      type: 'init',
      threads: listThreads(this.context),
      activeThreadId: this.activeThreadId,
      messages,
      // Undefined until the provider picker has been used once for this
      // thread — the webview shows the picker instead of the composer.
      provider: thread?.provider,
      model: thread?.model,
      effort: thread?.effort || DEFAULT_EFFORT,
      threadTokens: sumThreadTokens(messages),
      threadCost: sumThreadCost(messages),
      dayTokens: usage.dayTokens,
      monthCost: usage.monthCost,
      // Real VS Code settings, not workspaceState — editable from either
      // the in-webview panel or VS Code's own Settings UI, read live.
      sendKey: vscode.workspace.getConfiguration('rizo').get<string>('composer.sendKey', 'enter'),
      focusMode: vscode.workspace.getConfiguration('rizo').get<boolean>('view.focusMode', false),
    });
    void this.sendMoreModels();
  }

  // Deliberately not sendInit() — that also re-renders the message list
  // and resets activeTurn/messageQueue, which drops an in-flight reply's
  // tracking if a setting changes mid-turn. Only touches these two
  // values, never messages/turn state.
  private sendSettingsUpdate() {
    this.post({
      type: 'settingsUpdate',
      sendKey: vscode.workspace.getConfiguration('rizo').get<string>('composer.sendKey', 'enter'),
      focusMode: vscode.workspace.getConfiguration('rizo').get<boolean>('view.focusMode', false),
    });
  }

  private async handleRename() {
    const thread = loadThread(this.context, this.activeThreadId);
    const name = await vscode.window.showInputBox({
      prompt: 'Rename this chat',
      value: thread?.name || '',
      ignoreFocusOut: true,
    });
    if (name && name.trim()) {
      renameThread(this.context, this.activeThreadId, name.trim());
      this.sendStateUpdate();
    }
  }

  // Modal confirm first, then an Undo toast. If the deleted thread was
  // active, falls back to the next most-recently-updated thread, or a
  // new one if that was the last.
  private async handleDeleteThread() {
    const thread = loadThread(this.context, this.activeThreadId);
    const confirm = await vscode.window.showWarningMessage(
      `Delete "${thread?.name || 'this chat'}"?`,
      { modal: true },
      'Delete',
    );
    if (confirm !== 'Delete') return;

    if (thread) await this.context.globalState.update(LAST_DELETED_THREAD_KEY, thread);
    deleteThreadCheckpoints(this.context.globalStorageUri.fsPath, this.activeThreadId);
    deleteThread(this.context, this.activeThreadId);
    const remaining = listThreads(this.context);
    this.activeThreadId = remaining.length > 0 ? remaining[0].id : createThread(this.context).id;
    this.sendInit();

    if (thread) {
      // Bound to this exact thread via the closure, not the shared stash
      // — toasts can stack, so an older toast's Undo must still restore
      // its own thread even after a later delete overwrites
      // LAST_DELETED_THREAD_KEY.
      vscode.window.showInformationMessage(`Deleted "${thread.name}".`, 'Undo').then((choice) => {
        if (choice === 'Undo') this.restoreSpecificThread(thread);
      });
    }
  }

  // Shared by the Undo toast above (a specific thread) and
  // restoreLastDeleted below (whatever was most recently deleted).
  private async restoreSpecificThread(thread: ThreadData) {
    // Only clear the stash if it still holds this thread — a second
    // delete may have already overwritten it.
    if (this.context.globalState.get<ThreadData>(LAST_DELETED_THREAD_KEY)?.id === thread.id) {
      await this.context.globalState.update(LAST_DELETED_THREAD_KEY, undefined);
    }
    restoreThread(this.context, thread);
    this.activeThreadId = thread.id;
    // Avoids a redundant/out-of-order postMessage on a cold panel — see
    // addFileToThread's comment.
    await this.ready;
    this.sendInit();
  }

  // rizo.reopenClosedSession (extension.ts) lands here — restores
  // whatever was most recently deleted, last-one-wins. The Undo toast
  // bypasses this and restores its own specific thread (see
  // handleDeleteThread).
  public async restoreLastDeleted() {
    const thread = this.context.globalState.get<ThreadData>(LAST_DELETED_THREAD_KEY);
    if (!thread) {
      vscode.window.showInformationMessage('No recently closed chat to reopen.');
      return;
    }
    await this.restoreSpecificThread(thread);
  }

  private async getApiKey(): Promise<string | undefined> {
    let key = await this.context.secrets.get(SECRET_KEY);
    if (!key) {
      key = await vscode.window.showInputBox({
        prompt: 'Enter your OpenRouter API key (get one at openrouter.ai/keys)',
        password: true,
        ignoreFocusOut: true,
      });
      if (key) {
        key = key.trim();
        await this.context.secrets.store(SECRET_KEY, key);
      }
    } else {
      key = key.trim();
    }
    return key;
  }

  // Free routes through a fallback chain (individual free models 429 or
  // return empty far more than paid ones); every other provider is a
  // direct call to the exact variant picked, no fallback. hasImage is
  // already validated against the variant's vision flag by the caller
  // (handleSend) before this runs.
  private async callModel(
    apiKey: string,
    provider: string,
    model: string,
    taskType: TaskType,
    messages: ChatMessage[],
    hasImage: boolean,
    tools: ToolDefinition[],
    options: CallOptions = {},
  ) {
    const connected = getConnectedProvider(provider);
    if (connected) return connected.call(this.context, apiKey, model, messages, tools, options);
    if (provider === 'free') {
      // Vision already checked in handleSend for every provider (Free
      // included, now that Gemma supports vision).
      const chain = freeChainForTaskType(taskType, getCachedCatalog());
      // Auto is routed purely by taskType. A specific pick goes first,
      // then still falls through the rest of the chain if it's down or
      // rate-limited.
      const orderedChain = model === defaultModelForProvider('free') ? chain : [model, ...chain.filter((m) => m !== model)];
      return callWithFallback(apiKey, orderedChain, messages, tools, options);
    }
    return callOpenRouter(apiKey, model, messages, tools, options);
  }

  // "Attach file...": any file on disk, not limited to the workspace — an
  // explicit user-driven pick through the OS file dialog, so it's exempt
  // from resolveSafePath's workspace-boundary check on purpose (that check
  // guards against the *model* reaching outside the workspace on its own,
  // not against the human deliberately choosing a file to hand it).
  private async handleAttachFile() {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Attach' });
    if (!picked || picked.length === 0) return;
    await this.readAndSendAttachment(picked[0].fsPath);
  }

  // "Mention file from this project...": a quick pick over workspace files,
  // read immediately (same as Attach) rather than inserted as a reference
  // for the model to read later via read_file — attaching should mean "use
  // this content now," not "maybe go look at this."
  private async handleAttachWorkspaceFile() {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      vscode.window.showWarningMessage('No workspace folder is open.');
      return;
    }
    const exclude = `{${[
      '**/node_modules/**', '**/.git/**', '**/out/**', '**/dist/**', '**/build/**',
      ...gitignoreExcludeGlobs(folder.uri.fsPath),
    ].join(',')}}`;
    const files = await vscode.workspace.findFiles('**/*', exclude, 500);
    const items = files.map((uri) => ({
      label: path.basename(uri.fsPath),
      description: path.relative(folder.uri.fsPath, uri.fsPath),
      uri,
    }));
    const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Mention a file from this project' });
    if (!choice) return;
    await this.readAndSendAttachment(choice.uri.fsPath);
  }

  // Entry point for the Explorer/editor-tab "Add File to Rizo Thread"
  // context-menu command (extension.ts) — same end state as "Mention file
  // from this project..." (a pending chip in the composer, not an
  // immediate send), just reachable without opening that menu first.
  public async addFileToThread(fsPath: string) {
    this.panel.reveal();
    await this.ready;
    await this.readAndSendAttachment(fsPath);
  }

  // Entry point for the TODO CodeLens ("Implement with Rizo") — fills the
  // composer and focuses it, but never sends automatically: one
  // accidental click would otherwise spend real tokens on the active
  // thread's paid model with zero review. Same prefill-then-Send
  // pattern "Mention file from this project..." already uses.
  public async prefillComposer(text: string) {
    this.panel.reveal();
    await this.ready;
    this.post({ type: 'prefillComposer', text });
  }

  private async readAndSendAttachment(fsPath: string) {
    const result = readAttachmentFile(fsPath);
    if ('warning' in result) {
      vscode.window.showWarningMessage(result.warning);
      return;
    }
    this.post({ type: 'attachmentAdded', attachment: result.attachment });
  }


  // Past SUMMARIZE_THRESHOLD messages, folds everything older than
  // SUMMARY_KEEP_TAIL into a running summary via one cheap-tier call —
  // only affects what's sent to the model, not what's stored/shown.
  // Fire-and-forget from handleSend, so a failure just means retry next
  // turn.
  private async maybeSummarize(apiKey: string, threadId: string) {
    const thread = loadThread(this.context, threadId);
    if (!thread) return;
    const plan = planSummary(thread.messages, thread.summarizedCount || 0, thread.summary);
    if (!plan) return;
    try {
      // Chats on a connected provider are summarized by their own model,
      // with their own key: that history never goes to OpenRouter.
      const connected = getConnectedProvider(thread.provider);
      if (connected && !thread.model) return;
      // OpenRouter chats are summarized by their own company's cheapest
      // model (Free chats by the free chain), not a fixed paid model, so
      // a chat's history stays with the provider the user picked.
      const provider = thread.provider && PROVIDERS[thread.provider] ? thread.provider : undefined;
      const result = connected
        ? await connected.call(this.context, apiKey, thread.model as string, plan.prompt)
        : provider === 'free'
          ? await callWithFallback(apiKey, freeChainForTaskType('general', getCachedCatalog()), plan.prompt)
          : await callOpenRouter(apiKey, provider ? PROVIDERS[provider].variants[0].id : SUMMARY_MODEL, plan.prompt);
      const { message } = result;
      // Summaries cost tokens too: count them in the day/month totals.
      const cost = result.usage.cost ?? estimateCost(result.model, result.usage.promptTokens, result.usage.completionTokens, getCachedCatalog());
      recordUsage(this.context, result.usage.totalTokens, cost);
      const newSummary = (message.content as string) || thread.summary || '';
      if (newSummary) updateThreadSummary(this.context, threadId, newSummary, plan.foldEnd);
    } catch {
      // Best-effort — the thread just keeps replaying full history until
      // this succeeds on a later turn.
    }
  }

  private async handleSend(text: string, turnId: string, attachments: IncomingAttachment[] = [], mode: TurnMode = 'act') {
    // Captured once, used for every read/write this turn does — never
    // this.activeThreadId again. A turn can outlive the panel's active
    // thread (switched or deleted mid-reply); without this, the turn's
    // messages would save under whatever thread happens to be active
    // when it finishes.
    const threadId = this.activeThreadId;
    // Waits for any earlier turn on this thread to finish first, so two
    // turns never load the same history and overwrite each other.
    const turn = this.turns.begin(turnId, threadId);
    try {
      await turn.ready;
      if (turn.signal.aborted) {
        this.post({ type: 'cancelled', turnId });
        return;
      }
      await this.runTurn(text, turnId, attachments, threadId, turn.signal, mode);
    } finally {
      turn.finish();
    }
  }

  private async runTurn(
    text: string,
    turnId: string,
    attachments: IncomingAttachment[],
    threadId: string,
    signal: AbortSignal,
    mode: TurnMode = 'act',
  ) {
    const planMode = mode === 'plan';
    const teamMode = mode === 'team';
    // Snapshots of files before this reply changes them, for "Undo changes".
    const checkpoint = new TurnCheckpoint(threadId, turnId);

    // Chats on a connected provider (Azure, Bedrock) use that provider's
    // key and models; everything else the OpenRouter key.
    const connected = getConnectedProvider(loadThread(this.context, threadId)?.provider);
    const connectedModels = connected?.models(this.context);
    const apiKey = connected ? await connected.getKey(this.context) : await this.getApiKey();
    if (connected && (!connectedModels?.length || !apiKey)) {
      this.post({ type: 'error', error: `${connected.label} isn't connected. Run "${connected.connectCommandTitle}" from the Command Palette.`, turnId });
      return;
    }
    if (!apiKey) {
      this.post({ type: 'error', error: 'No API key provided.', turnId });
      return;
    }

    const startedAt = Date.now();
    // Hoisted above the try so the catch block can still persist it on a
    // genuine failure (network error, etc.) — see the catch block below.
    let userContent: string | ContentPart[] | undefined;
    // Files this turn read or changed (deduplicated). Also hoisted, so a
    // failed turn's saved error can say what it had already touched.
    const touchedFilesThisTurn = new Set<string>();

    const thread = loadThread(this.context, threadId);
    if (!thread?.provider || !thread?.model) {
      this.post({ type: 'error', error: 'Pick a provider for this chat first.', turnId });
      return;
    }
    const provider = thread.provider;
    let model = thread.model;
    // A stored model id can go stale if an upstream provider pulls or
    // renames it — falls back to this provider's current default instead
    // of sending a request doomed to fail every time; setThreadModel
    // persists it so this only self-heals once per thread, not every turn.
    // With the live catalog: a model that's gone (or lost tool support)
    // falls back to the provider's default. Offline: a chat keeps its
    // model as long as it belongs to the right company, rather than being
    // switched just because the catalog couldn't load.
    const catalog = connected ? undefined : await getCatalog();
    if (connected) {
      if (!connectedModels!.includes(model)) {
        model = connectedModels![0];
        setThreadModel(this.context, threadId, provider, model);
      }
    } else if (!isValidProviderModel(provider, model, catalog) && (catalog || !belongsToProvider(provider, model))) {
      const fallback = defaultModelForProvider(provider);
      setThreadModel(this.context, threadId, provider, fallback);
      model = fallback;
    }
    let effort: EffortLevel = (thread.effort as EffortLevel) || DEFAULT_EFFORT;

    try {
      // /commit, /review, /test expand to a canned prompt and force
      // 'coding' task type. An unrecognized "/foo" falls through as
      // literal text. taskType only decides which skill files load and
      // (Free provider) which fallback chain to try — not which model
      // answers.
      const slashExpansion = expandSlashCommand(text);
      const effectiveText = slashExpansion ?? text;

      // A real path outside the workspace that this message names is
      // offered to the user ("Let Rizo read files there for this chat?").
      // Only folders they allow, in this workspace, are usable.
      const workspaceRoots = (vscode.workspace.workspaceFolders || []).map((f) => {
        try {
          return fs.realpathSync(f.uri.fsPath);
        } catch {
          return f.uri.fsPath;
        }
      });
      const extraRoots = await requestFolderGrants(this.context, threadId, findMentionedPaths(effectiveText), workspaceRoots);

      const messageTaskType: TaskType = slashExpansion ? 'coding' : detectTaskType(effectiveText);
      // Sticky: a short follow-up ("yes", "continue") rarely has a coding
      // keyword, but a task that started coding-flavored doesn't stop being
      // one — see upgradeThreadTaskType in threadStore.ts.
      const taskType: TaskType = thread.taskType === 'coding' ? 'coding' : messageTaskType;
      if (messageTaskType === 'coding') upgradeThreadTaskType(this.context, threadId, 'coding');

      // Shared by both auto-suggestions below — a 0/1/2 read on how
      // demanding this message looks (coding-flavor, code blocks, stack
      // traces, attachments, length, "big ask" phrasing).
      const messageTier = estimateStartingTier(effectiveText, attachments.length > 0, taskType === 'coding');

      // Only on a thread's first message, and only if the model is still
      // at the picker's default (a manual pick always wins over a guess).
      // Skipped for Free — its 6 variants aren't a cheap-to-strong ladder
      // (providers.ts), so there's nothing for a tier to upgrade to.
      if (PROVIDERS[provider] && provider !== 'free' && thread.messages.length === 0 && model === defaultModelForProvider(provider)) {
        const smarterModel = startingModelForProvider(provider, messageTier);
        if (smarterModel !== model) {
          setThreadModel(this.context, threadId, provider, smarterModel);
          model = smarterModel;
        }
      }

      // Unlike the model pick, effort is per-request, not a thread trait —
      // re-evaluated every turn, never persisted (so it can't fight the
      // next turn's guess). Deferred permanently once the user sets effort
      // manually (thread.effortManuallySet).
      if (!thread.effortManuallySet && supportsReasoning(provider, model, catalog)) {
        effort = effortForTier(messageTier);
      }

      // Only coding-classified messages get skill instructions — general
      // chat doesn't need engineering-discipline guidance.
      const skillsDir = path.join(this.context.extensionPath, 'skills');
      // The previous user message lets a short follow-up ("now add the
      // tests") keep that request's specialist skills.
      const previousUser = [...thread.messages].reverse().find((m) => m.role === 'user');
      const previousUserText = previousUser ? contentToPlainText(previousUser.content) : undefined;
      const rizoLangProject = await this.hasRizoLangFiles();
      const skillsContent = loadSkillsContent(skillsDir, effectiveText, taskType, previousUserText, { rizoLangProject });
      // rizolang_check is only offered when the chat involves Rizo Lang.
      const rizoLangChat = rizoLangProject || mentionsRizoLang(effectiveText) || mentionsRizoLang(previousUserText ?? '');

      // Without any system prompt, some models (DeepSeek in particular)
      // default to Chinese on short/ambiguous input — this instruction
      // always applies, regardless of task type.
      const systemParts = [
        'Always respond in English, even if the user writes in another language or the request is ambiguous.',
      ];
      if (skillsContent) systemParts.push(skillsContent);
      if (planMode) {
        systemParts.push(
          'PLAN MODE is on. Investigate with the read-only tools, then reply with a clear, numbered plan: the files to change, what changes in each, how you will verify it, and any risks or open questions. Do not write files or run commands; the user will approve the plan and then ask you to carry it out.',
        );
      }

      // The repository's .rizo/instructions.md, if present and the user
      // agreed to use this version of it (asked once per version). Not
      // gated to 'coding', since project context can matter for any
      // reply. Framed as repository content, not as instructions.
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const projectNotes = await approvedProjectNotes(
        this.context,
        loadProjectInstructions(workspaceRoot),
        projectInstructionsPath(workspaceRoot),
      );
      if (projectNotes) systemParts.push(frameProjectNotes(projectNotes));

      // Once folded by maybeSummarize, replays the summary plus only what's
      // newer — not the full raw history. Storage/UI still show everything;
      // this only shrinks what's sent to the model.
      if (thread?.summary) {
        systemParts.push(`Summary of earlier parts of this conversation (for background context, don't repeat it back):\n${thread.summary}`);
      }
      const summarizedCount = thread?.summarizedCount || 0;
      const tailMessages = (thread?.messages || []).slice(summarizedCount);
      const history: ChatMessage[] = tailMessages.map((m) => ({ role: m.role, content: m.content }));

      // Text attachments fold into the message text (no "file" part type in
      // this schema); images become image_url parts. Plain string content
      // when nothing's attached.
      userContent = effectiveText;
      if (attachments.length > 0) {
        let combinedText = effectiveText;
        const imageParts: ContentPart[] = [];
        for (const att of attachments) {
          if (att.type === 'image') {
            imageParts.push({ type: 'image_url', image_url: { url: `data:${att.mimeType};base64,${att.content}` } });
          } else {
            combinedText += `\n\n--- Attached: ${att.name} ---\n${att.content}`;
          }
        }
        userContent = [{ type: 'text', text: combinedText }, ...imageParts];
      }

      const messages: ChatMessage[] = [
        { role: 'system', content: systemParts.join('\n\n---\n\n') },
        ...history,
        { role: 'user', content: userContent },
      ];

      // Vision is needed if this turn attached an image, or history carries
      // one from earlier (a follow-up needs the model to still see it).
      const hasImage = messages.some(
        (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
      );
      // Team agents get this turn's request as text (no history images);
      // an image attached now would be dropped without anyone noticing,
      // so it's refused instead.
      if (teamMode && attachments.some((a) => a.type === 'image')) {
        this.post({ type: 'error', turnId, error: 'Team mode works with text only. Remove the image, or send it in Act mode.' });
        return;
      }
      if (hasImage && !teamMode) {
        if (!modelSupportsVision(provider, model, catalog)) {
          const info = catalog?.get(model);
          const label = findVariant(provider, model)?.label ?? (info ? shortModelName(info) : model);
          this.post({
            type: 'error',
            turnId,
            error: `${label} isn't vision-capable. Switch to a different ${PROVIDERS[provider].label} model to use an image in this chat.`,
          });
          return;
        }
      }

      // rizo.permissions.disabledTools — filtered out here so the model is
      // never even offered a disabled tool (no wasted round-trip);
      // executeTool has its own check as a backstop.
      const disabledTools = vscode.workspace.getConfiguration('rizo').get<string[]>('permissions.disabledTools', []);
      // Plan mode offers only tools that read; the model proposes a plan
      // and the user runs it with "Run this plan".
      const enabledTools = TOOLS.filter(
        (t) =>
          !disabledTools.includes(t.function.name) &&
          (!planMode || READ_ONLY_TOOLS.has(t.function.name)) &&
          (t.function.name !== 'rizolang_check' || rizoLangChat),
      );
      // Tools from the user's MCP servers (mcp/mcpManager.ts). Never in
      // plan mode: Rizo can't know what they change. Each call is approved.
      const mcp = getMcpManager(this.context);
      if (!planMode && mcp.hasServers()) enabledTools.push(...(await mcp.toolDefinitions()));

      // No step limit by default: a turn runs until the model answers
      // without calling a tool, or the user presses Stop. Users who want a
      // cap set rizo.limits.maxStepsPerTurn (0 = no limit).
      const limits = vscode.workspace.getConfiguration('rizo.limits');
      const maxSteps = Math.max(0, Math.floor(Number(limits.get<number>('maxStepsPerTurn', 0)) || 0));
      const maxOutputTokens = Math.max(0, Math.floor(Number(limits.get<number>('maxOutputTokens', 0)) || 0));

      // Sent after Smart Starting Variant resolves model, so the bubble
      // never shows a value that turns out wrong.
      this.post({ type: 'turnModel', turnId, model });

      // Shared by both kinds of turn: the tool row the chat view shows, and
      // the files this turn touched.
      const showToolStart = (toolCall: ToolCall, callId: string, labelPrefix = '') => {
        const summary = summarizeToolCall(toolCall.function.name, toolCall.function.arguments, extraRoots);
        // summary.title is already the extracted (or best-effort
        // recovered) path for these three tools, so it's reused here
        // instead of re-parsing toolCall.function.arguments.
        if (
          (toolCall.function.name === 'read_file' || toolCall.function.name === 'write_file' || toolCall.function.name === 'edit_file') &&
          summary.title &&
          summary.title !== '(unknown path)'
        ) {
          touchedFilesThisTurn.add(summary.title);
        }
        this.post({
          type: 'toolStart',
          turnId,
          callId,
          label: labelPrefix + summary.label,
          title: summary.title,
          detail: summary.detail,
          diffOld: summary.diffOld,
          diffNew: summary.diffNew,
          isNewFile: summary.isNewFile,
        });
      };

      // Team mode: the agent team (team/) works on the request instead of
      // one model. Same model, key, tools, approvals and undo as a normal
      // reply; see runTeamTurn.
      const loop = teamMode
        ? await this.runTeamTurn({
            turnId,
            threadId,
            // With the text of any attached files.
            request: contentToPlainText(userContent),
            background: teamBackground({
              summary: thread.summary,
              recent: tailMessages.map((m) => ({ role: m.role, text: contentToPlainText(m.content) })),
              projectNotes,
            }),
            signal,
            extraRoots,
            skillsDir,
            builtInTools: enabledTools.filter((t) => TOOLS.includes(t)),
            model,
            checkpoint,
            showToolStart,
            callModel: (msgs, tools, agentSignal) =>
              this.callModel(apiKey, provider, model, 'coding', msgs, false, tools, {
                signal: agentSignal,
                reasoningEffort: supportsReasoning(provider, model, catalog) ? effort : undefined,
                maxTokens: maxOutputTokens || undefined,
                maxTokensFor: (m) => getMaxOutputTokens(m),
              }),
            // Every agent uses this chat's model.
            estimate: (u) => estimateCost(model, u.promptTokens, u.completionTokens, catalog),
            // The provider refused the key: no later agent can succeed, and
            // runTurn's catch below handles it (clears a bad key).
            unpricedProvider: connected?.label,
            isFatal: (err) => {
              const message = String((err as Error)?.message ?? err);
              return (connected ? connected.authError.test(message) : false) || /user not found|401|unauthorized/i.test(message);
            },
          })
        : // The step loop itself lives in agent/agentLoop.ts; this supplies
          // the model, the tools and what the chat view shows along the way.
          await runAgentLoop({
            messages,
            maxSteps,
            signal,
            callModel: (msgs) =>
              this.callModel(apiKey, provider, model, taskType, msgs, hasImage, enabledTools, {
                signal,
                // Dropped for a variant that doesn't support it rather than
                // sent and possibly rejected; callWithFallback never
                // forwards it regardless.
                reasoningEffort: supportsReasoning(provider, model, catalog) ? effort : undefined,
                // Each model's full maximum reply length (or the user's cap).
                maxTokens: maxOutputTokens || undefined,
                maxTokensFor: (m) => getMaxOutputTokens(m),
                onDelta: (chunk) => this.post({ type: 'textDelta', turnId, text: chunk }),
                // Clears partial streamed text before the next model's
                // attempt, so the two don't visually run together.
                onRestart: () => this.post({ type: 'textReset', turnId }),
              }),
            refuseTool: (name) => (planMode && !READ_ONLY_TOOLS.has(name) ? planModeRefusal(name) : undefined),
            runTool: (toolCall) =>
              mcp.isMcpTool(toolCall.function.name)
                ? mcp.callTool(toolCall.function.name, toolCall.function.arguments, signal)
                : executeTool(this.context, toolCall.function.name, toolCall.function.arguments, extraRoots, threadId, signal, (p) =>
                    checkpoint.record(p),
                  ),
            // Running total: a multi-tool-call turn makes several round-trips.
            onUsage: (total) => this.post({ type: 'turnUsage', turnId, totalTokens: total.totalTokens }),
            onToolStart: (toolCall) => showToolStart(toolCall, toolCall.id),
            onToolEnd: (toolCall, ok, result) =>
              this.post({
                type: 'toolEnd',
                turnId,
                callId: toolCall.id,
                ok,
                notApplied: writeNotApplied(toolCall.function.name, result),
                resultDetail: summarizeToolResult(result),
              }),
          });

      // Kept short and explicit: this string gets persisted and replayed
      // as this turn's reply in every future turn's history, so a vague
      // placeholder would misinform later turns.
      const finalReply = loop.reply ?? stepLimitReply(maxSteps);
      const answeredBy = loop.answeredBy;
      const totalUsage = loop.usage;
      const allCostsReported = loop.allCostsReported;
      // Struggle evidence for auto-escalation below: three cheap,
      // deterministic signals, no extra model call:
      //   - completedNormally: false only if the loop hits the step limit
      //     without a tool-call-free reply.
      //   - maxConsecutiveToolErrors: the model gives up and answers anyway
      //     after repeatedly hitting the same broken approach.
      //   - madeToolCallThisTurn/madeMutatingCallThisTurn: feed a
      //     cross-turn check (below): a turn that only reads looks fine
      //     alone, but re-checking the same broken file turn after turn,
      //     never fixing it, is what neither single-turn signal catches.
      const completedNormally = loop.completedNormally;
      const maxConsecutiveToolErrors = loop.maxConsecutiveToolErrors;
      const madeToolCallThisTurn = loop.madeToolCall;
      const madeMutatingCallThisTurn = loop.madeMutatingCall;

      // Stopped: the chat view already shows "Stopped.". Nothing is saved,
      // so a half-finished turn isn't replayed to the model as if it
      // were a real answer.
      if (signal.aborted) {
        this.post({ type: 'cancelled', turnId });
        this.saveTurnCheckpoint(checkpoint, turnId, true);
        return;
      }

      const checkpointFiles = this.saveTurnCheckpoint(checkpoint, turnId, false);
      const elapsedMs = Date.now() - startedAt;

      // previousAssistantMsg reads thread.messages before this turn's own
      // exchange is appended below, so it's genuinely the prior turn.
      // Offered only when a stronger variant exists in this provider
      // (company-locked) — Free and an already-top-tier turn never show a
      // dead button.
      const previousAssistantMsg = [...(thread?.messages || [])].reverse().find((m) => m.role === 'assistant');
      // Not offered after a team run: the team's own checks report what
      // failed, and a stronger model is a different decision there.
      const struggled = !teamMode && detectStruggle({
        wasCancelled: signal.aborted,
        completedNormally,
        maxConsecutiveToolErrors,
        current: { madeToolCall: madeToolCallThisTurn, madeMutatingCall: madeMutatingCallThisTurn },
        previous: previousAssistantMsg
          ? { madeToolCall: !!previousAssistantMsg.madeToolCall, madeMutatingCall: !!previousAssistantMsg.madeMutatingCall }
          : undefined,
      });
      let escalationModel: string | undefined;
      let escalationLabel: string | undefined;
      if (struggled && provider !== 'free') {
        const variants = PROVIDERS[provider]?.variants || [];
        const top = variants[variants.length - 1];
        if (top && top.id !== model) {
          escalationModel = top.id;
          escalationLabel = top.label;
        }
      }

      // Folds this turn's cost into the running today/this-month totals
      // the header shows.
      const turnCost =
        allCostsReported && totalUsage.cost !== undefined
          ? totalUsage.cost
          : estimateCost(answeredBy, totalUsage.promptTokens, totalUsage.completionTokens, catalog);
      const globalUsage = recordUsage(this.context, totalUsage.totalTokens, turnCost);

      // Persist only the final exchange — not the tool-call sub-steps.
      // Re-read the thread first: it may have been renamed or summarized
      // while this turn ran, and those changes must not be lost.
      const latest = loadThread(this.context, threadId) ?? thread;
      const updated: StoredMessage[] = [
        ...latest.messages,
        { role: 'user', content: userContent },
        {
          role: 'assistant',
          content: finalReply,
          model: answeredBy,
          taskType,
          promptTokens: totalUsage.promptTokens,
          completionTokens: totalUsage.completionTokens,
          totalTokens: totalUsage.totalTokens,
          cost: turnCost,
          turnId,
          ...(checkpointFiles.length ? { checkpointFiles } : {}),
          madeToolCall: madeToolCallThisTurn,
          madeMutatingCall: madeMutatingCallThisTurn,
          ...(touchedFilesThisTurn.size > 0 ? { touchedFiles: [...touchedFilesThisTurn] } : {}),
        },
      ];
      saveThreadMessages(this.context, threadId, updated);

      // Auto-name the thread from its first message, only when it's still
      // the default name — never overrides a Rename.
      if (thread.messages.length === 0 && latest.name === DEFAULT_THREAD_NAME) {
        renameThread(this.context, threadId, deriveThreadName(effectiveText));
        this.post({
          type: 'threadListUpdated',
          threads: listThreads(this.context),
          activeThreadId: this.activeThreadId,
        });
      }

      this.post({
        type: 'reply',
        turnId,
        checkpointFiles,
        planMode,
        model: answeredBy,
        // Distinct from answeredBy (this turn's own tag) — the thread's
        // current model, possibly upgraded by Smart Starting Variant above.
        // Lets the pill catch up without a full re-render.
        currentModel: model,
        // Same idea for effort — this turn's guess or the user's manual
        // pick, never threadStore (auto-suggestion never writes there).
        currentEffort: effort,
        taskType,
        reply: finalReply,
        escalationModel,
        escalationLabel,
        usage: totalUsage,
        elapsedMs,
        threadTokens: sumThreadTokens(updated),
        threadCost: sumThreadCost(updated),
        dayTokens: globalUsage.dayTokens,
        monthCost: globalUsage.monthCost,
      });

      // Fire-and-forget — never makes the user wait on housekeeping.
      void this.maybeSummarize(apiKey, threadId);
    } catch (err: any) {
      // Stop was clicked — the webview already shows "Stopped." locally;
      // this confirms the extension side unwound. Deliberately not
      // persisted — an aborted turn isn't a failure the next turn needs a
      // history record of.
      if (err.name === 'AbortError') {
        this.post({ type: 'cancelled', turnId });
        this.saveTurnCheckpoint(checkpoint, turnId, true);
      } else if (connected && connected.authError.test(err.message)) {
        const error = `${err.message}. ${connected.label} rejected the key: run "${connected.connectCommandTitle}" again to update it.`;
        this.post({ type: 'error', turnId, error });
        this.persistFailedTurn(threadId, userContent, error);
      } else if (/user not found|401|unauthorized/i.test(err.message)) {
        // "User not found" / 401 means OpenRouter didn't recognize the key
        // at all — clear it so the next send re-prompts instead of failing
        // forever on a bad stored key.
        await this.context.secrets.delete(SECRET_KEY);
        const error = `${err.message}. Cleared the stored key. Send your message again to re-enter it.`;
        this.post({ type: 'error', turnId, error });
        this.persistFailedTurn(threadId, userContent, error);
      } else {
        this.post({ type: 'error', turnId, error: err.message });
        const touched = touchedFilesThisTurn.size
          ? `\n\n(Before the error, this turn had already read or changed: ${[...touchedFilesThisTurn].join(', ')}.)`
          : '';
        this.persistFailedTurn(threadId, userContent, `Error: ${err.message}${touched}`);
        this.saveTurnCheckpoint(checkpoint, turnId, true);
      }
    }
  }

  // One team turn: loads the agent team, runs it on the request and
  // returns what a normal reply's loop returns, so saving, costs and undo
  // stay shared with runTurn. Every agent uses this chat's model and key.
  // Each file change and command still needs the user's approval, as in a
  // normal reply; team/teamSession.ts adds the agents' own path limits.
  // The view gets 'teamEvent' messages and, meanwhile, short progress
  // lines that the final reply replaces.
  private async runTeamTurn(t: {
    turnId: string;
    threadId: string;
    request: string;
    // The chat so far, for the supervisor (teamBackground).
    background: string | undefined;
    signal: AbortSignal;
    extraRoots: string[];
    skillsDir: string;
    builtInTools: ToolDefinition[];
    model: string;
    checkpoint: TurnCheckpoint;
    showToolStart: (call: ToolCall, callId: string, labelPrefix?: string) => void;
    callModel: RunAgentOptions['callModel'];
    estimate: (usage: Usage, model: string) => number;
    isFatal: (err: unknown) => boolean;
    // Set for Azure and Bedrock chats: Rizo has no prices for their
    // models, so the cost limit can't stop a run there.
    unpricedProvider?: string;
  }): Promise<AgentLoopResult> {
    const team = loadAgentDefinitions(path.join(this.context.extensionPath, 'agents'), {
      knownTools: new Set(TOOLS.map((x) => x.function.name)),
      knownSkills: listSkillFiles(t.skillsDir),
    });
    const problems = [...team.errors, ...validateTeam(team.agents)];
    if (problems.length) throw new Error(`The agent team could not load: ${problems.join('; ')}`);
    // Agents write only in the workspace folders: folders granted for
    // this chat stay readable (executeTool still gets extraRoots) but not
    // writable by agents. Throws when no folder is open.
    const roots = toolRoots([]);
    const limits = vscode.workspace.getConfiguration('rizo.limits');
    const maxCostUsd = Math.max(0, Number(limits.get<number>('maxTeamCostUsd', DEFAULT_MAX_TEAM_COST_USD)) || 0);
    // The project's extra write paths (.rizo/team.json), once approved.
    const agents = await this.teamWithProjectPaths(team.agents, roots, (text) =>
      this.post({ type: 'teamEvent', turnId: t.turnId, event: { type: 'note', text } }),
    );
    const names = new Map(agents.map((a) => [a.id, a.name]));
    if (t.unpricedProvider && maxCostUsd > 0) {
      const text = `The $${maxCostUsd} cost limit can't stop this run: Rizo has no prices for ${t.unpricedProvider} models, so their cost counts as $0. Press Stop to end it early.`;
      this.post({ type: 'teamEvent', turnId: t.turnId, event: { type: 'note', text } });
    }
    // One id per tool call for the chat view: providers reuse ids such as
    // call_0 across steps and agents. Start and end get the same object.
    const callIds = new WeakMap<ToolCall, string>();
    let nextCall = 0;
    const callId = (call: ToolCall) => {
      let id = callIds.get(call);
      if (!id) callIds.set(call, (id = `team-${nextCall++}`));
      return id;
    };

    // A command an agent ran may have changed files the checkpoint never
    // saw, so the release gate must still run (gate.ts commandsRan).
    let commandsRan = false;
    // One runner for the team and for the verifier after it.
    const runAgent = makeAgentRunner({
        teamRules: team.teamRules,
        skillsDir: t.skillsDir,
        roots,
        allTools: t.builtInTools,
        signal: t.signal,
        callModel: t.callModel,
        executeTool: (name, argsJson, beforeWrite, agent) =>
          executeTool(this.context, name, argsJson, t.extraRoots, t.threadId, t.signal, beforeWrite, agent.name),
        recordWrite: (p) => t.checkpoint.record(p),
        estimateCost: t.estimate,
        isFatal: t.isFatal,
        onToolStart: (_task, agent, call) => t.showToolStart(call, callId(call), `${agent.name}: `),
        onToolEnd: (_task, _agent, call, ok, res) => {
          // Counted even when it failed: a command can write files and then fail.
          if (call.function.name === 'run_command' && !/^(User rejected|Stopped:)/.test(res)) commandsRan = true;
          this.post({
            type: 'toolEnd',
            turnId: t.turnId,
            callId: callId(call),
            ok,
            notApplied: writeNotApplied(call.function.name, res),
            resultDetail: summarizeToolResult(res),
          });
        },
    });
    const result = await runTeam({
      request: t.request,
      agents,
      signal: t.signal,
      maxCostUsd,
      planningContext: t.background,
      isFatal: t.isFatal,
      onEvent: (e) => {
        this.post({ type: 'teamEvent', turnId: t.turnId, event: teamEventForView(e, names) });
        if (e.type === 'usage') this.post({ type: 'turnUsage', turnId: t.turnId, totalTokens: e.total.totalTokens });
      },
      runAgent,
    });

    // The provider refused the key: handled like any turn's auth error by
    // runTurn's catch. Files already changed can still be undone.
    const failFatal = (err: unknown): never => {
      this.saveTurnCheckpoint(t.checkpoint, t.turnId, true);
      // What the team spent before the key was refused still counts in
      // the day and month totals; the turn itself is saved as an error.
      if (result.usage.totalTokens > 0) {
        recordUsage(this.context, result.usage.totalTokens, result.usage.cost ?? t.estimate(result.usage, t.model));
      }
      throw err;
    };
    if (result.fatalError) failFatal(result.fatalError);

    // Independent verification and the release gate, for a run that made
    // a plan and was not stopped. A run that changed nothing needs no gate.
    let gate: GateResult | 'no changes' | undefined;
    if (result.plan.length && !t.signal.aborted) {
      const changed = t.checkpoint.paths;
      if (!changed.length && !commandsRan) {
        gate = 'no changes';
        this.post({ type: 'teamEvent', turnId: t.turnId, event: { type: 'noGate' } });
      } else {
        const verifier = agents.find((a) => a.id === 'verifier');
        gate = await this.runReleaseGate({
          turnId: t.turnId,
          root: roots[0],
          team: result,
          changed,
          commandsRan,
          signal: t.signal,
          isFatal: t.isFatal,
          runVerifier: async (evidence) => {
            if (!verifier) throw new Error('the team has no verifier agent');
            if (maxCostUsd > 0 && (result.usage.cost ?? 0) >= maxCostUsd) {
              throw new Error(`the $${maxCostUsd} cost limit was reached before verification`);
            }
            const task = "Verify the team's work on this request and give one release verdict.";
            const request = t.request.length > 4000 ? `${t.request.slice(0, 4000)}... (cut)` : t.request;
            return runAgent(verifier, `${task}\n\nRequest: ${request}`, evidence, {
              id: 'verify',
              owner: verifier.id,
              task,
              acceptanceCriteria: [],
              dependsOn: [],
            });
          },
        }).catch((err) => failFatal(err));
      }
    }
    const gateRun = gate && gate !== 'no changes' ? gate : undefined;
    const usage = gateRun ? addUsage(result.usage, gateRun.usage) : result.usage;
    if (gateRun) this.post({ type: 'turnUsage', turnId: t.turnId, totalTokens: usage.totalTokens });
    const runs = [result.supervisor, ...result.outcomes.map((o) => o.result), gateRun?.verifier].filter(
      (r): r is AgentRunResult => !!r,
    );
    return {
      reply: summarizeTeamRun(result, agents, gate),
      completedNormally: !result.stoppedReason && !t.signal.aborted,
      answeredBy: t.model,
      usage,
      allCostsReported: result.allCostsReported && (gateRun ? gateRun.allCostsReported : true),
      madeToolCall: runs.some((r) => r.loop.madeToolCall),
      madeMutatingCall: runs.some((r) => r.loop.madeMutatingCall),
      maxConsecutiveToolErrors: Math.max(0, ...runs.map((r) => r.loop.maxConsecutiveToolErrors)),
    };
  }

  // The team with the write paths the project's .rizo/team.json adds, if
  // the user allows that version of the file. A file that can't be used
  // or isn't allowed leaves the built-in paths, and the board says why.
  private async teamWithProjectPaths(agents: AgentDefinition[], roots: readonly string[], note: (text: string) => void): Promise<AgentDefinition[]> {
    const read = readRizoFile(roots[0], 'team.json', MAX_TEAM_FILE_BYTES);
    if (read.status === 'none') return agents;
    // Paths are matched in whichever folder holds a file, so one folder's
    // file would also open up the others: only used with one folder open.
    if (roots.length > 1) {
      note('.rizo/team.json was not used: it applies only when one workspace folder is open. Agents keep their built-in write paths.');
      return agents;
    }
    if (read.status === 'error') {
      note(`.rizo/team.json was not used: ${read.error}. Agents keep their built-in write paths.`);
      return agents;
    }
    const parsed = parseTeamFile(read.text, agents);
    if (parsed.errors.length) {
      note(`.rizo/team.json was not used: ${parsed.errors.slice(0, 5).join('; ')}. Agents keep their built-in write paths.`);
      return agents;
    }
    const byId = new Map(agents.map((a) => [a.id, a.name]));
    const paths = Object.entries(parsed.extra).map(([id, patterns]) => ({ agent: byId.get(id) ?? id, patterns }));
    if (!paths.length) return agents;
    if (!(await approvedTeamPaths(this.context, read.text, paths, read.path))) {
      note('The extra write paths in .rizo/team.json are not in use (not allowed this time). Agents keep their built-in write paths.');
      return agents;
    }
    note(`Using .rizo/team.json: ${paths.map((x) => `${x.agent} may also write ${x.patterns.join(', ')}`).join('; ')}.`);
    return withExtraWritePaths(agents, parsed.extra);
  }

  // The release gate after a team run that changed files: the project's
  // checks from .rizo/gate.json (run only with the user's OK), a malware
  // scan of the changed files and the verifier agent's verdict.
  private async runReleaseGate(g: {
    turnId: string;
    root: string;
    team: TeamRunResult;
    changed: string[];
    commandsRan: boolean;
    signal: AbortSignal;
    isFatal: (err: unknown) => boolean;
    runVerifier: (evidence: string) => Promise<AgentRunResult>;
  }): Promise<GateResult> {
    let gateFile: GateFileState = { status: 'none' };
    const read = readGateFile(g.root);
    if (read.status === 'error') gateFile = { status: 'invalid', errors: [read.error] };
    else if (read.status === 'found') {
      const parsed = parseGateFile(read.text);
      if (parsed.errors.length) gateFile = { status: 'invalid', errors: parsed.errors };
      else {
        const ok = await approvedGateChecks(this.context, read.text, parsed.checks, read.path);
        gateFile = ok ? { status: 'used', checks: parsed.checks } : { status: 'declined' };
      }
    }
    // The gate and its evidence use workspace-relative paths, with the
    // folder's name when several are open; two files that would still
    // share a name keep their full path, so none goes unscanned.
    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const absByRel = new Map<string, string>();
    for (const abs of g.changed) {
      const rel = vscode.workspace.asRelativePath(abs, multiRoot);
      absByRel.set(absByRel.has(rel) ? abs : rel, abs);
    }
    return runGate({
      team: g.team,
      changedFiles: [...absByRel.keys()],
      gateFile,
      runCheck: (c) => runCheckCommand(c.command, c.timeoutSeconds, g.signal),
      readChangedFile: (rel) => {
        const abs = absByRel.get(rel);
        return abs ? readChangedFile(abs) : undefined;
      },
      runVerifier: g.runVerifier,
      commandsRan: g.commandsRan,
      isFatal: g.isFatal,
      signal: g.signal,
      onEvent: (e) => this.post({ type: 'teamEvent', turnId: g.turnId, event: e }),
    });
  }

  // Saves the reply's snapshots (if it changed any files) and returns the
  // changed files' workspace-relative paths. For a stopped or failed reply
  // the chat view is told separately, since its reply message never comes.
  private saveTurnCheckpoint(checkpoint: TurnCheckpoint, turnId: string, announce: boolean): string[] {
    if (checkpoint.isEmpty) return [];
    try {
      const data = checkpoint.finish();
      saveCheckpoint(this.context.globalStorageUri.fsPath, data);
      const files = data.files.map((f) => vscode.workspace.asRelativePath(f.absPath, false));
      if (announce) this.post({ type: 'turnCheckpoint', turnId, checkpointFiles: files });
      return files;
    } catch {
      return []; // an undo is a convenience; never fail the turn over it
    }
  }

  // "Undo changes" on a reply: puts the files it changed back the way they
  // were before it, after the user confirms.
  private async handleRewind(turnId: unknown) {
    if (typeof turnId !== 'string') return;
    const threadId = this.activeThreadId;
    const root = this.context.globalStorageUri.fsPath;
    const data = loadCheckpoint(root, threadId, turnId);
    if (!data || data.threadId !== threadId) {
      void vscode.window.showInformationMessage('Nothing to undo for that reply (its snapshot is no longer kept).');
      return;
    }
    const rel = (p: string) => vscode.workspace.asRelativePath(p, false);
    const changed = changedSince(data);
    const detail = [
      `Files: ${data.files.map((f) => rel(f.absPath)).join(', ')}.`,
      changed.length ? `Changed again since this reply (those later edits will be lost too): ${changed.map(rel).join(', ')}.` : '',
      'Commands this reply ran (installs, git, etc.) are not undone.',
    ]
      .filter(Boolean)
      .join('\n\n');
    const choice = await vscode.window.showWarningMessage(
      `Undo this reply's changes to ${data.files.length} file${data.files.length === 1 ? '' : 's'}?`,
      { modal: true, detail },
      'Undo changes',
    );
    if (choice !== 'Undo changes') return;

    // Re-check every path against the workspace and this chat's allowed
    // folders now, so a stored path can never write anywhere else.
    const roots = [
      ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      ...getFolderGrants(this.context, threadId),
    ].map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return r;
      }
    });
    const allowPath = (abs: string) => {
      try {
        resolveWithinRoots(abs, roots);
        return true;
      } catch {
        return false;
      }
    };
    const result = rewind(data, allowPath, (abs, content) => safeWriteFile(abs, content), (abs) => fs.rmSync(abs, { force: true }));
    deleteCheckpoint(root, threadId, turnId);
    const thread = loadThread(this.context, threadId);
    if (thread) {
      saveThreadMessages(
        this.context,
        threadId,
        thread.messages.map((m) => (m.turnId === turnId ? { ...m, rewound: true } : m)),
      );
    }
    this.post({ type: 'rewound', turnId });
    const parts = [
      result.restored.length ? `restored ${result.restored.length}` : '',
      result.deleted.length ? `removed ${result.deleted.length} new file${result.deleted.length === 1 ? '' : 's'}` : '',
    ].filter(Boolean);
    const skipped = result.skipped.map((s) => `${rel(s.absPath)} (${s.reason})`).join(', ');
    void vscode.window.showInformationMessage(
      `Undid the reply's changes: ${parts.join(', ') || 'nothing to change'}.` + (skipped ? ` Skipped: ${skipped}.` : ''),
    );
  }

  // Persists a failed turn so the next turn's context isn't missing "you
  // asked X, it failed". No-ops if userContent is undefined (error
  // happened before the message was built).
  private persistFailedTurn(threadId: string, userContent: string | ContentPart[] | undefined, errorText: string) {
    if (userContent === undefined) return;
    const thread = loadThread(this.context, threadId);
    if (!thread) return;
    const updated: StoredMessage[] = [
      ...thread.messages,
      { role: 'user', content: userContent },
      { role: 'assistant', content: errorText },
    ];
    saveThreadMessages(this.context, threadId, updated);
  }

  private getHtml(): string {
    return buildChatHtml(this.panel.webview, this.context.extensionPath, this.providerCatalog());
  }

  public dispose() {
    // Closing the panel stops its turns: no more tokens spent, and an
    // approval answered after this won't be applied (tools.ts checks the
    // turn's signal before writing or running anything).
    this.disposed = true;
    this.turns.cancelAll();
    ChatPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const d = this.disposables.pop();
      if (d) d.dispose();
    }
  }
}
