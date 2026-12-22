import { EditorState, Transaction } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';

export function createVimUndoGrouping() {
  let cm;
  let lastChangeOperation;
  let insertion;

  // CodeMirror deliberately skips transaction filters when replaying history.
  const replayBoundary = EditorView.updateListener.of(({ transactions }) => {
    if (insertion && transactions.some((tr) => tr.isUserEvent('undo') || tr.isUserEvent('redo'))) {
      insertion.changed = false;
    }
  });

  const grouping = EditorState.transactionFilter.of((transaction) => {
    if (!transaction.docChanged) {
      if (insertion && transaction.selection && transaction.isUserEvent('select')
          && !transaction.selection.eq(transaction.startState.selection)) {
        insertion.changed = false;
      }
      return transaction;
    }
    if (transaction.annotation(Transaction.addToHistory) === false) return transaction;
    if (insertion) {
      // The Vim adapter already uses this tag to join multiple transactions
      // into one undo step, even when a selection or a pause lies between them.
      if (insertion.changed) return [{ userEvent: 'input.type.compose' }, transaction];
      insertion.changed = true;
      return [transaction, { annotations: isolateHistory.of('before') }];
    }
    const operation = cm?.curOp;
    if (!operation?.isVimOp || operation === lastChangeOperation) return transaction;
    lastChangeOperation = operation;
    return [transaction, { annotations: isolateHistory.of('before') }];
  });

  function attach(editor) {
    cm = editor;
    lastChangeOperation = undefined;
    insertion = undefined;
    editor.on('vim-mode-change', ({ mode }) => {
      if (mode === 'insert' || mode === 'replace') {
        // o/O and change operators modify the buffer before emitting the mode change.
        insertion ??= { changed: Boolean(editor.curOp && editor.curOp === lastChangeOperation) };
      } else {
        insertion = undefined;
      }
    });
  }

  return { extension: [grouping, replayBoundary], attach };
}
