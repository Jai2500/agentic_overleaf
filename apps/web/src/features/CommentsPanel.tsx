import React, { useMemo, useState } from 'react';
import {
  MessageSquare,
  CheckCircle2,
  RotateCcw,
  ArrowUpRight,
  Send,
  MapPin,
} from 'lucide-react';
import type { CommentThread, DocumentFile, Principal } from '@colatex/shared';
import {
  useCreateComment,
  usePromoteComment,
  useUpdateCommentStatus,
} from '../api/queries';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { PrincipalBadge } from '../components/PrincipalBadge';

interface CommentsPanelProps {
  projectId: string;
  files: DocumentFile[];
  principalsById: Map<string, Principal>;
  comments: CommentThread[];
}

export const CommentsPanel: React.FC<CommentsPanelProps> = ({
  projectId,
  files,
  principalsById,
  comments,
}) => {
  const activeCommentThreadId = useWorkspaceStore((s) => s.activeCommentThreadId);
  const setActiveCommentThreadId = useWorkspaceStore((s) => s.setActiveCommentThreadId);
  const jumpToEditorLine = useWorkspaceStore((s) => s.jumpToEditorLine);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);

  const createComment = useCreateComment(projectId);
  const updateStatus = useUpdateCommentStatus(projectId);
  const promoteComment = usePromoteComment(projectId);

  const [statusFilter, setStatusFilter] = useState<'open' | 'resolved'>('open');
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [promoteTitle, setPromoteTitle] = useState('');
  const [promoteStage, setPromoteStage] = useState<'open_qa' | 'framing' | 'blind_propose'>('open_qa');

  const filesById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);

  const filtered = useMemo(
    () =>
      comments.filter((t) =>
        statusFilter === 'open' ? t.status !== 'resolved' : t.status === 'resolved',
      ),
    [comments, statusFilter],
  );

  const handleReply = async (thread: CommentThread) => {
    const body = (replyDrafts[thread.thread_id] ?? '').trim();
    if (!body) return;
    await createComment.mutateAsync({
      file_id: thread.file_id,
      thread_id: thread.thread_id,
      anchor_start_relpos: thread.anchor_start_relpos,
      anchor_end_relpos: thread.anchor_end_relpos,
      quote_selector: thread.quote_selector,
      fallback_start_line: thread.fallback_start_line,
      fallback_end_line: thread.fallback_end_line,
      category: 'comment',
      body_md: body,
      mentions: [],
    });
    setReplyDrafts((prev) => ({ ...prev, [thread.thread_id]: '' }));
  };

  const handlePromote = async (thread: CommentThread) => {
    const title = promoteTitle.trim() || `Discuss: ${thread.quote_selector.exact.slice(0, 60)}`;
    await promoteComment.mutateAsync({
      threadId: thread.thread_id,
      input: {
        title,
        topics: [],
        initial_stage: promoteStage,
        invited_handles: [],
      },
    });
    setPromotingId(null);
    setPromoteTitle('');
    openDrawerTab('discussions');
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between shrink-0">
        <div className="inline-flex rounded-lg bg-gray-100 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setStatusFilter('open')}
            className={`px-2.5 py-1 rounded-md font-medium ${
              statusFilter === 'open'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            Open ({comments.filter((c) => c.status !== 'resolved').length})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('resolved')}
            className={`px-2.5 py-1 rounded-md font-medium ${
              statusFilter === 'resolved'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            Resolved ({comments.filter((c) => c.status === 'resolved').length})
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {filtered.length === 0 ? (
          <div className="text-center py-10 text-xs text-gray-500 space-y-1.5">
            <MessageSquare className="w-7 h-7 text-gray-300 mx-auto" />
            <p className="font-medium text-gray-700">No {statusFilter} inline comments</p>
            <p className="text-[11px] text-gray-400">
              Highlight any passage in the LaTeX editor and click &ldquo;Comment on selection&rdquo;.
            </p>
          </div>
        ) : (
          filtered.map((thread) => {
            const file = filesById.get(thread.file_id);
            const filePath = thread.file_path ?? file?.path ?? 'main.tex';
            const isSelected = activeCommentThreadId === thread.thread_id;

            return (
              <div
                key={thread.thread_id}
                onClick={() => setActiveCommentThreadId(thread.thread_id)}
                className={`rounded-xl border bg-white p-3 space-y-2.5 transition-colors ${
                  isSelected ? 'border-amber-400 ring-1 ring-amber-100' : 'border-gray-200'
                }`}
              >
                {/* Quote Anchor Header */}
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      jumpToEditorLine(filePath, thread.fallback_start_line ?? 1, 1)
                    }
                    className="text-left min-w-0 group"
                  >
                    <div className="inline-flex items-center gap-1 text-[10px] font-mono text-amber-800 group-hover:underline">
                      <MapPin className="w-3 h-3" />
                      {filePath}
                      {thread.fallback_start_line ? `:L${thread.fallback_start_line}` : ''}
                    </div>
                    {thread.quote_selector.exact && (
                      <blockquote className="mt-1 pl-2 border-l-2 border-amber-300 text-[11px] italic text-gray-600 line-clamp-2">
                        &ldquo;{thread.quote_selector.exact}&rdquo;
                      </blockquote>
                    )}
                  </button>

                  <div className="flex items-center gap-1 shrink-0">
                    {thread.status !== 'resolved' ? (
                      <button
                        type="button"
                        onClick={() =>
                          void updateStatus.mutateAsync({
                            threadId: thread.thread_id,
                            input: { status: 'resolved' },
                          })
                        }
                        className="p-1 rounded hover:bg-emerald-50 text-gray-500 hover:text-emerald-700"
                        title="Resolve thread"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          void updateStatus.mutateAsync({
                            threadId: thread.thread_id,
                            input: { status: 'open' },
                          })
                        }
                        className="p-1 rounded hover:bg-gray-100 text-gray-500 hover:text-gray-800"
                        title="Reopen thread"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Thread Messages */}
                <div className="space-y-2 divide-y divide-gray-100">
                  {thread.comments.map((msg) => (
                    <div key={msg.id} className="pt-2 first:pt-0 space-y-1">
                      <div className="flex items-center justify-between">
                        <PrincipalBadge
                          principal={principalsById.get(msg.author_principal_id)}
                          principalsById={principalsById}
                          fallbackId={msg.author_principal_id}
                          size="xs"
                        />
                        <span className="text-[10px] text-gray-400">
                          {new Date(msg.created_at).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                      <p className="text-xs text-gray-800 whitespace-pre-wrap leading-relaxed">
                        {msg.body_md}
                      </p>
                    </div>
                  ))}
                </div>

                {/* Promote to Board */}
                {thread.promoted_to_discussion_id ? (
                  <div className="text-[11px] text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-md px-2 py-1 flex items-center justify-between">
                    <span>Promoted to Discussion Board</span>
                    <button
                      type="button"
                      onClick={() => openDrawerTab('discussions')}
                      className="font-medium underline"
                    >
                      Open
                    </button>
                  </div>
                ) : promotingId === thread.thread_id ? (
                  <div className="p-2 rounded-lg bg-indigo-50/70 border border-indigo-200 space-y-2">
                    <input
                      value={promoteTitle}
                      onChange={(e) => setPromoteTitle(e.target.value)}
                      placeholder="Discussion topic title..."
                      className="w-full rounded border border-indigo-200 bg-white px-2 py-1 text-xs"
                    />
                    <div className="flex items-center justify-between gap-2">
                      <select
                        value={promoteStage}
                        onChange={(e) =>
                          setPromoteStage(e.target.value as 'open_qa' | 'framing' | 'blind_propose')
                        }
                        className="rounded border border-indigo-200 bg-white px-2 py-1 text-[11px]"
                      >
                        <option value="open_qa">Open Q&amp;A</option>
                        <option value="framing">SOP: Framing</option>
                        <option value="blind_propose">SOP: Blind Round-1</option>
                      </select>
                      <div className="flex gap-1">
                        <button
                          type="button"
                          onClick={() => setPromotingId(null)}
                          className="px-2 py-1 text-[11px] text-gray-600"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => void handlePromote(thread)}
                          className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[11px] font-medium"
                        >
                          Promote
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between pt-1 border-t border-gray-100">
                    <button
                      type="button"
                      onClick={() => {
                        setPromotingId(thread.thread_id);
                        setPromoteTitle(
                          `Discuss: ${thread.quote_selector.exact.slice(0, 50) || filePath}`,
                        );
                      }}
                      className="inline-flex items-center gap-1 text-[11px] text-indigo-700 hover:underline font-medium"
                    >
                      <ArrowUpRight className="w-3 h-3" />
                      Promote to Board
                    </button>
                  </div>
                )}

                {/* Reply Input */}
                {thread.status !== 'resolved' && (
                  <div className="flex items-center gap-1.5 pt-1">
                    <input
                      value={replyDrafts[thread.thread_id] ?? ''}
                      onChange={(e) =>
                        setReplyDrafts((prev) => ({
                          ...prev,
                          [thread.thread_id]: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleReply(thread);
                        }
                      }}
                      placeholder="Reply..."
                      className="flex-1 rounded-md border border-gray-200 px-2.5 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-amber-400"
                    />
                    <button
                      type="button"
                      onClick={() => void handleReply(thread)}
                      disabled={!(replyDrafts[thread.thread_id] ?? '').trim()}
                      className="p-1.5 rounded-md bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-40"
                    >
                      <Send className="w-3 h-3" />
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
