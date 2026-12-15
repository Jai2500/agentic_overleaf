import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  acceptAllTrackedChanges,
  acceptTrackedChange,
  buildProposedTextFromTrackedChanges,
  computeBackwardTrimmedText,
  getTrackChangesMap,
  listResolvedTrackedChanges,
  recordTrackedDeletion,
  recordTrackedInsertion,
  recordTrackedReplacement,
  rejectAllTrackedChanges,
  rejectTrackedChange,
  removeTrackedChangesByIds,
  resolveTrackedChangePositions,
  trimTrackedInsertionBackward,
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
    expect(acceptTrackedChange(ydoc, ytext, rep!.id)).toEqual({ ok: true });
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

  it('buildProposedTextFromTrackedChanges produces exact proposedText across inserts, deletes, and replacements without mutating Y.Text', () => {
    const initial = 'Alpha old word Beta remove_me Gamma.';
    const { ydoc, ytext } = createDoc(initial);

    // 1. Insert at start
    const cInsert = recordTrackedInsertion(ydoc, ytext, 0, '[START] ', ALICE, FILE_META)!;
    // 2. Replace "old word" -> "new phrase"
    const repStart = initial.indexOf('old word');
    const cReplace = recordTrackedReplacement(
      ydoc,
      ytext,
      repStart,
      repStart + 'old word'.length,
      'new phrase',
      BOB,
      FILE_META,
    )!;
    // 3. Delete "remove_me "
    const delStart = initial.indexOf('remove_me ');
    const cDelete = recordTrackedDeletion(
      ydoc,
      ytext,
      delStart,
      delStart + 'remove_me '.length,
      ALICE,
      FILE_META,
    ).record!;

    const builtAll = buildProposedTextFromTrackedChanges(initial, ydoc, ytext);
    expect(builtAll.count).toBe(3);
    expect(builtAll.appliedIds).toHaveLength(3);
    expect(builtAll.proposedText).toBe('[START] Alpha new phrase Beta Gamma.');
    // Canonical Y.Text MUST remain 100% untouched!
    expect(ytext.toString()).toBe(initial);

    // Selective promotion using explicit changeIds only applies chosen changes
    const builtSubset = buildProposedTextFromTrackedChanges(initial, ydoc, ytext, [
      cInsert.id,
      cReplace.id,
    ]);
    expect(builtSubset.count).toBe(2);
    expect(builtSubset.proposedText).toBe('[START] Alpha new phrase Beta remove_me Gamma.');
    expect(ytext.toString()).toBe(initial);

    // removeTrackedChangesByIds clears only the promoted subset
    expect(removeTrackedChangesByIds(ydoc, builtSubset.appliedIds)).toBe(2);
    const remaining = listResolvedTrackedChanges(ydoc, ytext);
    expect(remaining.map((r) => r.id)).toEqual([cDelete.id]);
    expect(ytext.toString()).toBe(initial);
  });

  it('computeBackwardTrimmedText handles char, word (Option/Ctrl+Backspace), and line (Cmd+Backspace) semantics', () => {
    // char (including surrogate pair emoji)
    expect(computeBackwardTrimmedText('abc', 'char')).toBe('ab');
    expect(computeBackwardTrimmedText('hi 🤖', 'char')).toBe('hi ');
    expect(computeBackwardTrimmedText('', 'char')).toBe('');

    // word
    expect(computeBackwardTrimmedText('hello world  ', 'word')).toBe('hello ');
    expect(computeBackwardTrimmedText('\\subsection{foo}', 'word')).toBe('\\subsection{foo');
    expect(computeBackwardTrimmedText('foo bar', 'word')).toBe('foo ');
    expect(computeBackwardTrimmedText('hello', 'word')).toBe('');
    expect(computeBackwardTrimmedText('line1\n', 'word')).toBe('line1');
    expect(computeBackwardTrimmedText('line1\n  foo', 'word')).toBe('line1\n  ');
    expect(computeBackwardTrimmedText('line1\n  ', 'word')).toBe('line1\n');

    // line
    expect(computeBackwardTrimmedText('single line text', 'line')).toBe('');
    expect(computeBackwardTrimmedText('first\nsecond line', 'line')).toBe('first\n');
    expect(computeBackwardTrimmedText('first\n', 'line')).toBe('first');
  });

  it('trimTrackedInsertionBackward trims at offset 0, trims words/lines without deleting canonical text, and reverts replace to delete', () => {
    const { ydoc, ytext } = createDoc('Existing canonical text.');

    // 1. Offset 0 insertion + char backspace + word backspace removes record cleanly
    recordTrackedInsertion(ydoc, ytext, 0, 'hello world', ALICE, FILE_META);
    const w1 = trimTrackedInsertionBackward(ydoc, ytext, 0, ALICE, 'word');
    expect(w1.trimmedOwnInsertion).toBe(true);
    expect(w1.record?.insertedText).toBe('hello ');

    const c1 = trimTrackedInsertionBackward(ydoc, ytext, 0, ALICE, 'char');
    expect(c1.trimmedOwnInsertion).toBe(true);
    expect(c1.record?.insertedText).toBe('hello');

    const l1 = trimTrackedInsertionBackward(ydoc, ytext, 0, ALICE, 'line');
    expect(l1.trimmedOwnInsertion).toBe(true);
    expect(l1.record).toBeNull();
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(0);
    expect(ytext.toString()).toBe('Existing canonical text.');

    // 2. Multi-line insertion trimmed with Cmd+Backspace ('line')
    recordTrackedInsertion(ydoc, ytext, 8, ' alpha\nbeta gamma', ALICE, FILE_META);
    const l2 = trimTrackedInsertionBackward(ydoc, ytext, 8, ALICE, 'line');
    expect(l2.trimmedOwnInsertion).toBe(true);
    expect(l2.record?.insertedText).toBe(' alpha\n');

    const l3 = trimTrackedInsertionBackward(ydoc, ytext, 8, ALICE, 'line');
    expect(l3.record?.insertedText).toBe(' alpha');

    // Different author at same offset returns trimmedOwnInsertion: false
    const other = trimTrackedInsertionBackward(ydoc, ytext, 8, BOB, 'word');
    expect(other.trimmedOwnInsertion).toBe(false);
    expect(other.record).toBeNull();

    // 3. Replacement reverts cleanly back to 'delete' when insertedText becomes empty
    const repStart = ytext.toString().indexOf('canonical');
    const repEnd = repStart + 'canonical'.length;
    recordTrackedReplacement(ydoc, ytext, repStart, repEnd, 'proposed', ALICE, FILE_META);
    const rev = trimTrackedInsertionBackward(ydoc, ytext, repEnd, ALICE, 'word');
    expect(rev.trimmedOwnInsertion).toBe(true);
    expect(rev.record?.kind).toBe('delete');
    expect(rev.record?.deletedText).toBe('canonical');
    expect(rev.record?.insertedText).toBe('');
    expect(ytext.toString()).toBe('Existing canonical text.');
  });

  it('refuses silent deletion when tracked change is marked staleAfterMerge or live span no longer matches deletedText', () => {
    const { ydoc, ytext } = createDoc('Alpha original claim Beta.');
    const start = ytext.toString().indexOf('original claim');
    const end = start + 'original claim'.length;

    const rep = recordTrackedReplacement(
      ydoc,
      ytext,
      start,
      end,
      'human suggestion',
      ALICE,
      FILE_META,
    )!;

    // Case 1: Server merge marks suggestion staleAfterMerge
    const map = getTrackChangesMap(ydoc);
    map.set(rep.id, {
      ...rep,
      staleAfterMerge: {
        proposalId: 'prp_agent_1',
        mergedAt: new Date().toISOString(),
        priorCanonicalText: 'original claim',
      },
    });
    expect(acceptTrackedChange(ydoc, ytext, rep.id)).toEqual({
      ok: false,
      reason: 'stale_target_text',
    });
    // Canonical text and record remain untouched (never corrupted)
    expect(ytext.toString()).toBe('Alpha original claim Beta.');
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(1);
    expect(acceptAllTrackedChanges(ydoc, ytext)).toBe(0);
    expect(ytext.toString()).toBe('Alpha original claim Beta.');

    // Case 2: Clear staleAfterMerge, then mutate canonical text under the span directly
    map.set(rep.id, rep);
    ytext.delete(start, 'original claim'.length);
    ytext.insert(start, 'newly merged agent theorem');

    const resolved = listResolvedTrackedChanges(ydoc, ytext);
    expect(resolved[0].targetTextMismatched).toBe(true);
    expect(acceptTrackedChange(ydoc, ytext, rep.id)).toEqual({
      ok: false,
      reason: 'stale_target_text',
    });
    expect(ytext.toString()).toBe('Alpha newly merged agent theorem Beta.');

    // Explicit discard/reject cleans up the stale suggestion safely
    expect(rejectTrackedChange(ydoc, rep.id)).toBe(true);
    expect(listResolvedTrackedChanges(ydoc, ytext)).toHaveLength(0);
    expect(ytext.toString()).toBe('Alpha newly merged agent theorem Beta.');
  });

  it('never deletes live text on expanded insert accept, skips stale/mismatched/overlapping spans on promotion, and ignores stale records when coalescing', () => {
    // 1. Insert with expanded [from, to] span due to concurrent edits must never delete live text
    const { ydoc, ytext } = createDoc('Hello world.');
    const ins = recordTrackedInsertion(ydoc, ytext, 5, ' brave', ALICE, FILE_META)!;
    // Simulate a wider from..to span on an insert record (e.g. concurrent remote edit shifted toRelPos)
    const map = getTrackChangesMap(ydoc);
    map.set(ins.id, {
      ...ins,
      fromRelPosJson: JSON.stringify(Y.createRelativePositionFromTypeIndex(ytext, 5)),
      toRelPosJson: JSON.stringify(Y.createRelativePositionFromTypeIndex(ytext, 11)),
    });
    expect(acceptTrackedChange(ydoc, ytext, ins.id)).toEqual({ ok: true });
    expect(ytext.toString()).toBe('Hello brave world.');

    // Same guard in acceptAllTrackedChanges
    const ins2 = recordTrackedInsertion(ydoc, ytext, 0, 'Say: ', ALICE, FILE_META)!;
    map.set(ins2.id, {
      ...ins2,
      fromRelPosJson: JSON.stringify(Y.createRelativePositionFromTypeIndex(ytext, 0)),
      toRelPosJson: JSON.stringify(Y.createRelativePositionFromTypeIndex(ytext, 5)),
    });
    expect(acceptAllTrackedChanges(ydoc, ytext)).toBe(1);
    expect(ytext.toString()).toBe('Say: Hello brave world.');

    // 2. Coalescing ignores staleAfterMerge records
    const { ydoc: ydoc2, ytext: ytext2 } = createDoc('Alpha Beta Gamma.');
    const staleIns = recordTrackedInsertion(ydoc2, ytext2, 5, ' stale', ALICE, FILE_META)!;
    const map2 = getTrackChangesMap(ydoc2);
    map2.set(staleIns.id, {
      ...staleIns,
      staleAfterMerge: {
        proposalId: 'prp_9',
        mergedAt: new Date().toISOString(),
        priorCanonicalText: 'Alpha',
      },
    });
    const freshIns = recordTrackedInsertion(ydoc2, ytext2, 5, ' fresh', ALICE, FILE_META)!;
    expect(freshIns.id).not.toBe(staleIns.id);
    expect(map2.get(staleIns.id)?.staleAfterMerge).toBeDefined();

    // 3. buildProposedTextFromTrackedChanges skips staleAfterMerge, targetTextMismatched, and overlapping ranges
    const startBeta = ytext2.toString().indexOf('Beta');
    const repA = recordTrackedReplacement(
      ydoc2,
      ytext2,
      startBeta,
      startBeta + 'Beta Gamma'.length,
      'BETA_A',
      ALICE,
      FILE_META,
    )!;
    const repB = recordTrackedReplacement(
      ydoc2,
      ytext2,
      startBeta + 2,
      startBeta + 'Beta Gamma'.length,
      'BETA_B',
      BOB,
      FILE_META,
    )!;

    const built = buildProposedTextFromTrackedChanges(ytext2.toString(), ydoc2, ytext2);
    // staleIns is skipped; only one of the overlapping replacements applies cleanly alongside freshIns
    expect(built.appliedIds).not.toContain(staleIns.id);
    expect(built.appliedIds).toContain(freshIns.id);
    expect(built.appliedIds).toContain(repB.id);
    expect(built.appliedIds).not.toContain(repA.id);
    expect(built.proposedText).toBe('Alpha fresh BeBETA_B.');
  });
});
