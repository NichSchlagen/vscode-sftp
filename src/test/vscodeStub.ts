/* A stand-in for the `vscode` module, so that code importing it runs under node:test. Import it first. */

interface Item {
  rel?: string;
}

/** What the user would do, and what they were shown. Set per test with resetUi(). */
export const ui = {
  /** The button pressed in a modal question, by its label. */
  answer: undefined as string | undefined,
  /** Called on the sync preview: returns the paths to leave checked, or undefined to cancel. */
  pick: (preselected: string[]): string[] | undefined => preselected,
  asked: [] as string[],
  previews: [] as Array<{ all: string[]; preselected: string[] }>,
  errors: [] as string[],
  commands: [] as string[],
  /** Tells every file watcher that a path was created, changed or deleted. */
  fileEvent: (_fsPath: string): void => undefined,
};

export function resetUi(): void {
  ui.answer = undefined;
  ui.pick = (preselected) => preselected;
  ui.asked = [];
  ui.previews = [];
  ui.errors = [];
  ui.commands = [];
}

class EventEmitter {
  readonly event = (): void => undefined;
  fire(): void {}
}

class CancellationTokenSource {
  token = { isCancellationRequested: false, onCancellationRequested: () => undefined };
  cancel(): void {
    this.token.isCancellationRequested = true;
  }
  dispose(): void {}
}

function createQuickPick(): unknown {
  let accept = (): void => undefined;
  let hide = (): void => undefined;
  const qp = {
    items: [] as Item[],
    selectedItems: [] as Item[],
    onDidChangeSelection: () => undefined,
    onDidTriggerItemButton: () => undefined,
    onDidAccept: (fn: () => void) => (accept = fn),
    onDidHide: (fn: () => void) => (hide = fn),
    hide: () => hide(),
    dispose: () => undefined,
    show: () => {
      const rels = (items: Item[]): string[] => items.flatMap((item) => (item.rel === undefined ? [] : [item.rel]));
      const preselected = rels(qp.selectedItems);
      ui.previews.push({ all: rels(qp.items), preselected });
      const picked = ui.pick(preselected);
      if (!picked) {
        return hide();
      }
      qp.selectedItems = qp.items.filter((item) => item.rel !== undefined && picked.includes(item.rel));
      accept();
    },
  };
  return qp;
}

const watching: Array<(uri: unknown) => void> = [];
ui.fileEvent = (fsPath) => watching.forEach((fn) => fn({ scheme: 'file', fsPath }));

class FileSystemError extends Error {
  static Unavailable = (message: string): FileSystemError => new FileSystemError(message);
  static FileNotFound = (): FileSystemError => new FileSystemError('not found');
}

const vscode = {
  FileSystemError,
  FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  RelativePattern: class {},
  workspace: {
    workspaceFolders: [] as unknown[],
    fs: { readFile: async (uri: { text: string }) => new TextEncoder().encode(uri.text) },
    createFileSystemWatcher: () => ({
      onDidCreate: (fn: (uri: unknown) => void) => void watching.push(fn),
      onDidChange: () => undefined,
      onDidDelete: () => undefined,
      dispose: () => undefined,
    }),
  },
  EventEmitter,
  CancellationTokenSource,
  CancellationError: class extends Error {},
  ThemeIcon: class {},
  ProgressLocation: { Notification: 15 },
  QuickPickItemKind: { Separator: -1 },
  Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }), joinPath: (uri: unknown) => uri },
  l10n: {
    t: (text: string, ...args: unknown[]) => text.replace(/\{(\d+)\}/g, (_, i: string) => String(args[Number(i)])),
  },
  commands: { executeCommand: async (command: string) => void ui.commands.push(command) },
  TreeItem: class {
    constructor(
      readonly label: string,
      readonly collapsibleState = 0,
    ) {}
  },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  window: {
    activeTextEditor: undefined as unknown,
    createQuickPick,
    setStatusBarMessage: () => undefined,
    showInformationMessage: async () => undefined,
    showErrorMessage: async (message: string) => void ui.errors.push(message),
    showWarningMessage: async (message: string, options?: { detail?: string }) => {
      ui.asked.push(options?.detail ? `${message} ${options.detail}` : message);
      return ui.answer;
    },
    withProgress: (_: unknown, task: (progress: unknown, token: unknown) => unknown) =>
      task({ report: () => undefined }, new CancellationTokenSource().token),
  },
};

const loader = require('node:module') as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
