import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  acceptAllTrackedChanges,
  acceptTrackedChange,
  listResolvedTrackedChanges,
  recordTrackedDeletion,
  recordTrackedInsertion,
  recordTrackedReplacement,
  rejectAllTrackedChanges,
  rejectTrackedChange,
  resolveTrackedChangePositions,
} from '../src/editor/trackChanges';

const ALICE = {
  principalId: 'usr_alice',
  name: 'Alice Chen',
  color: '#4F46E5',
};

const BOB = {
  principalId: 'usr_bob',
  name: 'Bob Patel',
  color: '#059669',
};

const FILE_META = {
  fileId: 'file_main',
  filePath: 'main.tex',
};

function createDoc(initialText: string): { ydoc: Y.Doc; ytext: Y.Text } {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('content');
  ytext.insert(0, initialText);
  return { ydoc, ytext };
}

describe('CRDT Human Track Changes (Suggesting Mode)', () => {
  it('coalesces continuous typing by the same author into a single tracked insertion without mutating Y.Text', () => {
    const { ydoc, ytext } = createDoc('Hello world.');
    const insertPos = 5; // right after "Hello"

    for (const ch of ' brave new') {
      recordTrackedInsertion(ydoc, ytext, insertPos, ch, ALICE, FILE_META);
    }

    // Canonical Y.Text remains 100% untouched & valid LaTeX!
    expect(ytext.toString()).toBe('Hello world.');

    const changes = listResolvedTrackedChanges(ydoc, ytext);
    expect(changes).toHaveLength(1);
    expect(changes[0].kind).toBe('insert');
    expect(changes[0].insertedText).toBe(' brave new');
    expect(changes[0].from).toBe(5);
    expect(changes[0].to).toBe(5);
    expect(changes[0].line).toBe(1);

    // Different author at the same offset creates a separate tracked change
    recordTrackedInsertion(ydoc, ytext, insertPos, ' dear', BOB, FILE_META);
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(2);
  });

  it('trims own insertion on backspace and deletes record when empty, then coalesces canonical deletions', () => {
    const { ydoc, ytext } = createDoc('Alpha Beta Gamma');
    // Insert "XY" at offset 6
    recordTrackedInsertion(ydoc, ytext, 6, 'X', ALICE, FILE_META);
    recordTrackedInsertion(ydoc, ytext, 6, 'Y', ALICE, FILE_META);
    expect(listResolvedTrackedChanges(ydoc, ytext)[0].insertedText).toBe('XY');

    // Backspace once -> trims 'Y'
    const back1 = recordTrackedDeletion(ydoc, ytext, 5, 6, ALICE, FILE_META);
    expect(back1.trimmedOwnInsertion).toBe(true);
    expect(listResolvedTrackedChanges(ydoc, ytext)[0].insertedText).toBe('X');

    // Backspace second time -> removes empty insertion record completely
    const back2 = recordTrackedDeletion(ydoc, ytext, 5, 6, ALICE, FILE_META);
    expect(back2.trimmedOwnInsertion).toBe(true);
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(0);

    // Backspace into canonical text [5, 6] (" ") then [4, 5] ("a") -> coalesces into single [4, 6] delete!
    const del1 = recordTrackedDeletion(ydoc, ytext, 5, 6, ALICE, FILE_META);
    expect(del1.trimmedOwnInsertion).toBe(false);
    const del2 = recordTrackedDeletion(ydoc, ytext, 4, 5, ALICE, FILE_META);
    expect(del2.trimmedOwnInsertion).toBe(false);

    const changes = listResolvedTrackedChanges(ydoc, ytext);
    expect(changes).toHaveLength(1);
    expect(changes[0].kind).toBe('delete');
    expect(changes[0].from).toBe(4);
    expect(changes[0].to).toBe(6);
    expect(changes[0].deletedText).toBe('a ');
    expect(ytext.toString()).toBe('Alpha Beta Gamma');
  });

  it('records replacement, accepts into Y.Text atomically, and leaves Y.Text intact on reject', () => {
    const { ydoc, ytext } = createDoc('\\section{Intro}\nOld claim here.');
    const oldStart = ytext.toString().indexOf('Old claim');
    const oldEnd = oldStart + 'Old claim'.length;

    const rep = recordTrackedReplacement(
      ydoc,
      ytext,
      oldStart,
      oldEnd,
      'Verified theorem',
      ALICE,
      FILE_META,
    );
    expect(rep).not.toBeNull();
    expect(rep!.kind).toBe('replace');
    expect(rep!.deletedText).toBe('Old claim');
    expect(rep!.insertedText).toBe('Verified theorem');
    expect(ytext.toString()).toBe('\\section{Intro}\nOld claim here.');

    // Rejecting a second change leaves canonical Y.Text completely untouched
    const ins = recordTrackedInsertion(ydoc, ytext, 0, '% Draft\n', BOB, FILE_META)!;
    expect(rejectTrackedChange(ydoc, ins.id)).toBe(true);
    expect(ytext.toString()).toBe('\\section{Intro}\nOld claim here.');

    // Accepting the replacement updates Y.Text accurately and removes the tracked record
    expect(acceptTrackedChange(ydoc, ytext, rep!.id)).toBe(true);
    expect(ytext.toString()).toBe('\\section{Intro}\nVerified theorem here.');
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(0);
  });

  it('preserves Y.RelativePosition anchors when canonical edits happen above and safely applies acceptAllTrackedChanges', () => {
    const { ydoc, ytext } = createDoc('Line 1\nLine 2\nLine 3\n');

    // Track changes on line 2 and line 3
    const line2Start = ytext.toString().indexOf('Line 2');
    const line3Start = ytext.toString().indexOf('Line 3');

    const c1 = recordTrackedReplacement(
      ydoc,
      ytext,
      line2Start,
      line2Start + 6,
      'Second Line',
      ALICE,
      FILE_META,
    )!;
    const c2 = recordTrackedInsertion(
      ydoc,
      ytext,
      line3Start + 6,
      ' (done)',
      BOB,
      FILE_META,
    )!;

    // A co-author makes a canonical edit ABOVE line 2!
    ytext.insert(0, '\\section{New Header}\n');

    const pos1 = resolveTrackedChangePositions(ydoc, ytext, c1);
    const pos2 = resolveTrackedChangePositions(ydoc, ytext, c2);
    expect(pos1).not.toBeNull();
    expect(pos2).not.toBeNull();
    expect(pos1!.line).toBe(3);
    expect(pos2!.line).toBe(4);
    expect(ytext.toString().slice(pos1!.from, pos1!.to)).toBe('Line 2');

    // Accept all applies in descending offset order with zero offset corruption
    const acceptedCount = acceptAllTrackedChanges(ydoc, ytext);
    expect(acceptedCount).toBe(2);
    expect(ytext.toString()).toBe('\\section{New Header}\nLine 1\nSecond Line\nLine 3 (done)\n');
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(0);

    // Reject all clears multiple changes without touching Y.Text
    recordTrackedInsertion(ydoc, ytext, 0, 'A', ALICE, FILE_META);
    recordTrackedDeletion(ydoc, ytext, 0, 5, BOB, FILE_META);
    expect(rejectAllTrackedChanges(ydoc)).toBe(2);
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(0);
    expect(ytext.toString()).toBe('\\section{New Header}\nLine 1\nSecond Line\nLine 3 (done)\n');
  });
});
