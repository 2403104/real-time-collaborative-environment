# Changes made in a terminal

Files that you create, change, rename or delete with a command are shared live, just like changes made in the VS Code editor or Explorer. This works for every program that changes files in the shared folder: `echo`, `sed`, `rm`, `mv`, `cp`, `git`, code formatters and generators, or another editor. It makes no difference whether you use the terminal in VS Code or a separate one.

You do not have to start anything. It works in every window that is in a session.

## What happens

| You run | The others get |
|---|---|
| `echo hello > a.txt`, `touch a.txt`, `cp -r src copy` | The new files and folders |
| `mkdir empty` | The folder, even if nothing is in it |
| `echo more >> a.txt`, `sed -i ...`, a formatter | The change, merged with what they are typing in that file |
| `mv a.txt b.txt`, `mv src lib` | A real rename: editors that have the file open switch to the new name and keep unsaved text |
| `rm a.txt`, `rm -rf folder` | The file or folder is deleted (on their computers through the trash) |
| `git checkout`, `git stash`, `git pull` | All files that changed. `.git` itself is never shared |

Changes usually arrive within a second. If the system reports no file events, it takes a little longer, see [below](#how-changes-are-noticed).

## Good to know

- **Not shared:** the same things as everywhere else, such as files excluded by `.gitignore`, `.env`, `node_modules`, binary files and files over 2 MB. See the [README](README.md#security-and-privacy).
- **Deleting a lot:** if more than 50 shared files disappear at once, you are asked whether to delete them for everybody. If you decline, they are restored.
- **Creating a lot:** you are also asked before more than 2,000 new files are shared.
- **Same file open with unsaved text:** the change is merged into the editor. When you save, VS Code may still say that the file on disk is newer. Choose **Overwrite**, because the text in the editor already contains both.
- **While VS Code is closed** nothing is watched. When you join again, new and changed files are shared, but files you deleted meanwhile come back.

## How it works

The code is in [`diskSync.ts`](extension/src/handlers/diskSync.ts), with the merging in [`mirror.ts`](extension/src/handlers/mirror.ts) and, on the server, `updateFromDisk` in [`openFiles.ts`](server/src/session/openFiles.ts).

### How changes are noticed

VS Code tells extensions only about files that are changed through VS Code itself. Its file watcher also reports others, but not reliably: Linux limits the number of watchers, and when the limit is reached, changes are missed without an error.

So the extension compares the folder with how it looked before. It reads names, sizes and times, not contents, which takes only milliseconds for a normal project. Three things decide when it looks:

1. an event of the file watcher, if there is one
2. a command that finishes in the VS Code terminal
3. a timer, every second, or less often in very large folders (at most 1% of the time is spent on it)

The events make it fast, the timer makes it reliable.

A change counts only if two looks, 0.3 seconds apart, show the same. This skips temporary files and files that are still being written.

### What is sent

| Difference | How it is recognised | Message on `/sync` |
|---|---|---|
| New | Was not there before, is not ignored | `CREATE` |
| Changed | Different size or time, and the hash of the content is different too | `UPDATE` |
| Renamed | A path is gone, and a new one has the same file number (inode) and creation time | `RENAME` |
| Deleted | A path is gone | `DELETE` |

Messages are numbered and kept until the server confirms them. If the connection is down, they are sent afterwards.

### How changes are merged

`UPDATE` contains the new content and the hash of the content the file had before. The server keeps the last few contents of every open file, so it can find the one the change is based on:

```
before:              one two
you, with a command: one two three
somebody typing:     ONE two
result:              ONE two three
```

It works out the difference between "before" and the new content, and adjusts it to everything typed since, exactly like an edit from an editor. People who have the file open see it as a normal edit.

If the file is open in your own window, VS Code normally loads the new content itself. If it does not, because there is unsaved text, the extension merges the change into the editor.

If the server does not know what the change is based on, the content of the session is used and your version is kept in `.sync-backup`.

### Two people rename or delete the same thing

The server handles renames and deletes one after the other, so the first one wins. The second one is refused, for example because the file has another name by now. That window then compares its whole folder with the session and repairs what is different, so both folders end up the same. Files that would be overwritten are kept in `.sync-backup`.

If you change a file with a command while somebody else renames it, your change is merged under the new name. If somebody else deletes it at that moment, the file comes back with your change.

### What prevents mistakes

- **No echo.** When the extension writes a file that came from the server, it remembers the hash. The next look finds nothing new, so nothing is sent back.
- **Nothing twice.** Only one `UPDATE` per file is on its way at a time, and the server recognises one that is sent again.
- **One after the other.** Looking at the folder and applying changes of others never run at the same time.
- **Unreadable is not deleted.** If a folder cannot be read, the whole look is ignored.

## Troubleshooting

**Changes arrive with a delay of more than a second.** The limit for file watchers is probably reached. On Linux you can raise it:

```bash
echo "fs.inotify.max_user_instances=512" | sudo tee /etc/sysctl.d/60-inotify.conf
sudo sysctl --system
```

Then restart VS Code.

**A file is not shared.** Check whether it is excluded: `git check-ignore -v <file>`.
