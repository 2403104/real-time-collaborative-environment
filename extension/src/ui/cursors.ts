// Draws the cursors and selections of other users.
import * as vscode from "vscode";
import { getName } from "./people";

/** One cursor or selection: [anchor, active]. */
export type CursorRange = [number, number];

const COLORS = ["#e5484d", "#3e9bff", "#30a46c", "#f76b15", "#ab6bf7", "#e93d82", "#12a594", "#c99a00"];
const NAME_DURATION = 2000; // ms

interface Style {
  caret: vscode.TextEditorDecorationType;
  selection: vscode.TextEditorDecorationType;
  name: vscode.TextEditorDecorationType;
  color: string;
  nameTimer?: NodeJS.Timeout;
}

const styles = new Map<string, Style>(); // by userId

export function getColor(userId: string): string {
  return COLORS[parseInt(userId.slice(0, 6), 16) % COLORS.length] ?? COLORS[0];
}

function getStyle(userId: string): Style {
  let style = styles.get(userId);
  if(!style) {
    const color = getColor(userId);
    style = {
      color,
      // The caret is drawn on top of the text, so that it does not push the text to the side.
      caret: vscode.window.createTextEditorDecorationType({
        before: {
          contentText: "",
          textDecoration: `none; position: absolute; display: inline-block; width: 2px; height: 1.35em; background: ${color}; z-index: 1; pointer-events: none;`,
        },
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
        overviewRulerColor: color,
        overviewRulerLane: vscode.OverviewRulerLane.Full,
      }),
      selection: vscode.window.createTextEditorDecorationType({
        backgroundColor: color + "40",
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
      }),
      name: vscode.window.createTextEditorDecorationType({
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
      }),
    };
    styles.set(userId, style);
  }
  return style;
}

export function renderCursors(editor: vscode.TextEditor, userId: string, cursors: vscode.Selection[], withName: boolean): void {
  if(cursors.length === 0 && !styles.has(userId)) return;
  const style = getStyle(userId);
  const name = getName(userId);
  editor.setDecorations(style.caret, cursors.map(({ active }) => ({
    range: new vscode.Range(active, active),
    hoverMessage: new vscode.MarkdownString().appendText(name),
  })));
  editor.setDecorations(style.selection, cursors.filter((cursor) => !cursor.isEmpty));

  if(cursors.length === 0) {
    editor.setDecorations(style.name, []);
  } else if(withName) {
    const { active } = cursors[0];
    editor.setDecorations(style.name, [{
      range: new vscode.Range(active, active),
      renderOptions: { before: {
        contentText: name,
        color: "#ffffff",
        // Above the line, or below it if there is no space above.
        textDecoration: `none; position: absolute; top: ${active.line === 0 ? "1.35em" : "-1.2em"}; padding: 0 4px; border-radius: 3px; font-size: 0.8em; line-height: 1.4em; background: ${style.color}; white-space: nowrap; z-index: 2; pointer-events: none;`,
      } },
    }]);
    clearTimeout(style.nameTimer);
    style.nameTimer = setTimeout(() => {
      for(const visible of vscode.window.visibleTextEditors) visible.setDecorations(style.name, []);
    }, NAME_DURATION);
  }
}

export function removeCursors(userId: string): void {
  const style = styles.get(userId);
  if(!style) return;
  clearTimeout(style.nameTimer);
  style.caret.dispose();
  style.selection.dispose();
  style.name.dispose();
  styles.delete(userId);
}

export function removeAllCursors(): void {
  for(const userId of [...styles.keys()]) removeCursors(userId);
}
