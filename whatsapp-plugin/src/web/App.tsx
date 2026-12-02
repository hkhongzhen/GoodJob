import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Bot,
  ChevronDown,
  CircleAlert,
  ContactRound,
  MessageSquareText,
  MoreHorizontal,
  Network,
  SlidersHorizontal,
  ClipboardCheck,
  GraduationCap,
  Smartphone,
  Wifi,
  TimerReset
} from "lucide-react";
import type { RealtimeEvent } from "@shared/types";
import { useAccounts, useRealtimeInvalidation } from "./data";
import { AccountsPage } from "./pages/AccountsPage";
import { AccessSettingsPage } from "./pages/AccessSettingsPage";
import { AiSettingsPage } from "./pages/AiSettingsPage";
import { ContactsPage } from "./pages/ContactsPage";
import { DiagnosticsPage } from "./pages/DiagnosticsPage";
import { RoutingPage } from "./pages/RoutingPage";
import { WorkspacePage } from "./pages/WorkspacePage";
import { AutomationPage } from "./pages/AutomationPage";
import { CommercialReadinessPage } from "./pages/CommercialReadinessPage";
import { TrainingPage } from "./pages/TrainingPage";

type View = "accounts" | "workspace" | "contacts" | "routing" | "access" | "ai" | "diagnostics" | "automation" | "training" | "readiness";

const primaryViews: Array<{ id: View; label: string; icon: typeof Smartphone }> = [
  { id: "workspace", label: "会话", icon: MessageSquareText },
  { id: "contacts", label: "联系人", icon: ContactRound },
  { id: "accounts", label: "账号与扫码", icon: Smartphone },
  { id: "ai", label: "AI 翻译", icon: Bot },
  { id: "training", label: "训练与自动回复", icon: GraduationCap },
  { id: "automation", label: "自动化节奏", icon: TimerReset }
];

const secondaryViews: Array<{ id: View; label: string; icon: typeof Smartphone }> = [
  { id: "routing", label: "线索路由", icon: Network },
  { id: "access", label: "接入设置", icon: SlidersHorizontal },
  { id: "diagnostics", label: "诊断", icon: Activity },
  { id: "readiness", label: "商业上线", icon: ClipboardCheck }
];

const allViews = [...primaryViews, ...secondaryViews];

class WorkspaceErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[communication-workspace]", { event: "workspace_render_failed", error: error.message, componentStack: info.componentStack });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="workspace-fallback" role="alert">
        <CircleAlert size={24} />
        <div><h2>客户工作台暂时无法显示</h2><p>会话数据仍然安全保留。刷新工作台即可重新加载，不会重复生成待办。</p></div>
        <button className="button primary" type="button" onClick={() => this.setState({ failed: false })}>重新加载工作台</button>
      </section>
    );
  }
}

export function App() {
  const launchParams = new URLSearchParams(window.location.search);
  const embedded = launchParams.get("embedded") === "1";
  const requestedView = launchParams.get("view");
  const initialConversationId = launchParams.get("conversationId") || undefined;
  const initialDraft = launchParams.get("draft") || undefined;
  const accountsQuery = useAccounts();
  const [view, setView] = useState<View>(() => allViews.some((item) => item.id === requestedView) ? requestedView as View : "workspace");
  const [selectedAccountId, setSelectedAccountId] = useState<string | undefined>(launchParams.get("accountId") || undefined);
  const [requestedConversationId, setRequestedConversationId] = useState<string | undefined>(initialConversationId);
  const [requestedDraft, setRequestedDraft] = useState<{ conversationId: string; text: string } | undefined>(() =>
    initialConversationId && initialDraft ? { conversationId: initialConversationId, text: initialDraft } : undefined
  );
  const [lastEvent, setLastEvent] = useState<RealtimeEvent | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const initialQrRouteHandled = useRef(false);
  const onEvent = useCallback((event: RealtimeEvent) => setLastEvent(event), []);
  const openConversation = useCallback((accountId: string, conversationId: string) => {
    setSelectedAccountId(accountId);
    setRequestedConversationId(conversationId);
    setView("workspace");
  }, []);
  const clearConversationRequest = useCallback(() => setRequestedConversationId(undefined), []);
  const clearDraftRequest = useCallback(() => setRequestedDraft(undefined), []);
  useRealtimeInvalidation(onEvent);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; accountId?: string; conversationId?: string; draftText?: string } | null;
      if (!data || data.type !== "goodjob:open-conversation" || typeof data.conversationId !== "string" || !data.conversationId) {
        return;
      }
      if (typeof data.accountId === "string" && data.accountId) {
        setSelectedAccountId(data.accountId);
      }
      setRequestedConversationId(data.conversationId);
      if (typeof data.draftText === "string" && data.draftText.trim()) {
        setRequestedDraft({ conversationId: data.conversationId, text: data.draftText });
      }
      setView("workspace");
    };
    window.addEventListener("message", onMessage);
    if (embedded && window.parent !== window) {
      window.parent.postMessage({ type: "goodjob:wa-ready" }, window.location.origin);
    }
    return () => window.removeEventListener("message", onMessage);
  }, [embedded]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (!selectedAccountId && accountsQuery.data?.[0]) setSelectedAccountId(accountsQuery.data[0].id);
    if (selectedAccountId && accountsQuery.data && !accountsQuery.data.some((item) => item.id === selectedAccountId)) {
      setSelectedAccountId(accountsQuery.data[0]?.id);
    }
  }, [accountsQuery.data, selectedAccountId]);

  useEffect(() => {
    if (initialQrRouteHandled.current || !accountsQuery.data) return;
    initialQrRouteHandled.current = true;
    if (!requestedView && !requestedConversationId && accountsQuery.data.some((account) => account.status === "waiting_qr" && account.qrDataUrl)) {
      setView("accounts");
    }
  }, [accountsQuery.data, requestedConversationId, requestedView]);

  const selectedAccount = accountsQuery.data?.find((item) => item.id === selectedAccountId);
  const activeSecondary = secondaryViews.find((item) => item.id === view);

  return (
    <div className={`app-shell ${embedded ? "is-embedded" : ""}`}>
      <header className="app-header">
        <div className="product-mark" aria-label="即刻沟通">
          <span className="product-logo"><MessageSquareText size={19} /></span>
          <span className="product-name">即刻沟通</span>
        </div>
        <nav className="primary-nav" aria-label="主导航">
          {primaryViews.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                data-view={item.id}
                className={view === item.id ? "is-active" : ""}
                aria-label={item.label}
                aria-current={view === item.id ? "page" : undefined}
                title={item.label}
                onClick={() => {
                  setView(item.id);
                  setMoreMenuOpen(false);
                }}
              >
                <Icon size={16} />
                <span>{item.label}</span>
              </button>
            );
          })}
          <div className="nav-more-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className={`nav-more-trigger ${activeSecondary ? "is-active" : ""}`}
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              title={activeSecondary ? `更多 · ${activeSecondary.label}` : "更多设置与诊断"}
              onClick={() => setMoreMenuOpen((open) => !open)}
            >
              <MoreHorizontal size={16} />
              <span>{activeSecondary ? activeSecondary.label : "更多"}</span>
              <ChevronDown size={13} className={`nav-more-chevron ${moreMenuOpen ? "is-open" : ""}`} />
            </button>
            {moreMenuOpen && (
              <div className="nav-more-menu" role="menu">
                {secondaryViews.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitem"
                      data-view={item.id}
                      className={view === item.id ? "is-active" : ""}
                      onClick={() => {
                        setView(item.id);
                        setMoreMenuOpen(false);
                      }}
                    >
                      <Icon size={15} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </nav>
        <div className="header-status">
          <span className={`live-dot ${selectedAccount?.status === "connected" ? "is-online" : ""}`} />
          <span title={selectedAccount?.name ?? "未选择账号"}>{selectedAccount?.name ?? "未选择账号"}</span>
          <Wifi size={15} />
        </div>
      </header>

      <main className="app-main">
        <WorkspaceErrorBoundary key={view}>
          {view === "accounts" && (
            <AccountsPage selectedAccountId={selectedAccountId} onSelectAccount={setSelectedAccountId} onOpenWorkspace={() => setView("workspace")} onOpenAccessSettings={() => setView("access")} />
          )}
          {view === "workspace" && (
            <WorkspacePage
              selectedAccountId={selectedAccountId}
              requestedConversationId={requestedConversationId}
              requestedDraft={requestedDraft}
              onRequestedConversationHandled={clearConversationRequest}
              onRequestedDraftHandled={clearDraftRequest}
              onSelectAccount={setSelectedAccountId}
              onManageAccounts={() => setView("accounts")}
            />
          )}
          {view === "contacts" && <ContactsPage selectedAccountId={selectedAccountId} onSelectAccount={setSelectedAccountId} onOpenConversation={openConversation} />}
          {view === "routing" && <RoutingPage />}
          {view === "access" && <AccessSettingsPage selectedAccountId={selectedAccountId} onManageAccounts={() => setView("accounts")} />}
          {view === "ai" && <AiSettingsPage />}
          {view === "training" && <TrainingPage />}
          {view === "diagnostics" && <DiagnosticsPage lastEvent={lastEvent} />}
          {view === "automation" && <AutomationPage />}
          {view === "readiness" && <CommercialReadinessPage onNavigate={setView} />}
        </WorkspaceErrorBoundary>
      </main>
    </div>
  );
}
