// CodeMirror uses Ctrl+Y for Windows redo and Shift+Mod+Z on Mac/Linux.
export const editorRedoKey =
  process.platform === 'win32' ? 'Control+y' : 'ControlOrMeta+Shift+Z';
