// Who is in the session: a small status bar item and the list behind it.
import * as vscode from "vscode";
import { goToUser } from "../handlers/editHandler";
import { session } from "../session";
import { removePerson } from "../socket/owner";
import { toSharedPath } from "../utils/workspace";
import { removeCursors } from "./cursors";

interface Person {
  id: string;
  name: string;
}

interface SharedFile {
  path: string;
  viewers: string[];
  editors: string[];
}

type ConnectionState = "offline" | "connecting" | "reconnecting" | "connected";

interface PersonItem extends vscode.QuickPickItem {
  userId?: string;
  path?: string;
  name?: string;
}

const removeButton: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon("trash"),
  tooltip: "Remove from the session",
};

let statusBar: vscode.StatusBarItem;
let picker: vscode.QuickPick<PersonItem> | null = null;
let state: ConnectionState = "offline";
let people = new Map<string, Person>();
let files: SharedFile[] = [];

export function registerPeople(context: vscode.ExtensionContext): void {
  statusBar = vscode.window.createStatusBarItem("sync.people", vscode.StatusBarAlignment.Right, 100);
  statusBar.name = "Sync: People";
  context.subscriptions.push(
    statusBar,
    vscode.window.onDidChangeActiveTextEditor(refresh),
    vscode.commands.registerCommand("sync.showPeople", showPeople),
    vscode.commands.registerCommand("sync.removePerson", choosePerson),
    vscode.commands.registerCommand("sync.start", chooseStart),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh)
  );
}

export function getName(userId: string): string {
  return people.get(userId)?.name ?? "Someone";
}

export function updatePeople(users: Person[], sharedFiles: SharedFile[]): void {
  const next = new Map(users.map((user) => [user.id, user]));
  for(const id of people.keys()) if(!next.has(id)) removeCursors(id);
  people = next;
  files = sharedFiles;
  refresh();
}

export function clearPeople(): void {
  people.clear();
  files = [];
  refresh();
}

export function showConnectionState(next: ConnectionState): void {
  state = next;
  refresh();
}

interface Groups {
  path: string | null;
  editing: Person[];
  viewing: Person[];
  /** Everybody else, with a file they have open. */
  others: { person: Person; path: string | null; isEditing: boolean }[];
}

/** Groups people by what they do in the active file. */
function groupPeople(): Groups {
  const document = vscode.window.activeTextEditor?.document;
  const path = document ? toSharedPath(document.uri) : null;
  const current = files.find((file) => file.path === path);
  const sorted = [...people.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const groups: Groups = { path: current ? path : null, editing: [], viewing: [], others: [] };
  for(const person of sorted) {
    if(current?.editors.includes(person.id)) {
      groups.editing.push(person);
    } else if(current?.viewers.includes(person.id)) {
      groups.viewing.push(person);
    } else {
      const edited = files.find((file) => file.editors.includes(person.id));
      const file = edited ?? files.find((other) => other.viewers.includes(person.id));
      groups.others.push({ person, path: file?.path ?? null, isEditing: edited !== undefined });
    }
  }
  return groups;
}

function label({ id, name }: Person): string {
  return id === session.userId ? `${name} (you)` : name;
}

function refresh(): void {
  if(!statusBar) return;
  if(state === "offline") {
    picker?.hide();
    statusBar.text = "$(organization) Collaborate";
    statusBar.tooltip = "Sync: start or join a session";
    statusBar.command = "sync.start";
    statusBar.accessibilityInformation = undefined;
    if(vscode.workspace.workspaceFolders?.length) statusBar.show();
    else statusBar.hide();
    return;
  }
  statusBar.show();
  if(state !== "connected") {
    statusBar.text = `$(sync~spin) ${state === "connecting" ? "Connecting" : "Reconnecting"}`;
    statusBar.tooltip = "Sync: your edits are sent as soon as the connection is back";
    statusBar.command = undefined;
    return;
  }
  const { editing, viewing, others } = groupPeople();
  const parts = [`$(organization) ${people.size}`];
  if(editing.length > 0) parts.push(`$(edit) ${editing.length}`);
  if(viewing.length > 0) parts.push(`$(eye) ${viewing.length}`);
  statusBar.text = parts.join(" | ");
  statusBar.command = "sync.showPeople";
  statusBar.accessibilityInformation = {
    label: `${people.size} people connected, ${editing.length} editing and ${viewing.length} viewing this file`,
  };

  // Names are written by other users: appendText keeps them from being treated as Markdown.
  const tooltip = new vscode.MarkdownString("", true);
  const section = (title: string, icon: string, names: string[]) => {
    if(names.length === 0) return;
    tooltip.appendMarkdown(`**${title}**\n\n`);
    for(const name of names) tooltip.appendMarkdown(`$(${icon}) `).appendText(name).appendMarkdown("\n\n");
  };
  section("Editing", "edit", editing.map(label));
  section("Viewing", "eye", viewing.map(label));
  section("Elsewhere", "account", others.map(({ person }) => label(person)));
  statusBar.tooltip = tooltip;

  if(picker) picker.items = listPeople();
}

/** One person per line, grouped under headings. */
function listPeople(): PersonItem[] {
  const { path, editing, viewing, others } = groupPeople();
  const items: PersonItem[] = [];
  const section = (title: string, entries: PersonItem[]) => {
    if(entries.length > 0) items.push({ label: title, kind: vscode.QuickPickItemKind.Separator }, ...entries);
  };
  const entry = (icon: string, person: Person, file: string | null, description?: string): PersonItem => ({
    label: `$(${icon}) ${label(person).replace(/\$\(/g, "$ (")}`,
    description,
    userId: person.id,
    path: file ?? undefined,
    name: person.name,
    buttons: session.isOwner && person.id !== session.userId ? [removeButton] : [],
  });
  section(`Editing ${path}`, editing.map((person) => entry("edit", person, path)));
  section(`Viewing ${path}`, viewing.map((person) => entry("eye", person, path)));
  section(path ? "Elsewhere" : "Connected", others.map(({ person, path: file, isEditing }) =>
    entry(isEditing ? "edit" : "account", person, file, file ?? "no file open")
  ));
  return items;
}

function showPeople(): void {
  if(state !== "connected") {
    vscode.window.showInformationMessage("Sync: You are not in a session.");
    return;
  }
  picker?.dispose();
  const current = picker = vscode.window.createQuickPick<PersonItem>();
  current.title = `${people.size} connected`;
  current.placeholder = "Select a person to go to their cursor";
  current.items = listPeople(); // kept up to date by refresh() while the list is open
  current.onDidAccept(() => {
    const [item] = current.selectedItems;
    current.hide();
    if(item?.userId && item.path && item.userId !== session.userId) goToUser(item.userId, item.path);
  });
  current.onDidTriggerItemButton(({ item }) => {
    current.hide();
    if(item.userId) void removePerson(item.userId, item.name ?? "this person");
  });
  current.onDidHide(() => {
    current.dispose();
    if(picker === current) picker = null;
  });
  current.show();
}

/** Behind the status bar item while we are not in a session. */
async function chooseStart(): Promise<void> {
  const choice = await vscode.window.showQuickPick([
    { label: "$(add) New Session", detail: "Share this folder and get a key to invite others", command: "sync.newSession" },
    { label: "$(plug) Join Existing Session", detail: "Enter a key you were given", command: "sync.joinSession" },
  ], { title: "SyncStream Collab" });
  if(choice) await vscode.commands.executeCommand(choice.command);
}

/** Only for the person who started the session. */
async function choosePerson(): Promise<void> {
  const others = [...people.values()].filter(({ id }) => id !== session.userId);
  if(others.length === 0) {
    vscode.window.showInformationMessage("Sync: Nobody else is in the session.");
    return;
  }
  const items = others.map(({ id, name }) => ({ label: name.replace(/\$\(/g, "$ ("), id, name }));
  const choice = await vscode.window.showQuickPick(items, { title: "Remove a person from the session" });
  if(choice) await removePerson(choice.id, choice.name);
}
