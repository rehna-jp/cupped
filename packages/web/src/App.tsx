import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { Layout } from "./components/Layout";
import { HomePage } from "./pages/HomePage";
import { LobbyPage } from "./pages/LobbyPage";
import { TablePage } from "./pages/TablePage";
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

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <SessionProvider>
          <Routes>
            <Route element={<Layout />}>
              <Route path="/" element={<HomePage />} />
              <Route path="/lobby" element={<LobbyPage />} />
              <Route path="/t/:matchId" element={<TablePage />} />
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Routes>
        </SessionProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
