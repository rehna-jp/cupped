import { BrowserRouter, Link, NavLink, Outlet, Route, Routes } from "react-router-dom";
import { Layout } from "./components/Layout";
import { Brand } from "./components/Logo";
import { CollectionPage } from "./pages/CollectionPage";
import { FairnessPage } from "./pages/FairnessPage";
import { HomePage } from "./pages/HomePage";
import { LobbyPage } from "./pages/LobbyPage";
import { MarketPage } from "./pages/MarketPage";
import { PacksPage } from "./pages/PacksPage";
import { TablePage } from "./pages/TablePage";
import { WatchPage } from "./pages/WatchPage";
import { SessionProvider } from "./state/SessionContext";
import { ToastProvider } from "./state/ToastContext";

function NotFoundPage() {
  return (
    <div className="empty card table-missing">
      <span className="eyebrow">404</span>
      <h1>That corner of the table doesn't exist.</h1>
      <p>The page you were looking for isn't here.</p>
      <div className="row">
        <Link to="/" className="btn btn--primary">
          Back to the table
        </Link>
        <Link to="/lobby" className="btn btn--ghost">
          Lobby
        </Link>
      </div>
    </div>
  );
}

/** Play routes: carry the browser session wallet, faucet menu and toasts. */
function PlayerShell() {
  return (
    <ToastProvider>
      <SessionProvider>
        <Outlet />
      </SessionProvider>
    </ToastProvider>
  );
}

/**
 * Spectator shell (Phase 6): no SessionProvider, so /watch never creates a wallet, never
 * writes session keys to localStorage and never touches the TEE with a token. It reads only
 * the public indexer API.
 */
function SpectatorShell() {
  return (
    <div className="app-shell">
      <div className="app-glow app-glow--one" aria-hidden="true" />
      <div className="app-glow app-glow--two" aria-hidden="true" />
      <header className="site-header">
        <div className="site-header__inner">
          <Link to="/" className="site-header__brand" aria-label="Cupped home">
            <Brand />
          </Link>
          <nav className="site-nav" aria-label="Primary">
            <NavLink to="/" end className={({ isActive }) => (isActive ? "site-nav__link is-active" : "site-nav__link")}>
              Play
            </NavLink>
            <NavLink to="/lobby" className={({ isActive }) => (isActive ? "site-nav__link is-active" : "site-nav__link")}>
              Lobby
            </NavLink>
            <NavLink to="/fairness" className={({ isActive }) => (isActive ? "site-nav__link is-active" : "site-nav__link")}>
              Fairness
            </NavLink>
          </nav>
          <div className="site-header__right">
            <span className="network-pill" title="Cupped runs on Solana devnet only">
              <span className="dot dot--live" /> Devnet
            </span>
            <span className="pill pill--muted" data-testid="spectator-badge">
              <span className="lock-glyph">🔒</span> Spectator · no wallet
            </span>
          </div>
        </div>
      </header>
      <main className="site-main">
        <Outlet />
      </main>
      <footer className="site-footer">
        <div className="site-footer__inner">
          <span>
            Cupped · Liar's Dice on Solana devnet · hands live in a MagicBlock Private ER (TEE)
          </span>
          <span className="site-footer__links">
            <Link to="/lobby">Lobby</Link>
          </span>
        </div>
      </footer>
    </div>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<SpectatorShell />}>
          <Route path="/watch/:matchId" element={<WatchPage />} />
          <Route path="/m/:matchId/fairness" element={<FairnessPage />} />
          <Route path="/fairness" element={<FairnessPage />} />
        </Route>
        <Route element={<PlayerShell />}>
          <Route element={<Layout />}>
            <Route path="/" element={<HomePage />} />
            <Route path="/lobby" element={<LobbyPage />} />
            <Route path="/t/:matchId" element={<TablePage />} />
            <Route path="/packs" element={<PacksPage />} />
            <Route path="/collection" element={<CollectionPage />} />
            <Route path="/market" element={<MarketPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Route>
      </Routes>
    </BrowserRouter>
  );
}
