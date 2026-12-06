import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { GlassButton } from "@/components/liquid-glass";
import { GlassToaster } from "@/components/liquid-glass/glass-toast";
import { Topbar } from "./components/Topbar";
import { ConnectModal } from "./components/ConnectModal";
import { WatchlistModal } from "./components/WatchlistModal";
import { ModelSelectorModal } from "./components/ModelSelectorModal";
import { SettingsModal } from "./components/SettingsModal";
import { Alerts } from "./pages/Alerts";
import { EmptyState } from "./pages/EmptyState";
import { Health } from "./pages/Health";
import { Monitor } from "./pages/Monitor";
import { Cockpit } from "./pages/Cockpit";
import { UseFootage } from "./pages/UseFootage";
import { useCameras } from "./lib/api";
import { VideoIcon } from "./components/Icons";
import type { TargetInspectData } from "./components/CameraTile";

const qc = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 2000,
    },
    mutations: {
      retry: 0,
    },
  },
});

function SourceState({ error, onRetry }: { error?: boolean; onRetry?: () => void }) {
  return (
    <div className="flex-1 flex items-center justify-center min-h-[calc(100vh-8rem)] px-4 py-8">
      <div className="ui-panel-elevated w-full max-w-md p-8 text-center">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--bg-recessed)] text-[var(--ink-strong)]">
          <VideoIcon className="h-5 w-5" />
        </div>
        <h1 className="mt-5 text-2xl font-bold tracking-[-0.025em] text-[var(--ink-strong)]">
          Sources are temporarily unavailable
        </h1>
        <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--ink-muted)]">
          The camera registry could not be reached. Verify the API service is running and try again.
        </p>
        {error && onRetry && (
          <GlassButton
            type="button"
            size="lg"
            material="tinted"
            onClick={onRetry}
            className="mt-6 bg-[var(--accent)] text-white"
          >
            Try again
          </GlassButton>
        )}
      </div>
    </div>
  );
}

function AppShell() {
  const { data: cameras, isError, refetch } = useCameras();
  const navigate = useNavigate();
  const location = useLocation();
  const [watchlistOpen, setWatchlistOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [initialTarget, setInitialTarget] = useState<TargetInspectData | null>(null);

  const cameraList = cameras ?? [];
  const showSourceError = isError && cameraList.length === 0;
  const showOnboarding = !showSourceError && cameraList.length === 0;

  const handleOpenWatchlist = () => {
    setInitialTarget(null);
    setWatchlistOpen(true);
  };

  const handleInspectTarget = (target: TargetInspectData) => {
    setInitialTarget(target);
    setWatchlistOpen(true);
  };

  const renderSourceRoute = (modalOpen = false) => {
    if (showSourceError) return <SourceState error onRetry={() => void refetch()} />;
    if (showOnboarding) return <EmptyState onConnect={() => navigate("/connect/phone")} />;
    return (
      <Cockpit
        modalOpen={modalOpen}
        onOpenWatchlist={handleOpenWatchlist}
        onInspectTarget={handleInspectTarget}
      />
    );
  };

  return (
    <div className="app-shell cockpit-shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <Topbar
        onAddPhone={() => navigate("/connect/phone")}
        onOpenWatchlist={handleOpenWatchlist}
        onOpenModels={() => setModelsOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      <main id="main-content" tabIndex={-1} className="content-area outline-none">
        <div
          key={location.pathname === "/connect/phone" ? "/" : location.pathname}
          className="page-transition"
        >
          <Routes>
            <Route path="/" element={renderSourceRoute()} />
            <Route path="/connect/phone" element={renderSourceRoute(true)} />
            <Route path="/overview" element={<Navigate to="/" replace />} />
            <Route path="/monitor" element={<Navigate to="/" replace />} />
            <Route path="/alerts" element={<Alerts />} />
            <Route path="/health" element={<Health />} />
            <Route path="/use/footage" element={<UseFootage />} />
            <Route path="/monitor-legacy" element={<Monitor />} />
            <Route path="/overview-legacy" element={<Navigate to="/" replace />} />
            <Route path="*" element={renderSourceRoute()} />
          </Routes>
        </div>
      </main>
      <ConnectModal />
      <WatchlistModal
        isOpen={watchlistOpen}
        onClose={() => {
          setWatchlistOpen(false);
          setInitialTarget(null);
        }}
        initialTarget={initialTarget}
      />
      <ModelSelectorModal isOpen={modelsOpen} onClose={() => setModelsOpen(false)} />
      <SettingsModal isOpen={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <GlassToaster side="bottom" align="end" />
    </div>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <AppShell />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
