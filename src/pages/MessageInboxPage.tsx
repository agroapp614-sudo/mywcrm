import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCheck,
  FileText,
  MessageSquare,
  Pause,
  Play,
  RefreshCw,
  Search,
  Send,
} from 'lucide-react';
import type { Conversation, Message, NavSection, WhatsAppAccount } from '../types';
import { api } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import {
  subscribeUserConversationMessages,
  subscribeUserConversations,
} from '../lib/userFirestore';
import {
  computeCustomerServiceWindow,
  CUSTOMER_SERVICE_WINDOW_MS,
  formatRemainingWindow,
  formatShortTime,
  getInitials,
  parseTimestampMs,
  phoneDigitsOnly,
  statusLabel,
} from '../lib/format';

interface MessageInboxPageProps {
  conversations: Conversation[];
  accounts: WhatsAppAccount[];
  selectedConversationId: string | null;
  onSelectConversation: (id: string | null) => void;
  onRefreshConversations: (silent?: boolean) => void | Promise<void>;
  onNavigate: (section: NavSection) => void;
  onSendTemplateForPhone: (phone: string) => void;
}

const POLL_INTERVAL_MS = 12_000;

export function MessageInboxPage({
  conversations,
  accounts,
  selectedConversationId,
  onSelectConversation,
  onRefreshConversations,
  onNavigate,
  onSendTemplateForPhone,
}: MessageInboxPageProps) {
  const { user, whatsappConfig } = useAuth();

  const [search, setSearch] = useState('');
  const [backendMessages, setBackendMessages] = useState<Message[]>([]);
  const [liveConversations, setLiveConversations] = useState<Conversation[]>([]);
  const [liveMessagesById, setLiveMessagesById] = useState<Message[]>([]);
  const [liveMessagesByWaId, setLiveMessagesByWaId] = useState<Message[]>([]);
  const [activeConv, setActiveConv] = useState<Conversation | null>(null);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const endOfMessagesRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const selectedIdRef = useRef<string | null>(selectedConversationId);
  selectedIdRef.current = selectedConversationId;

  useEffect(() => {
    mountedRef.current = true;
    // Refresh the 24-hour window countdown once per minute while the inbox is open.
    const clock = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => {
      mountedRef.current = false;
      window.clearInterval(clock);
    };
  }, []);

  // Resolve the active account IDs belonging to the signed-in user's connected WhatsApp number.
  const matchedAccountIds = useMemo(() => {
    const ids = new Set<string>();
    if (whatsappConfig?.accountId) {
      ids.add(whatsappConfig.accountId);
    }
    if (whatsappConfig?.phoneNumberId) {
      for (const acc of accounts) {
        if (acc.phoneNumberId === whatsappConfig.phoneNumberId) {
          ids.add(acc.id);
        }
      }
    }
    if (whatsappConfig?.displayPhoneNumber) {
      const normalized = phoneDigitsOnly(whatsappConfig.displayPhoneNumber);
      for (const acc of accounts) {
        if (normalized && phoneDigitsOnly(acc.displayPhoneNumber) === normalized) {
          ids.add(acc.id);
        }
      }
    }
    return ids;
  }, [accounts, whatsappConfig]);

  // Merge backend-synced conversations with live Firestore onSnapshot conversations,
  // normalized strictly by digits-only phone number so incoming webhook messages
  // (e.g. "923001234567") always match existing threads (e.g. "+923001234567").
  const mergedConversations = useMemo(() => {
    const byKey = new Map<string, Conversation>();
    const combined = [...conversations, ...liveConversations];

    for (const conv of combined) {
      if (!conv.id && !conv.contactPhone) continue;
      if (
        matchedAccountIds.size > 0 &&
        conv.accountId &&
        !matchedAccountIds.has(conv.accountId)
      ) {
        const hasAnyMatching = combined.some(
          (item) => item.accountId && matchedAccountIds.has(item.accountId),
        );
        if (hasAnyMatching) continue;
      }

      const digits = phoneDigitsOnly(conv.contactPhone);
      const key = digits || conv.id;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, conv);
        continue;
      }

      const existingMs = Math.max(
        parseTimestampMs(existing.lastMessageAt),
        parseTimestampMs(existing.updatedAt),
      );
      const nextMs = Math.max(
        parseTimestampMs(conv.lastMessageAt),
        parseTimestampMs(conv.updatedAt),
      );
      const maxInboundMs = Math.max(
        parseTimestampMs(existing.lastInboundAt),
        parseTimestampMs(conv.lastInboundAt),
      );
      const win = computeCustomerServiceWindow(maxInboundMs, nowTick);

      const merged: Conversation =
        nextMs >= existingMs ? { ...existing, ...conv } : { ...conv, ...existing };
      merged.lastInboundAt = win.lastInboundIso || undefined;
      merged.windowOpen = win.windowOpen;
      merged.windowExpiresAt = win.windowExpiresAt;
      merged.unreadCount = Math.max(existing.unreadCount || 0, conv.unreadCount || 0);
      byKey.set(key, merged);
    }

    return Array.from(byKey.values()).sort((a, b) => {
      const aMs = Math.max(parseTimestampMs(a.lastMessageAt), parseTimestampMs(a.updatedAt));
      const bMs = Math.max(parseTimestampMs(b.lastMessageAt), parseTimestampMs(b.updatedAt));
      return bMs - aMs;
    });
  }, [conversations, liveConversations, matchedAccountIds, nowTick]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return mergedConversations;
    const qDigits = phoneDigitsOnly(q);
    return mergedConversations.filter(
      (c) =>
        c.contactName.toLowerCase().includes(q) ||
        c.contactPhone.toLowerCase().includes(q) ||
        (qDigits && phoneDigitsOnly(c.contactPhone).includes(qDigits)) ||
        (c.lastMessageText || '').toLowerCase().includes(q),
    );
  }, [mergedConversations, search]);

  // Digits-only waId for the currently active conversation (matches webhook Firestore doc path).
  const activeWaId = useMemo(
    () => phoneDigitsOnly(activeConv?.contactPhone || selectedConversationId),
    [activeConv?.contactPhone, selectedConversationId],
  );

  // Merge backend thread messages with both Firestore live snapshot listeners, deduplicating cleanly.
  const messages = useMemo(() => {
    const byKey = new Map<string, Message>();
    for (const msg of [...backendMessages, ...liveMessagesById, ...liveMessagesByWaId]) {
      const key = msg.metaMessageId || msg.id;
      if (!key) continue;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, msg);
      } else {
        const existingMs = parseTimestampMs(existing.updatedAt || existing.timestamp);
        const nextMs = parseTimestampMs(msg.updatedAt || msg.timestamp);
        byKey.set(key, nextMs >= existingMs ? { ...existing, ...msg } : { ...msg, ...existing });
      }
    }
    return Array.from(byKey.values()).sort(
      (a, b) => parseTimestampMs(a.timestamp) - parseTimestampMs(b.timestamp),
    );
  }, [backendMessages, liveMessagesById, liveMessagesByWaId]);

  // Compute the 24-hour customer service window LIVE from the most recent inbound message.
  const customerWindow = useMemo(() => {
    let latestInboundMs = 0;

    for (const msg of messages) {
      if (msg.direction !== 'inbound') continue;
      const ms = parseTimestampMs(msg.timestamp);
      if (ms > latestInboundMs) {
        latestInboundMs = ms;
      }
    }

    const convInboundMs = parseTimestampMs(activeConv?.lastInboundAt);
    if (convInboundMs > latestInboundMs) {
      latestInboundMs = convInboundMs;
    }

    const expiresMs = parseTimestampMs(activeConv?.windowExpiresAt);
    if (expiresMs > 0) {
      const derivedInbound = expiresMs - CUSTOMER_SERVICE_WINDOW_MS;
      if (derivedInbound > latestInboundMs) {
        latestInboundMs = derivedInbound;
      }
    }

    return computeCustomerServiceWindow(latestInboundMs, nowTick);
  }, [messages, activeConv?.lastInboundAt, activeConv?.windowExpiresAt, nowTick]);

  // Diagnostic console log for immediate 24-hour window verification.
  useEffect(() => {
    if (!selectedConversationId || !activeConv) return;
    const label = customerWindow.lastInboundIso
      ? formatShortTime(customerWindow.lastInboundIso)
      : 'None';
    console.debug(
      `[Inbox] ${activeConv.contactPhone} — Last inbound: ${label} (Window: ${
        customerWindow.windowOpen ? 'Open' : 'Closed'
      })`,
    );
  }, [selectedConversationId, activeConv?.contactPhone, customerWindow.lastInboundIso, customerWindow.windowOpen]);

  // Real-time Firestore listener for synced user conversations (cleaned up on unmount/sign-out).
  useEffect(() => {
    if (!user?.uid) {
      setLiveConversations([]);
      return;
    }

    const unsubscribe = subscribeUserConversations(
      user.uid,
      (items) => {
        if (!mountedRef.current) return;
        setLiveConversations(items);
        setLastSyncedAt(new Date().toISOString());
      },
      () => {
        // Fall back silently to backend polling when Firestore subcollection is empty.
      },
    );

    return () => {
      unsubscribe();
    };
  }, [user?.uid]);

  // Real-time Firestore listener for the selected conversation doc ID.
  useEffect(() => {
    if (!user?.uid || !selectedConversationId) {
      setLiveMessagesById([]);
      return;
    }

    const unsubscribe = subscribeUserConversationMessages(
      user.uid,
      selectedConversationId,
      (items) => {
        if (!mountedRef.current) return;
        setLiveMessagesById(items);
        setLastSyncedAt(new Date().toISOString());
      },
      () => {
        // Backend API thread fetch remains active as fallback.
      },
    );

    return () => {
      unsubscribe();
    };
  }, [user?.uid, selectedConversationId]);

  // Second real-time Firestore listener keyed by normalized digits-only waId
  // so inbound webhook messages stored under users/{uid}/conversations/{waDigits}/messages
  // appear immediately even when the Express conversation ID uses a `conv_...` prefix.
  useEffect(() => {
    if (!user?.uid || !activeWaId || activeWaId === selectedConversationId) {
      setLiveMessagesByWaId([]);
      return;
    }

    const unsubscribe = subscribeUserConversationMessages(
      user.uid,
      activeWaId,
      (items) => {
        if (!mountedRef.current) return;
        setLiveMessagesByWaId(items);
        setLastSyncedAt(new Date().toISOString());
      },
      () => {
        // Ignore if no Firestore thread exists yet for this waId.
      },
    );

    return () => {
      unsubscribe();
    };
  }, [user?.uid, activeWaId, selectedConversationId]);

  const fetchMessages = useCallback(
    async (convId: string, opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setLoadingMessages(true);
        setError(null);
      }
      try {
        const res = await api.getConversationMessages(convId);
        if (!mountedRef.current || selectedIdRef.current !== convId) return;
        setActiveConv(res.conversation);
        setBackendMessages(res.messages);
        setLastSyncedAt(new Date().toISOString());
        if (res.conversation.unreadCount > 0) {
          await api.markConversationRead(convId).catch(() => undefined);
          void onRefreshConversations(true);
        }
      } catch (err) {
        // If this conversation only exists in Firestore (not in Express JSON db), keep it open cleanly.
        if (!opts?.silent && mountedRef.current && selectedIdRef.current === convId) {
          const isFirestoreOnly = liveConversations.some((c) => c.id === convId);
          if (!isFirestoreOnly) {
            setError(err instanceof Error ? err.message : 'Unable to load conversation messages.');
          }
        }
      } finally {
        if (!opts?.silent && mountedRef.current) {
          setLoadingMessages(false);
        }
      }
    },
    [onRefreshConversations, liveConversations],
  );

  useEffect(() => {
    if (!selectedConversationId) {
      setActiveConv(null);
      setBackendMessages([]);
      setLiveMessagesById([]);
      setLiveMessagesByWaId([]);
      return;
    }
    const matching = mergedConversations.find((c) => c.id === selectedConversationId);
    if (matching) {
      setActiveConv((prev) => (prev?.id === matching.id ? prev : matching));
    }
    void fetchMessages(selectedConversationId);
  }, [selectedConversationId, fetchMessages]);

  // Keep activeConv metadata aligned when live conversation updates arrive.
  useEffect(() => {
    if (!selectedConversationId) return;
    const updated = mergedConversations.find((c) => c.id === selectedConversationId);
    if (updated) {
      setActiveConv((prev) => (prev ? { ...prev, ...updated } : updated));
    }
  }, [mergedConversations, selectedConversationId]);

  // Controlled polling fallback (every 12s while tab is visible and auto-refresh is enabled).
  useEffect(() => {
    if (!autoRefresh) return;

    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void onRefreshConversations(true);
      const currentConvId = selectedIdRef.current;
      if (currentConvId) {
        void fetchMessages(currentConvId, { silent: true });
      }
      setLastSyncedAt(new Date().toISOString());
    }, POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [autoRefresh, onRefreshConversations, fetchMessages]);

  useEffect(() => {
    endOfMessagesRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const handleRefreshAll = async () => {
    setRefreshing(true);
    setError(null);
    try {
      await Promise.resolve(onRefreshConversations(false));
      if (selectedConversationId) {
        await fetchMessages(selectedConversationId);
      }
      setNowTick(Date.now());
      setLastSyncedAt(new Date().toISOString());
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeConv || !draft.trim()) return;
    setSending(true);
    setError(null);
    try {
      const targetAccountId =
        activeConv.accountId || whatsappConfig?.accountId || accounts[0]?.id || '';
      const res = await api.sendMessages({
        accountId: targetAccountId,
        recipients: [activeConv.contactPhone],
        mode: 'text',
        text: draft.trim(),
      });
      const first = res.results[0];
      if (!first || first.status === 'failed') {
        setError(first?.errorMessage || 'Meta API rejected the message.');
      } else {
        setDraft('');
        await fetchMessages(activeConv.id, { silent: true });
        void onRefreshConversations(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send message.');
    } finally {
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  const renderStatusIcon = (status: Message['status']) => {
    if (status === 'read') {
      return <CheckCheck className="w-3.5 h-3.5 text-sky-600" aria-label="Read" />;
    }
    if (status === 'delivered') {
      return <CheckCheck className="w-3.5 h-3.5 text-[#607068]" aria-label="Delivered" />;
    }
    if (status === 'sent') {
      return <Check className="w-3.5 h-3.5 text-[#607068]" aria-label="Sent" />;
    }
    if (status === 'accepted') {
      return <span className="text-[10px] text-[#607068]">Accepted</span>;
    }
    if (status === 'failed') {
      return <span className="text-[10px] text-red-700 font-medium">Failed</span>;
    }
    return null;
  };

  const hasConnectedAccount =
    accounts.some((a) => a.status === 'connected') || Boolean(whatsappConfig?.phoneNumberId);

  const lastInboundLabel = customerWindow.lastInboundIso
    ? formatShortTime(customerWindow.lastInboundIso)
    : 'None';

  return (
    <div className="flex flex-col h-[calc(100vh-8rem)] lg:h-[calc(100vh-5rem)] min-h-[520px] gap-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 shrink-0">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#111816]">Message Inbox</h1>
          <p className="text-sm text-[#4e5d56] mt-0.5">
            Two-way conversations received through Meta webhooks and sent via Cloud API.
            {lastSyncedAt && (
              <span className="ml-2 text-xs font-mono text-[#6c7c74] tabular-nums">
                Synced {formatShortTime(lastSyncedAt)}
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setAutoRefresh((prev) => !prev)}
            aria-pressed={autoRefresh}
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border rounded-lg transition-colors cursor-pointer whitespace-nowrap min-h-[40px] ${
              autoRefresh
                ? 'bg-[#eefaf2] border-[#b7e4c7] text-[#0b5d44] hover:bg-[#dff4e7]'
                : 'bg-white border-[#e2e8e4] text-[#4e5d56] hover:bg-[#f4f7f5]'
            }`}
          >
            {autoRefresh ? (
              <>
                <Pause className="w-3.5 h-3.5" />
                Auto-refresh On
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5" />
                Paused
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={refreshing}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-sm font-medium text-[#111816] bg-white border border-[#e2e8e4] rounded-lg hover:bg-[#f4f7f5] transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0 min-h-[40px]"
          >
            <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 bg-white border border-[#e2e8e4] rounded-xl overflow-hidden flex">
        {/* Left Conversation List */}
        <aside
          className={`w-full md:w-[320px] lg:w-[340px] border-r border-[#e2e8e4] flex flex-col shrink-0 ${
            selectedConversationId ? 'hidden md:flex' : 'flex'
          }`}
        >
          <div className="p-3 border-b border-[#e2e8e4]">
            <div className="relative">
              <Search className="w-4 h-4 text-[#6c7c74] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search conversations"
                className="w-full pl-9 pr-3 py-2 text-sm bg-[#f8faf9] border border-[#e2e8e4] rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#16a34a]/30 focus:border-[#16a34a]"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto crm-scroll">
            {mergedConversations.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <MessageSquare className="w-7 h-7 text-[#9aa8a1] mx-auto mb-2.5" />
                <p className="text-sm font-medium text-[#111816]">Inbox is empty</p>
                <p className="text-xs text-[#607068] mt-1 leading-relaxed">
                  Real incoming messages from Meta webhooks and accepted outbound messages will
                  appear here.
                </p>
              </div>
            ) : filtered.length === 0 ? (
              <div className="px-6 py-10 text-center text-xs text-[#607068]">
                No conversations match “{search}”.
              </div>
            ) : (
              <ul className="divide-y divide-[#e2e8e4]">
                {filtered.map((conv) => {
                  const selected = conv.id === selectedConversationId;
                  return (
                    <li key={conv.id}>
                      <button
                        type="button"
                        onClick={() => onSelectConversation(conv.id)}
                        className={`w-full px-4 py-3.5 flex items-center gap-3 text-left transition-colors cursor-pointer ${
                          selected ? 'bg-[#e8f6ed]' : 'hover:bg-[#f8faf9]'
                        }`}
                      >
                        <span className="w-10 h-10 rounded-full bg-[#dff2e6] text-[#0b5d44] text-xs font-semibold flex items-center justify-center shrink-0">
                          {getInitials(conv.contactName)}
                        </span>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-[#111816] truncate">
                              {conv.contactName}
                            </span>
                            <span className="text-[11px] font-mono text-[#6c7c74] tabular-nums shrink-0">
                              {formatShortTime(conv.lastMessageAt || conv.updatedAt)}
                            </span>
                          </div>
                          <div className="text-[11px] font-mono text-[#607068] tabular-nums truncate">
                            {conv.contactPhone}
                          </div>
                          <div className="flex items-center justify-between gap-2 mt-0.5">
                            <span className="text-xs text-[#4e5d56] truncate">
                              {conv.lastMessageDirection === 'outbound' ? 'You: ' : ''}
                              {conv.lastMessageText || '—'}
                            </span>
                            {conv.unreadCount > 0 && (
                              <span className="text-[11px] font-mono font-semibold text-[#16a34a] shrink-0 tabular-nums">
                                {conv.unreadCount}
                              </span>
                            )}
                          </div>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>

        {/* Right Conversation View */}
        <section
          className={`flex-1 flex flex-col min-w-0 bg-[#efeae2] ${
            !selectedConversationId ? 'hidden md:flex' : 'flex'
          }`}
        >
          {!selectedConversationId ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center px-6 bg-[#f8faf9]">
              <div className="w-12 h-12 rounded-full bg-[#e8f6ed] flex items-center justify-center mb-3">
                <MessageSquare className="w-6 h-6 text-[#16a34a]" />
              </div>
              <h2 className="text-base font-semibold text-[#111816]">
                {hasConnectedAccount ? 'Select a conversation' : 'Connect a WhatsApp account'}
              </h2>
              <p className="text-sm text-[#4e5d56] max-w-sm mt-1">
                {hasConnectedAccount
                  ? 'Choose a thread on the left to review messages and reply within Meta’s 24-hour customer service window.'
                  : 'Connect an eligible WhatsApp Business number and configure your Meta webhook to start receiving and replying to messages.'}
              </p>
              {!hasConnectedAccount && (
                <button
                  type="button"
                  onClick={() => onNavigate('accounts')}
                  className="mt-4 px-4 py-2 text-sm font-medium text-white bg-[#16a34a] rounded-lg hover:bg-[#15803d] cursor-pointer"
                >
                  Go to WhatsApp Accounts
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Chat Header */}
              <div className="min-h-16 py-2 px-4 bg-white border-b border-[#e2e8e4] flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-3 min-w-0">
                  <button
                    type="button"
                    onClick={() => onSelectConversation(null)}
                    aria-label="Back to conversations"
                    className="md:hidden p-1.5 rounded-md text-[#4e5d56] hover:bg-[#f2f6f3] cursor-pointer"
                  >
                    <ArrowLeft className="w-5 h-5" />
                  </button>
                  <span className="w-9 h-9 rounded-full bg-[#dff2e6] text-[#0b5d44] text-xs font-semibold flex items-center justify-center shrink-0">
                    {getInitials(activeConv?.contactName || '?')}
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-[#111816] truncate">
                      {activeConv?.contactName || 'Loading…'}
                    </div>
                    <div className="text-xs font-mono text-[#607068] tabular-nums truncate">
                      {activeConv?.contactPhone}
                      {activeConv && (
                        <>
                          {' · '}
                          <span
                            className={
                              customerWindow.windowOpen
                                ? 'text-[#16a34a] font-sans font-medium'
                                : 'text-amber-700 font-sans font-medium'
                            }
                          >
                            Last inbound: {lastInboundLabel} (Window:{' '}
                            {customerWindow.windowOpen ? 'Open' : 'Closed'})
                            {customerWindow.windowOpen &&
                              ` · ${formatRemainingWindow(customerWindow.windowExpiresAt)}`}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Error Bar */}
              {error && (
                <div className="px-4 py-2.5 bg-red-50 border-b border-red-200 flex items-center gap-2 text-xs text-red-800 shrink-0">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {/* Messages Thread */}
              <div className="flex-1 overflow-y-auto crm-scroll p-4 space-y-2.5">
                {loadingMessages && messages.length === 0 ? (
                  <div className="text-center text-xs text-[#607068] py-8">Loading messages…</div>
                ) : messages.length === 0 ? (
                  <div className="text-center text-xs text-[#607068] py-8">
                    No messages recorded in this conversation yet.
                  </div>
                ) : (
                  messages.map((msg) => {
                    const outbound = msg.direction === 'outbound';
                    return (
                      <div
                        key={msg.metaMessageId || msg.id}
                        className={`flex ${outbound ? 'justify-end' : 'justify-start'}`}
                      >
                        <div
                          className={`max-w-[82%] sm:max-w-[70%] rounded-xl px-3.5 py-2.5 text-sm shadow-xs ${
                            outbound
                              ? 'bg-[#e6f6ec] border border-[#cde8d6] text-[#111816] rounded-tr-xs'
                              : 'bg-white border border-[#e2e8e4] text-[#111816] rounded-tl-xs'
                          }`}
                        >
                          <p className="whitespace-pre-wrap break-words leading-relaxed">
                            {msg.body}
                          </p>
                          {msg.errorMessage && (
                            <p className="text-xs text-red-700 mt-1">{msg.errorMessage}</p>
                          )}
                          <div className="mt-1 flex items-center justify-end gap-1.5 text-[11px] font-mono text-[#607068] tabular-nums">
                            <span>{formatShortTime(msg.timestamp)}</span>
                            {outbound && (
                              <span title={statusLabel(msg.status)}>
                                {renderStatusIcon(msg.status)}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={endOfMessagesRef} />
              </div>

              {/* Composer */}
              <div className="bg-white border-t border-[#e2e8e4] p-3 shrink-0">
                {activeConv && !customerWindow.windowOpen ? (
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
                    <span>
                      Outside Meta&apos;s 24-hour customer service window. Select an approved
                      WhatsApp template to initiate contact.
                    </span>
                    <button
                      type="button"
                      onClick={() => onSendTemplateForPhone(activeConv.contactPhone)}
                      className="inline-flex items-center gap-1.5 font-semibold text-[#0b5d44] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <FileText className="w-3.5 h-3.5" />
                      Send Template
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleSendReply} className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => activeConv && onSendTemplateForPhone(activeConv.contactPhone)}
                      disabled={!activeConv}
                      title="Send an approved template"
                      aria-label="Send an approved template"
                      className="inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium text-[#4e5d56] bg-[#f8faf9] border border-[#e2e8e4] rounded-lg hover:bg-[#eefaf2] hover:text-[#0b5d44] hover:border-[#b7e4c7] transition-colors cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      <FileText className="w-4 h-4" />
                      <span className="hidden sm:inline">Template</span>
                    </button>
                    <input
                      type="text"
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      placeholder="Type a message…"
                      disabled={sending || !activeConv}
                      className="flex-1 px-4 py-2.5 text-sm bg-[#f8faf9] border border-[#e2e8e4] rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#16a34a]/30 focus:border-[#16a34a] disabled:opacity-60"
                    />
                    <button
                      type="submit"
                      disabled={sending || !draft.trim() || !activeConv}
                      aria-label="Send message"
                      className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-[#16a34a] rounded-lg hover:bg-[#15803d] transition-colors cursor-pointer disabled:bg-[#9cb5a5] disabled:cursor-not-allowed whitespace-nowrap shrink-0"
                    >
                      <Send className="w-4 h-4" />
                      <span className="hidden sm:inline">{sending ? 'Sending…' : 'Send'}</span>
                    </button>
                  </form>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
